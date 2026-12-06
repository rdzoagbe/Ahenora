"""Billing and account deletion, from the full review of 2026-12-06.

  * A co-parent's OLD store subscription expiring put the household on Free
    while the real payer's subscription was live, and made the co-parent the
    payer the store was asked about.
  * A household that had moved to a card subscription was put on Free when
    its old store subscription ran out.
  * Coming back by card after cancelling left the status "canceled": the
    household paid but looked unbilled, Plans offered no way to manage or
    cancel the subscription, and a second checkout was allowed.
  * The only parent deleting their account left the household, its children's
    data and a live card subscription behind for a teen who cannot run it.
    Roland's call: delete the household.
"""
import asyncio
import hashlib
import hmac
import json
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

try:
    import fastapi  # noqa: F401
    HAVE = True
except ImportError:
    HAVE = False

if HAVE:
    import server
    from fake_mongo import FakeDatabase


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE, "backend deps not installed")
class Base(unittest.TestCase):
    ENV = {}

    def setUp(self):
        self.db = FakeDatabase()
        self._get_db = server.get_db
        server.get_db = lambda: self.db
        self._env = {k: os.environ.get(k) for k in self.ENV}
        os.environ.update(self.ENV)

    def tearDown(self):
        server.get_db = self._get_db
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def family(self):
        return run(self.db["families"].find_one({"family_id": "fam1"}, {"_id": 0}))


class TheStoreSubscription(Base):
    ENV = {"RC_WEBHOOK_SECRET": "s3cret"}

    def setUp(self):
        super().setUp()
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        for uid in ("mum", "dad"):
            run(self.db["users"].insert_one({"user_id": uid, "family_id": "fam1", "email": f"{uid}@x.com"}))
        self.now = int(time.time() * 1000)

    def rc(self, type_, uid, **kw):
        return run(server.revenuecat_webhook({"event": {
            "type": type_, "app_user_id": uid, "product_id": "ahenora_family_monthly",
            "store": "APP_STORE", "environment": "PRODUCTION", **kw}}, authorization="Bearer s3cret"))

    def buy(self, uid):
        self.rc("INITIAL_PURCHASE", uid, purchased_at_ms=self.now,
                expiration_at_ms=self.now + 30 * 86400000)

    def test_someone_elses_old_subscription_expiring_changes_nothing(self):
        self.buy("mum")
        paid = self.family()["plan"]
        self.assertNotEqual(paid, "village")
        out = self.rc("EXPIRATION", "dad", expiration_at_ms=self.now - 1000)
        self.assertFalse(out["applied"])
        fam = self.family()
        self.assertEqual(fam["plan"], paid)
        self.assertEqual(fam["rc_app_user_id"], "mum")

    def test_the_payers_own_expiry_still_ends_the_plan(self):
        self.buy("mum")
        self.rc("EXPIRATION", "mum", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], "village")

    def test_a_cancellation_does_not_change_who_pays(self):
        self.buy("mum")
        self.rc("CANCELLATION", "dad")
        self.assertEqual(self.family()["rc_app_user_id"], "mum")

    def test_another_adult_buying_the_same_plan_does_not_take_over(self):
        # Small points after the review: the first payer stays.
        self.buy("mum")
        self.buy("dad")
        self.assertEqual(self.family()["rc_app_user_id"], "mum")

    def test_a_household_paying_by_card_keeps_its_plan_when_the_store_one_expires(self):
        self.buy("mum")
        run(self.db["families"].update_one({"family_id": "fam1"}, {"$set": {
            "plan": "household", "stripe_customer_id": "cus_1",
            "stripe_subscription_id": "sub_1", "stripe_subscription_status": "active"}}))
        self.rc("EXPIRATION", "mum", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], "household")

    def test_an_expiry_with_no_payer_recorded_still_applies(self):
        # Households from before rc_app_user_id was stored.
        run(self.db["families"].update_one({"family_id": "fam1"}, {"$set": {"plan": "executive"}}))
        self.rc("EXPIRATION", "dad", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], "village")

    def test_a_co_parents_old_subscription_renewing_does_not_take_over(self):
        self.buy("mum")
        paid = self.family()["plan"]
        self.rc("RENEWAL", "dad", purchased_at_ms=self.now, expiration_at_ms=self.now + 86400000)
        self.assertEqual(self.family()["rc_app_user_id"], "mum")
        self.rc("EXPIRATION", "dad", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], paid)

    def test_once_the_payer_has_left_another_members_events_apply(self):
        self.buy("mum")
        run(self.db["users"].delete_one({"user_id": "mum"}))
        self.rc("EXPIRATION", "dad", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], "village")

    def test_a_transfer_follows_the_subscription(self):
        self.buy("mum")
        run(server.revenuecat_webhook({"event": {
            "type": "TRANSFER", "transferred_from": ["mum"], "transferred_to": ["dad"],
            "store": "APP_STORE", "environment": "PRODUCTION"}}, authorization="Bearer s3cret"))
        self.assertEqual(self.family()["rc_app_user_id"], "dad")
        self.rc("EXPIRATION", "dad", expiration_at_ms=self.now - 1000)
        self.assertEqual(self.family()["plan"], "village")

    def test_the_plans_page_check_does_not_hand_the_household_to_a_co_parent(self):
        from datetime import datetime, timedelta, timezone
        self.buy("mum")
        paid = self.family()["plan"]
        later = (datetime.now(timezone.utc) + timedelta(days=200)).strftime("%Y-%m-%dT%H:%M:%SZ")

        async def dads_old_subscription(user_id, secret):
            return {"subscriber": {"entitlements": {"premium": {
                "expires_date": later, "product_identifier": "ahenora_duo_monthly"}}}}

        async def nothing(fid):
            return {}
        saved = (server._fetch_rc_subscriber, server.build_subscription, os.environ.get("REVENUECAT_SECRET_KEY"))
        server._fetch_rc_subscriber, server.build_subscription = dads_old_subscription, nothing
        os.environ["REVENUECAT_SECRET_KEY"] = "sk"
        try:
            run(server.reconcile_billing(user={"user_id": "dad", "family_id": "fam1"}))
        finally:
            server._fetch_rc_subscriber, server.build_subscription = saved[0], saved[1]
            if saved[2] is None:
                os.environ.pop("REVENUECAT_SECRET_KEY", None)
            else:
                os.environ["REVENUECAT_SECRET_KEY"] = saved[2]
        fam = self.family()
        self.assertEqual(fam["rc_app_user_id"], "mum")
        self.assertEqual(fam["plan"], paid)


