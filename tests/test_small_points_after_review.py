"""The small points left after the full review of 2026-12-06.

Billing (approved by Roland: "Fix all four"):
  * Two adults each buying: the second purchase took over as payer, the first
    one's renewals were then ignored, and the household went to Free when the
    second ran out although the first was still being charged.
  * A one-off store purchase gave a paid plan that never ended.
  * A card status left behind ("unpaid", "paused", "incomplete") made a later
    store plan look card-billed, so its expiry never took it back.
  * The store end date was overwritten by events from someone who is not the
    payer.

Household ("Treat them as parents"): someone invited as Dad, Mum, Papa,
Maman... was not a parent.

Also: the invitation mail carried the inviter's name and relationship as
typed; a re-shared card's older lines stayed private; unhide answered "ok"
for a line the caller can no longer see; "my tasks" and push targeting
matched by display name.
"""
import asyncio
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
    from fastapi import HTTPException

DAY = 86400000


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE, "backend deps not installed")
class Base(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._get_db = server.get_db
        server.get_db = lambda: self.db
        self._secret = os.environ.get("RC_WEBHOOK_SECRET")
        os.environ["RC_WEBHOOK_SECRET"] = "s3cret"
        self.now = int(time.time() * 1000)

    def tearDown(self):
        server.get_db = self._get_db
        if self._secret is None:
            os.environ.pop("RC_WEBHOOK_SECRET", None)
        else:
            os.environ["RC_WEBHOOK_SECRET"] = self._secret

    def family(self):
        return run(self.db["families"].find_one({"family_id": "fam1"}, {"_id": 0}))


class TwoStoreSubscriptions(Base):
    def setUp(self):
        super().setUp()
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        for uid in ("mum", "dad"):
            run(self.db["users"].insert_one({"user_id": uid, "family_id": "fam1", "email": f"{uid}@x.com"}))
        # What RevenueCat would answer about each adult, when asked.
        self.store = {}
        self.stores = {}
        self._fetch = server._fetch_rc_subscriber
        self._key = os.environ.get("REVENUECAT_SECRET_KEY")
        os.environ["REVENUECAT_SECRET_KEY"] = "sk_test"

        async def fetch(user_id, secret):
            product = self.store.get(user_id)
            if not product:
                return {"subscriber": {"entitlements": {}}}
            ends = (server.utcnow() + server.timedelta(days=20)).isoformat()
            return {"subscriber": {"entitlements": {"premium": {
                "product_identifier": product, "expires_date": ends}},
                "subscriptions": {product: {"store": self.stores.get(user_id, "app_store")}}}}
        server._fetch_rc_subscriber = fetch

    def tearDown(self):
        server._fetch_rc_subscriber = self._fetch
        if self._key is None:
            os.environ.pop("REVENUECAT_SECRET_KEY", None)
        else:
            os.environ["REVENUECAT_SECRET_KEY"] = self._key
        super().tearDown()

    def rc(self, type_, uid, product="ahenora_family_monthly", **kw):
        return run(server.revenuecat_webhook({"event": {
            "type": type_, "app_user_id": uid, "product_id": product,
            "store": "APP_STORE", "environment": "PRODUCTION", **kw}}, authorization="Bearer s3cret"))

    def buy(self, uid, days=30, product="ahenora_family_monthly"):
        self.store[uid] = product
        self.rc("INITIAL_PURCHASE", uid, product=product, purchased_at_ms=self.now,
                expiration_at_ms=self.now + days * DAY)

    def end(self, uid, product="ahenora_family_monthly"):
        self.store.pop(uid, None)
        return self.rc("EXPIRATION", uid, product=product, expiration_at_ms=self.now - 1000)

    def test_a_second_purchase_of_the_same_plan_does_not_take_over(self):
        self.buy("mum")
        paid = self.family()["plan"]
        out = self.rc("INITIAL_PURCHASE", "dad", purchased_at_ms=self.now,
                      expiration_at_ms=self.now + 10 * DAY)
        self.assertFalse(out["applied"])
        fam = self.family()
        self.assertEqual(fam["rc_app_user_id"], "mum")
        self.assertEqual(fam["plan"], paid)

    def test_the_adult_who_carries_on_brings_their_own_store(self):
        # Review of PR H: a plan switch must go to the store the remaining
        # subscription is on, not to the ending payer's.
        self.buy("mum")
        self.store["dad"] = "ahenora_family_monthly"
        self.stores["dad"] = "play_store"
        self.end("mum")
        fam = self.family()
        self.assertEqual(fam["rc_app_user_id"], "dad")
        self.assertEqual(fam["rc_store"], "PLAY_STORE")

    def test_another_members_cancellation_leaves_the_payers_store_alone(self):
        # The payer's recorded date has passed (a late renewal webhook, a
        # grace period): another adult's cancellation still says nothing
        # about the household's subscription.
        self.buy("mum")
        run(self.db["families"].update_one({"family_id": "fam1"}, {"$set": {
            "rc_expires_at": server.utcnow() - server.timedelta(hours=1)}}))
        before = self.family()
        out = run(server.revenuecat_webhook({"event": {
            "type": "CANCELLATION", "app_user_id": "dad", "product_id": "goog_family",
            "store": "PLAY_STORE"}}, authorization="Bearer s3cret"))
        self.assertFalse(out["applied"])
        fam = self.family()
        self.assertEqual(fam["rc_store"], before["rc_store"])
        self.assertEqual(fam["rc_product_id"], before["rc_product_id"])
        self.assertEqual(fam["rc_app_user_id"], "mum")

    def test_the_second_one_ending_leaves_the_household_paid(self):
        self.buy("mum")
        paid = self.family()["plan"]
        self.buy("dad", days=10)
        self.end("dad")
        fam = self.family()
        self.assertEqual(fam["plan"], paid)
        self.assertEqual(fam["rc_app_user_id"], "mum")

    def test_when_the_payers_ends_another_adults_running_one_carries_the_household(self):
        self.buy("mum")
        paid = self.family()["plan"]
        self.buy("dad")
        self.end("mum")
        fam = self.family()
        self.assertEqual(fam["plan"], paid)
        self.assertEqual(fam["rc_app_user_id"], "dad")
        # And dad's own expiry later does end it.
        self.end("dad")
        self.assertEqual(self.family()["plan"], "village")

    def test_a_higher_plan_bought_second_takes_over_and_is_not_undone(self):
        self.buy("mum", product="ahenora_duo_monthly")
        self.assertEqual(self.family()["plan"], "duo")
        self.buy("dad", product="ahenora_family_monthly")
        fam = self.family()
        self.assertEqual((fam["plan"], fam["rc_app_user_id"]), ("executive", "dad"))
        out = self.rc("RENEWAL", "mum", product="ahenora_duo_monthly",
                      purchased_at_ms=self.now, expiration_at_ms=self.now + 60 * DAY)
        self.assertFalse(out["applied"])
        self.assertEqual(self.family()["plan"], "executive")
        # Dad's ends: Mum's Duo still runs, so the household is on Duo, not Free.
        self.end("dad")
        fam = self.family()
        self.assertEqual((fam["plan"], fam["rc_app_user_id"]), ("duo", "mum"))

    def test_another_adult_switching_up_in_the_store_carries_the_household(self):
        self.buy("mum", product="ahenora_duo_monthly")
        self.store["dad"] = "ahenora_duo_monthly"
        self.rc("PRODUCT_CHANGE", "dad", product="ahenora_duo_monthly",
                new_product_id="ahenora_household_monthly", expiration_at_ms=self.now + 30 * DAY)
        fam = self.family()
        self.assertEqual((fam["plan"], fam["rc_app_user_id"]), ("household", "dad"))

    def test_another_adults_expiry_never_ends_the_payers_plan(self):
        # Even when the payer's recorded date has passed (store grace period,
        # late renewal), someone else's subscription ending changes nothing.
        self.buy("mum")
        paid = self.family()["plan"]
        run(self.db["families"].update_one({"family_id": "fam1"}, {"$set": {
            "rc_expires_at": server.utcnow() - server.timedelta(hours=2)}}))
        self.end("dad")
        self.assertEqual(self.family()["plan"], paid)

    def test_with_nobody_else_paying_the_payers_expiry_still_ends_it(self):
        self.buy("mum")
        self.end("mum")
        self.assertEqual(self.family()["plan"], "village")

    def test_a_store_lookup_failure_falls_back_to_free(self):
        async def broken(user_id, secret):
            raise RuntimeError("down")
        server._fetch_rc_subscriber = broken
        self.buy("mum")
        self.end("mum")
        self.assertEqual(self.family()["plan"], "village")

    def test_a_one_off_purchase_gives_no_plan(self):
        out = self.rc("NON_RENEWING_PURCHASE", "mum", purchased_at_ms=self.now)
        self.assertFalse(out["applied"])
        fam = self.family()
        self.assertEqual(fam["plan"], "village")
        self.assertFalse(fam.get("rc_app_user_id"))

    def test_someone_elses_event_does_not_move_the_payers_end_date(self):
        self.buy("mum")
        ends = self.family()["rc_expires_at"]
        self.rc("CANCELLATION", "dad", expiration_at_ms=self.now + 2 * DAY)
        self.assertEqual(self.family()["rc_expires_at"], ends)

    def test_a_leftover_card_status_does_not_shield_a_store_plan(self):
        # Paid by card once, the card failed (plan went to Free, status
        # "unpaid"), then a store subscription was bought and has now expired.
        run(self.db["families"].update_one({"family_id": "fam1"}, {"$set": {
            "stripe_customer_id": "cus_1", "stripe_subscription_id": "sub_1",
            "stripe_subscription_status": "unpaid"}}))
        self.buy("mum")
        self.assertNotEqual(self.family()["plan"], "village")
        self.assertFalse(server.billed_by_card(self.family()))
        self.end("mum")
        self.assertEqual(self.family()["plan"], "village")

    def test_a_live_card_subscription_is_still_card_billed(self):
        for status in ("active", "trialing", "past_due", None):
            fam = {"stripe_customer_id": "cus_1", "plan": "household",
                   "stripe_subscription_status": status}
            self.assertTrue(server.billed_by_card(fam), status)
        for status in ("canceled", "incomplete_expired", "unpaid", "paused", "incomplete"):
            fam = {"stripe_customer_id": "cus_1", "plan": "household",
                   "stripe_subscription_status": status}
            self.assertFalse(server.billed_by_card(fam), status)


@unittest.skipUnless(HAVE, "backend deps not installed")
class ParentWords(unittest.TestCase):
    def test_dad_mum_and_their_translations_are_parents(self):
        for role in ("Parent", "Co-parent", "Dad", "mum", "Mom", "Father", "Mother",
                     "Papa", "Maman", "Mamá", "Papá", "Vater", "Mutter", "  DAD "):
            self.assertTrue(server._is_parent_role(role), role)

    def test_other_family_members_are_not(self):
        for role in ("Grandma", "Nanny", "Child", "Uncle", "", None, "Dadu"):
            self.assertFalse(server._is_parent_role(role), role)


class ParentsCountedTheSameWay(Base):
    def setUp(self):
        super().setUp()
        run(self.db["families"].insert_one({"family_id": "fam1", "plan": "village"}))
        run(self.db["family_members"].insert_one({"family_id": "fam1", "member_id": "m1", "role": "Parent"}))
        run(self.db["family_members"].insert_one({"family_id": "fam1", "member_id": "m2", "role": "Dad"}))

    def test_a_dad_counts_toward_the_two_parents(self):
        self.assertEqual(run(server._count_parents(self.db, "fam1")), 2)
        with self.assertRaises(HTTPException) as ctx:
            run(server._enforce_parent_limit(self.db, "fam1", "Mum"))
        self.assertEqual(ctx.exception.status_code, 409)

    def test_a_grandma_is_still_not_a_parent(self):
        run(server._enforce_parent_limit(self.db, "fam1", "Grandma"))


@unittest.skipUnless(HAVE, "backend deps not installed")
class TheInvitationMail(unittest.TestCase):
    def test_a_link_in_the_inviters_name_or_relationship_never_reaches_the_inbox(self):
        mail = server.build_invite_email(
            "x@y.com", "https://ahenora.com/invite/t", "Win money at evil.com now",
            relationship="click www.evil.com")
        blob = mail["subject"] + mail["text"] + mail["html"]
        self.assertNotIn("evil", blob)
        self.assertIn("A family member", mail["subject"])

    def test_a_plain_name_and_relationship_still_read_as_before(self):
        mail = server.build_invite_email(
            "x@y.com", "https://ahenora.com/invite/t", "Roland", relationship="Nanny")
        self.assertIn("Roland invited you to join their household as their Nanny", mail["subject"])

    def test_a_paragraph_is_cut_to_one_short_line(self):
        mail = server.build_invite_email(
            "x@y.com", "https://ahenora.com/invite/t", "Roland\n\nDear customer " + "a" * 200)
        self.assertNotIn("\n\nDear", mail["subject"])
        self.assertLess(len(mail["subject"]), 200)


class TheFeed(Base):
    CARD = {"type": "TASK", "title": "Bins", "due_date": None, "priority": "MEDIUM",
            "created_at": None, "source": "manual", "time_set": False}

    def setUp(self):
        super().setUp()
        self.mum = {"user_id": "mum", "family_id": "fam1", "name": "Ama", "email": "m@x.com"}
        self.dad = {"user_id": "dad", "family_id": "fam1", "name": "Kofi", "email": "d@x.com"}

    def test_unhide_is_not_found_for_a_line_since_made_private_to_others(self):
        run(self.db["activity"].insert_one({
            "activity_id": "a1", "family_id": "fam1", "shared": True,
            "visible_to": ["mum"], "hidden_by": ["dad"], "created_at": server.utcnow()}))
        with self.assertRaises(HTTPException) as ctx:
            run(server.unhide_activity("a1", user=self.dad))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_unhide_still_works_for_a_line_you_can_see(self):
        run(self.db["activity"].insert_one({
            "activity_id": "a1", "family_id": "fam1", "shared": True,
            "hidden_by": ["dad"], "created_at": server.utcnow()}))
        self.assertTrue(run(server.unhide_activity("a1", user=self.dad))["ok"])

    def test_my_tasks_follow_the_account_not_the_first_name(self):
        twin = {"user_id": "u_twin", "family_id": "fam1", "name": "Ama", "email": "t@x.com"}
        run(self.db["cards"].insert_one({
            "card_id": "c1", "family_id": "fam1", "status": "TODO", "shared": True,
            "assignee": "Ama", "visible_to": ["mum", "dad"], **self.CARD}))
        run(self.db["cards"].insert_one({
            "card_id": "c2", "family_id": "fam1", "status": "TODO", "shared": True,
            "assignee": "Ama", **self.CARD}))
        mine = [c["card_id"] for c in run(server.list_assigned_to_me(user=self.mum))]
        theirs = [c["card_id"] for c in run(server.list_assigned_to_me(user=twin))]
        self.assertEqual(sorted(mine), ["c1", "c2"])
        # The twin is not on c1's list; c2 predates recorded visibility.
        self.assertEqual(theirs, ["c2"])

    def test_a_child_with_the_same_name_does_not_swallow_the_push(self):
        run(self.db["family_members"].insert_one({"family_id": "fam1", "name": "Ama", "member_id": "k1"}))
        run(self.db["family_members"].insert_one({"family_id": "fam1", "name": "Ama", "user_id": "mum"}))
        self.assertEqual(run(server.resolve_member_user_id(self.db, "fam1", "ama")), "mum")
