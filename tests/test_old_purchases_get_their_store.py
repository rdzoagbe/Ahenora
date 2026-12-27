"""The purchases recorded before the store was written down get one.

The store a payment came through was first kept on 2026-09-22. Every purchase
recorded before that has none, and the admin screen counts those as "Unknown
store": thirty-six of them when the founder asked where they came from. The
payment provider still knows, so the server asks it and fills the blank.

What is pinned here is as much what the pass must NOT do as what it does. It
writes on the billing log only, never on a household. It fills blanks and never
overwrites what the provider said at the time. It does not guess: a row with
nobody to ask about stays unknown. And it stops asking.
"""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

try:
    import fastapi  # noqa: F401
    HAVE_DEPS = True
except ImportError:
    HAVE_DEPS = False

if HAVE_DEPS:
    import server
    from fake_mongo import FakeDatabase


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE_DEPS, "backend dependencies not installed")
class OldPurchasesGetTheirStore(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self.asked = []
        self.subscribers = {}
        self.down = set()
        self._fetch = server._fetch_rc_subscriber

        async def fetch(user_id, secret):
            self.asked.append(user_id)
            if user_id in self.down:
                raise server.HTTPException(status_code=502, detail="RevenueCat error 500")
            return {"subscriber": self.subscribers.get(user_id, {})}
        server._fetch_rc_subscriber = fetch

    def tearDown(self):
        server._fetch_rc_subscriber = self._fetch

    def add(self, event_id, **kw):
        # No "store" and no "environment" key at all: that is what a row
        # written before either was recorded really looks like.
        row = {"event_id": event_id, "source": "revenuecat", "matched": True,
               "family_id": "fam1", "event_type": "RENEWAL",
               "app_user_id": "u1", "product_id": "duo:monthly",
               "received_at": server.utcnow()}
        row.update(kw)
        run(self.db["billing_events"].insert_one(row))

    def row(self, event_id):
        return run(self.db["billing_events"].find_one({"event_id": event_id}))

    def label(self, secret="key"):
        return run(server.label_billing_event_stores(self.db, secret=secret))

    def test_an_old_purchase_takes_the_store_the_provider_names(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": False}}}
        self.add("e1")
        self.assertEqual(self.label(), {"labelled": 1, "asked": 1})
        row = self.row("e1")
        self.assertEqual(row["store"], "PLAY_STORE")
        self.assertEqual(row["store_source"], "revenuecat_lookup")
        self.assertEqual(row["environment"], "PRODUCTION")
        self.assertEqual(row["environment_source"], "revenuecat_lookup")

    def test_a_play_product_is_found_without_its_base_plan(self):
        """The event says "duo:monthly"; the provider may file it as "duo"."""
        self.subscribers["u1"] = {"subscriptions": {
            "duo": {"store": "play_store", "is_sandbox": False}}}
        self.add("e1")
        self.label()
        self.assertEqual(self.row("e1")["store"], "PLAY_STORE")

    def test_the_exact_product_wins_over_the_shortened_one(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo": {"store": "app_store"},
            "duo:monthly": {"store": "play_store"}}}
        self.add("e1")
        self.label()
        self.assertEqual(self.row("e1")["store"], "PLAY_STORE")

    def test_a_test_purchase_is_marked_as_one_and_stops_counting_as_money(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": True}}}
        self.add("e1")
        self.assertFalse(server.is_test_billing_event(self.row("e1")))
        self.label()
        row = self.row("e1")
        self.assertEqual(row["environment"], "SANDBOX")
        self.assertTrue(server.is_test_billing_event(row))

    def test_one_customer_is_asked_about_once(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": False}}}
        for i in range(5):
            self.add(f"e{i}")
        self.assertEqual(self.label(), {"labelled": 5, "asked": 1})
        self.assertEqual(self.asked, ["u1"])

    def test_a_labelled_log_asks_nobody(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": False}}}
        self.add("e1")
        self.label()
        self.asked.clear()
        self.assertEqual(self.label(), {"labelled": 0, "asked": 0})
        self.assertEqual(self.asked, [])

    def test_what_the_provider_said_at_the_time_is_never_overwritten(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "app_store", "is_sandbox": True}}}
        self.add("kept", store="PLAY_STORE", environment="PRODUCTION")
        self.add("half", environment="PRODUCTION")
        self.label()
        kept = self.row("kept")
        self.assertEqual(kept["store"], "PLAY_STORE")
        self.assertEqual(kept["environment"], "PRODUCTION")
        self.assertNotIn("store_source", kept)
        half = self.row("half")
        self.assertEqual(half["store"], "APP_STORE")
        self.assertEqual(half["environment"], "PRODUCTION")
        self.assertNotIn("environment_source", half)

    def test_a_card_payment_needs_no_question(self):
        self.add("e1", source="stripe", event_type="invoice.paid",
                 app_user_id="cus_1", product_id=None)
        self.assertEqual(self.label(secret=""), {"labelled": 1, "asked": 0})
        self.assertEqual(self.row("e1")["store"], "STRIPE")

    def test_a_row_with_nobody_to_ask_about_stays_unknown_and_is_settled(self):
        self.add("nobody", app_user_id=None)
        self.add("nothing", product_id=None)
        self.label()
        self.label()
        for event_id in ("nobody", "nothing"):
            row = self.row(event_id)
            self.assertFalse(row.get("store"))
            self.assertEqual(row["store_label_tries"], server.BILLING_STORE_LABEL_TRIES)
        self.assertEqual(self.asked, [])

    def test_a_product_the_provider_no_longer_lists_is_not_guessed(self):
        self.subscribers["u1"] = {"subscriptions": {
            "something_else": {"store": "app_store"}}}
        self.add("e1")
        self.label()
        row = self.row("e1")
        self.assertFalse(row.get("store"))
        self.assertFalse(row.get("environment"))
        self.assertEqual(row["store_label_tries"], 1)

    def test_it_stops_asking_once_the_answer_is_no(self):
        self.subscribers["u1"] = {"subscriptions": {}}
        self.add("e1")
        for _ in range(server.BILLING_STORE_LABEL_TRIES + 3):
            self.label()
        self.assertEqual(len(self.asked), server.BILLING_STORE_LABEL_TRIES)
        self.assertFalse(self.row("e1").get("store"))

    def test_no_answer_is_not_a_no(self):
        """A day of the provider being down must not settle the rows for good."""
        self.down.add("u1")
        self.add("e1")
        for _ in range(server.BILLING_STORE_LABEL_TRIES + 3):
            self.label()
        self.assertNotIn("store_label_tries", self.row("e1"))
        self.down.clear()
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": False}}}
        self.label()
        self.assertEqual(self.row("e1")["store"], "PLAY_STORE")

    def test_a_purchase_that_reached_nobody_is_never_called_a_test(self):
        """The mark would take it out of the count and out of the replay, on
        the strength of an answer about today."""
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": True}}}
        self.add("e1", matched=False, family_id=None)
        self.label()
        row = self.row("e1")
        self.assertEqual(row["store"], "PLAY_STORE")
        self.assertFalse(row.get("environment"))
        self.assertFalse(server.is_test_billing_event(row))

    def test_a_short_name_from_another_store_is_not_taken(self):
        """ "duo" on the App Store is not the "duo:monthly" a Play phone sent."""
        self.subscribers["u1"] = {"subscriptions": {
            "duo": {"store": "app_store", "is_sandbox": True}}}
        self.add("e1")
        self.label()
        row = self.row("e1")
        self.assertFalse(row.get("store"))
        self.assertFalse(row.get("environment"))
        self.assertIsNone(server.rc_store_for_product(self.subscribers["u1"], "duo:monthly"))

    def test_one_odd_row_does_not_cost_the_rows_after_it(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "play_store", "is_sandbox": "yes"}}}
        self.add("odd1", store_label_tries="many")
        self.add("odd2", app_user_id=12345)
        self.add("odd3", product_id=["duo"])
        self.add("good")
        self.label()
        self.assertEqual(self.row("odd1")["store"], "PLAY_STORE")
        self.assertFalse(self.row("odd2").get("store"))
        self.assertFalse(self.row("odd3").get("store"))
        good = self.row("good")
        self.assertEqual(good["store"], "PLAY_STORE")
        self.assertFalse(good.get("environment"))

    def test_a_store_that_arrived_meanwhile_is_not_written_over(self):
        self.subscribers["u1"] = {"subscriptions": {
            "duo:monthly": {"store": "app_store", "is_sandbox": False}}}
        self.add("e1")
        fetch = server._fetch_rc_subscriber

        async def slow(user_id, secret):
            run_now = await fetch(user_id, secret)
            await self.db["billing_events"].update_one(
                {"event_id": "e1"}, {"$set": {"store": "PLAY_STORE"}})
            return run_now
        server._fetch_rc_subscriber = slow
        self.label()
        row = self.row("e1")
        self.assertEqual(row["store"], "PLAY_STORE")
        self.assertNotIn("store_source", row)

    def test_no_key_spends_no_tries(self):
        self.add("e1")
        self.assertEqual(self.label(secret=""), {"labelled": 0, "asked": 0})
        self.assertNotIn("store_label_tries", self.row("e1"))
        self.assertEqual(self.asked, [])

    def test_a_dashboard_ping_is_left_blank(self):
        self.add("e1", event_type="TEST")
        self.label()
        self.assertEqual(self.asked, [])
        self.assertFalse(self.row("e1").get("store"))

    def test_no_household_is_touched(self):
        """It labels the log. A plan is somebody's money."""
        family = {"family_id": "fam1", "plan": "free", "billing_cycle": None}
        run(self.db["families"].insert_one(dict(family)))
        self.subscribers["u1"] = {
            "entitlements": {"premium": {"expires_date": None,
                                         "product_identifier": "duo:monthly"}},
            "subscriptions": {"duo:monthly": {"store": "play_store",
                                              "is_sandbox": False}}}
        self.add("e1")
        self.label()
        after = run(self.db["families"].find_one({"family_id": "fam1"}))
        after.pop("_id", None)
        self.assertEqual(after, family)
        for name in ("users", "family_members", "notifications"):
            self.assertIsNone(run(self.db[name].find_one({})), name)
        row = self.row("e1")
        self.assertEqual((row["matched"], row["family_id"], row["event_type"],
                          row["app_user_id"], row["product_id"]),
                         (True, "fam1", "RENEWAL", "u1", "duo:monthly"))

    def test_the_screen_then_counts_it_under_its_store(self):
        admin, get_db = server.is_admin_user, server.get_db
        server.is_admin_user = lambda u: True
        server.get_db = lambda: self.db
        try:
            def read():
                return run(server.admin_billing_events(
                    user={"user_id": "a", "family_id": "fam0"}, limit=40))["purchases_by_store"]
            self.subscribers["u1"] = {"subscriptions": {
                "duo:monthly": {"store": "play_store", "is_sandbox": False}}}
            self.subscribers["tester"] = {"subscriptions": {
                "duo:monthly": {"store": "play_store", "is_sandbox": True}}}
            self.add("real")
            self.add("test", app_user_id="tester")
            self.assertEqual(read(), {"unknown": 2})
            self.label()
            self.assertEqual(read(), {"PLAY_STORE": 1})
        finally:
            server.is_admin_user, server.get_db = admin, get_db

    def test_the_sweep_loop_runs_it(self):
        source = open(os.path.join(os.path.dirname(__file__), "..", "backend", "server.py"),
                      encoding="utf-8").read()
        loop = source.split("async def _billing_sweep_loop", 1)[1].split("\n@app.", 1)[0]
        calls = [loop.index(f"await {name}(get_db())") for name in (
            "sweep_billing_once", "replay_unmatched_billing", "label_billing_event_stores")]
        self.assertEqual(calls, sorted(calls), "the money comes first, the labels last")
        self.assertLess(loop.index("try:"), calls[0])
        self.assertLess(calls[-1], loop.index("except Exception"))


if __name__ == "__main__":
    unittest.main()