class Req:
    def __init__(self, event):
        self._b = json.dumps(event).encode()
        t = str(int(time.time()))
        sig = hmac.new(b"whsec_x", t.encode() + b"." + self._b, hashlib.sha256).hexdigest()
        self.headers = {"stripe-signature": f"t={t},v1={sig}"}

    async def body(self):
        return self._b


class ComingBackByCard(Base):
    ENV = {"STRIPE_WEBHOOK_SECRET": "whsec_x", "STRIPE_SECRET_KEY": "sk_x",
           "STRIPE_PRICE_MONTHLY": "price_fam_m"}

    def hook(self, event):
        return run(server.stripe_webhook(Req(event)))

    def sub(self, sid, status):
        return {"type": "customer.subscription.updated", "data": {"object": {
            "id": sid, "customer": "cus_1", "status": status,
            "items": {"data": [{"price": {"id": "price_fam_m"}}]}}}}

    def done(self, sid):
        return {"type": "checkout.session.completed", "data": {"object": {
            "customer": "cus_1", "subscription": sid,
            "metadata": {"family_id": "fam1", "plan": "executive", "cycle": "monthly"}}}}

    def test_a_new_checkout_after_cancelling_is_live_again(self):
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        self.hook(self.sub("sub_OLD", "active"))
        self.hook(self.done("sub_OLD"))
        self.hook({"type": "customer.subscription.deleted",
                   "data": {"object": {"id": "sub_OLD", "customer": "cus_1"}}})
        self.assertFalse(server.billed_by_card(self.family()))
        self.hook(self.sub("sub_NEW", "active"))
        self.hook(self.done("sub_NEW"))
        fam = self.family()
        self.assertEqual(fam["stripe_subscription_id"], "sub_NEW")
        self.assertEqual(fam["stripe_subscription_status"], "active")
        self.assertTrue(server.billed_by_card(fam))
        self.assertTrue(server.card_subscription_exists(fam))

    def test_a_status_stripe_already_sent_for_the_same_subscription_is_kept(self):
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        self.hook(self.done("sub_1"))
        self.hook(self.sub("sub_1", "trialing"))
        self.hook(self.done("sub_1"))   # Stripe redelivers events
        self.assertEqual(self.family()["stripe_subscription_status"], "trialing")

    def test_a_redelivered_checkout_does_not_revive_a_cancelled_subscription(self):
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        self.hook(self.done("sub_1"))
        self.hook({"type": "customer.subscription.deleted",
                   "data": {"object": {"id": "sub_1", "customer": "cus_1"}}})
        self.hook(self.done("sub_1"))
        self.assertEqual(self.family()["stripe_subscription_status"], "canceled")
        self.assertFalse(server.card_subscription_exists(self.family()))
        self.assertEqual(self.family()["plan"], "village")


class TheOnlyParentLeaves(Base):
    ENV = {"STRIPE_SECRET_KEY": "sk_x", "STRIPE_WEBHOOK_SECRET": "whsec_x"}

    def setUp(self):
        super().setUp()
        self.cancelled = []
        self._saved = (server._stripe_cancel_now, server.send_account_deleted_email)
        server._stripe_cancel_now = lambda sid: (self.cancelled.append(sid) or True)

        async def no_mail(*a, **k):
            return {"sent": False}
        server.send_account_deleted_email = no_mail
        run(self.db["families"].insert_one({
            "family_id": "fam1", "plan": "executive", "stripe_customer_id": "cus_1",
            "stripe_subscription_id": "sub_1", "stripe_subscription_status": "active"}))
        self.add("mum", "Parent", name="Mum")
        run(self.db["vault"].insert_one({"doc_id": "d1", "family_id": "fam1",
                                         "owner_user_id": "mum", "visibility": "shared"}))

    def tearDown(self):
        server._stripe_cancel_now, server.send_account_deleted_email = self._saved
        super().tearDown()

    def add(self, uid, role, **flags):
        run(self.db["users"].insert_one({"user_id": uid, "family_id": "fam1",
                                         "email": f"{uid}@x.com", "name": uid, **flags}))
        run(self.db["family_members"].insert_one({"member_id": "m_" + uid, "family_id": "fam1",
                                                  "user_id": uid, "role": role, "name": uid}))
        run(self.db["user_sessions"].insert_one({"user_id": uid, "session_token": "t_" + uid}))

    def delete_mum(self):
        return run(server.delete_account(server.DeleteAccountIn(confirm=True),
                                         user={"user_id": "mum", "family_id": "fam1"}))

    def test_the_household_goes_and_a_teen_gets_one_of_their_own(self):
        self.add("tom", "teen", is_teen=True)
        self.add("gran", "Helper", is_helper=True)
        out = self.delete_mum()
        self.assertTrue(out["deleted_household"])
        self.assertEqual(self.cancelled, ["sub_1"])
        self.assertIsNone(self.family())
        self.assertEqual(run(self.db["vault"].count_documents({"family_id": "fam1"})), 0)
        for uid in ("tom", "gran"):
            u = run(self.db["users"].find_one({"user_id": uid}, {"_id": 0}))
            self.assertNotEqual(u["family_id"], "fam1", uid)
            self.assertFalse(u.get("is_teen") or u.get("is_helper"), uid)
            self.assertIsNotNone(run(self.db["families"].find_one({"family_id": u["family_id"]})), uid)
            self.assertEqual(run(self.db["user_sessions"].count_documents({"user_id": uid})), 0, uid)

    def test_a_co_parent_still_keeps_the_household(self):
        self.add("dad", "Parent")
        self.add("tom", "teen", is_teen=True)
        out = self.delete_mum()
        self.assertFalse(out["deleted_household"])
        self.assertEqual(self.cancelled, [])
        self.assertIsNotNone(self.family())
        tom = run(self.db["users"].find_one({"user_id": "tom"}, {"_id": 0}))
        self.assertEqual(tom["family_id"], "fam1")
        self.assertTrue(tom["is_teen"])


if __name__ == "__main__":
    unittest.main()
