"""A job handed to one person stays between the parents and that person.

An assigned task carries `visible_to` (the parents and the assignee) and the
task screens obey it. The full review of 2026-12-06 found four places that did
not:

  * search matched cards on `shared: True` alone, so a helper typing two words
    found the title of a job handed to the co-parent;
  * search listed vault titles to a helper, who cannot open the vault at all;
  * the household feed carried "Roland created / gave / finished <title>" for
    such a job to everyone in the household;
  * the new-card, completion and hand-off pushes put its title on the lock
    screen of people who could not open it.

Run with:  python3 -m pytest tests/test_household_privacy.py -q
"""
import asyncio
import os
import sys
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

ROLAND = {"user_id": "u1", "family_id": "fam1", "name": "Roland"}
KIM = {"user_id": "u2", "family_id": "fam1", "name": "Kim"}
SAM = {"user_id": "u3", "family_id": "fam1", "name": "Sam", "is_helper": True}

JOB = "Pay the lawyer"


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE, "backend deps not installed")
class AJobHandedToOnePerson(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._saved = (server.get_db, server.send_push_to_user)
        server.get_db = lambda: self.db
        self.pushes = []

        async def capture(database, user_id, title, body, data, **kw):
            self.pushes.append((user_id, title, body))
        server.send_push_to_user = capture

        for u, role in ((ROLAND, "Parent"), (KIM, "Parent"), (SAM, "Helper")):
            run(self.db["users"].insert_one({**u, "language": "en"}))
            run(self.db["family_members"].insert_one({
                "member_id": "m" + u["user_id"], "family_id": "fam1",
                "user_id": u["user_id"], "name": u["name"], "role": role}))

    def tearDown(self):
        server.get_db, server.send_push_to_user = self._saved

    def handed_to_kim(self):
        card = run(server.create_card(server.CardIn(title=JOB, assignee="Kim"), user=dict(ROLAND)))
        row = run(self.db["cards"].find_one({"card_id": card["card_id"]}, {"_id": 0}))
        self.assertEqual(row["visible_to"], ["u1", "u2"])  # the premise: Sam is not in it
        return row

    def titles_seen_by(self, uid):
        return [b for (u, _t, b) in self.pushes if u == uid] + \
               [t for (u, t, _b) in self.pushes if u == uid]

    # ---- search ---------------------------------------------------------------

    def test_search_does_not_find_a_job_handed_to_someone_else(self):
        self.handed_to_kim()
        hits = run(server.search_everything(q="lawyer", user=dict(SAM)))["results"]
        self.assertEqual(hits, [])
        for who in (ROLAND, KIM):
            hits = run(server.search_everything(q="lawyer", user=dict(who)))["results"]
            self.assertEqual([h["title"] for h in hits], [JOB], who["name"])

    def test_search_shows_a_helper_no_document_titles(self):
        run(self.db["vault"].insert_one({
            "doc_id": "d1", "family_id": "fam1", "title": "Lawyer letter",
            "owner_user_id": "u1", "visibility": "shared"}))
        self.assertEqual(run(server.search_everything(q="lawyer", user=dict(SAM)))["results"], [])
        hits = run(server.search_everything(q="lawyer", user=dict(KIM)))["results"]
        self.assertEqual([h["title"] for h in hits], ["Lawyer letter"])

    # ---- the household feed ---------------------------------------------------

    def feed(self, who):
        return [a["subject"] for a in run(server.list_activity(user=dict(who)))]

    def test_the_feed_keeps_the_job_from_people_who_cannot_open_it(self):
        row = self.handed_to_kim()
        run(server.update_card(row["card_id"], server.CardPatchIn(status="DONE"), user=dict(KIM)))
        self.assertNotIn(JOB, self.feed(SAM))
        self.assertIn(JOB, self.feed(ROLAND))
        self.assertIn(JOB, self.feed(KIM))
        # Nor can Sam clear or restore a line they were never shown.
        line = run(self.db["activity"].find_one({"subject": JOB}, {"_id": 0}))
        with self.assertRaises(server.HTTPException) as e:
            run(server.delete_activity(line["activity_id"], user=dict(SAM)))
        self.assertEqual(e.exception.status_code, 404)

    def test_the_feed_follows_the_card_when_it_is_handed_on(self):
        row = self.handed_to_kim()
        self.assertNotIn(JOB, self.feed(SAM))
        run(server.update_card(row["card_id"], server.CardPatchIn(assignee="Sam"), user=dict(ROLAND)))
        self.assertIn(JOB, self.feed(SAM))

    def test_lines_from_before_scoping_and_everyday_lines_stay_for_everyone(self):
        run(self.db["activity"].insert_one({
            "activity_id": "old", "family_id": "fam1", "actor_user_id": "u1",
            "kind": "task_done", "subject": "Old line", "shared": True,
            "hidden_by": [], "created_at": server.utcnow()}))
        run(server.create_card(server.CardIn(title="Buy bread"), user=dict(ROLAND)))
        feed = self.feed(SAM)
        self.assertIn("Old line", feed)

    def test_a_run_of_hidden_lines_does_not_empty_the_feed(self):
        run(self.db["activity"].insert_one({
            "activity_id": "first", "family_id": "fam1", "actor_user_id": "u1",
            "kind": "list_cleared", "subject": "Everyone's", "shared": True,
            "hidden_by": [], "created_at": server.utcnow()}))
        for i in range(5):
            run(self.db["activity"].insert_one({
                "activity_id": f"s{i}", "family_id": "fam1", "actor_user_id": "u1",
                "kind": "task_done", "subject": JOB, "shared": True, "hidden_by": [],
                "visible_to": ["u1", "u2"], "created_at": server.utcnow()}))
        self.assertEqual([a["subject"] for a in run(server.list_activity(limit=2, user=dict(SAM)))],
                         ["Everyone's"])

    # ---- pushes ---------------------------------------------------------------

    def test_no_push_names_the_job_to_someone_who_cannot_open_it(self):
        row = self.handed_to_kim()
        run(server.update_card(row["card_id"], server.CardPatchIn(status="DONE"), user=dict(KIM)))
        self.assertTrue(self.pushes)  # the parents were told
        self.assertEqual([p for p in self.pushes if p[0] == "u3"], [])

    def test_a_job_shared_with_chosen_people_tells_only_them_it_is_done(self):
        card = {"card_id": "c9", "family_id": "fam1", "title": JOB, "shared": True,
                "created_by_user_id": "u2", "visible_to": ["u2", "u3"]}
        run(server.notify_completion(self.db, dict(KIM), card))
        self.assertEqual(self.pushes, [])   # Roland is a parent, but not chosen
        run(server.send_new_card_alert("fam1", card, created_by_user_id="u2"))
        self.assertEqual([p[0] for p in self.pushes], ["u3"])

    def test_an_everyday_card_still_reaches_everyone(self):
        run(server.create_card(server.CardIn(title="Buy bread"), user=dict(ROLAND)))
        self.assertEqual(sorted({p[0] for p in self.pushes}), ["u2", "u3"])

    # ---- found by the review of PR 828 -----------------------------------------

    def test_making_the_job_private_does_not_hand_its_lines_to_everyone(self):
        row = self.handed_to_kim()
        run(server.update_card(row["card_id"], server.CardPatchIn(assignee="", shared=False),
                               user=dict(ROLAND)))
        self.assertNotIn(JOB, self.feed(SAM))
        self.assertNotIn(JOB, self.feed(KIM))
        self.assertIn(JOB, self.feed(ROLAND))

    def test_sharing_it_again_brings_its_lines_back(self):
        # Small points after the review: lines logged while it was private
        # stayed private after it was shared again.
        row = self.handed_to_kim()
        run(server.update_card(row["card_id"], server.CardPatchIn(assignee="", shared=False),
                               user=dict(ROLAND)))
        run(server.update_card(row["card_id"], server.CardPatchIn(shared=True), user=dict(ROLAND)))
        self.assertIn(JOB, self.feed(KIM))
        self.assertIn(JOB, self.feed(SAM))

    def test_a_childs_finished_chore_is_announced_only_to_who_may_see_it(self):
        run(self.db["family_members"].insert_one({
            "member_id": "m_ama", "family_id": "fam1", "name": "Ama", "role": "Child",
            "stars": 0, "pin_hash": server.sha256("1234")}))
        run(self.db["family_members"].update_one({"member_id": "mu1"},
                                                 {"$set": {"pin_hash": server.sha256("9999")}}))
        card = run(server.create_card(server.CardIn(title=JOB, assignee="Ama"), user=dict(ROLAND)))
        self.pushes.clear()
        token = run(server.start_kid_session(
            server.ChildSessionIn(member_id="m_ama", pin="1234"), user=dict(ROLAND)))["session_token"]
        child = run(server.require_child(authorization=f"Bearer {token}"))
        run(server.kid_finish_chore(card["card_id"], child=child))
        self.assertEqual(sorted({p[0] for p in self.pushes}), ["u1", "u2"])
        self.assertNotIn(JOB, self.feed(SAM))
        self.assertIn(JOB, self.feed(KIM))

    def test_a_surprise_pot_stays_out_of_the_celebrants_hidden_list(self):
        run(self.db["gift_pots"].insert_one({"pot_id": "pot1", "family_id": "fam1",
                                             "title": "Kim's 40th", "for_user_id": "u2"}))
        run(server.log_activity(self.db, dict(ROLAND), "pot_pledge", "Kim's 40th", 20,
                                ref="pot1", hidden_by=["u2"]))
        self.assertEqual(run(server.list_hidden_activity(user=dict(KIM))), [])
        line = run(self.db["activity"].find_one({"ref": "pot1"}, {"_id": 0}))
        with self.assertRaises(server.HTTPException):
            run(server.unhide_activity(line["activity_id"], user=dict(KIM)))
        self.assertNotIn("Kim's 40th", self.feed(KIM))
        self.assertIn("Kim's 40th", self.feed(SAM))

    def test_parents_hear_about_a_teens_own_private_task(self):
        run(self.db["users"].insert_one({"user_id": "u4", "family_id": "fam1", "name": "Tia",
                                         "is_teen": True, "language": "en"}))
        run(self.db["family_members"].insert_one({"member_id": "mu4", "family_id": "fam1",
                                                  "user_id": "u4", "name": "Tia", "role": "teen"}))
        card = {"card_id": "t1", "family_id": "fam1", "title": "Tia private", "shared": False,
                "created_by_user_id": "u4"}
        run(server.send_coparent_alert("fam1", "Tia finished a task", "x", "teen_approval",
                                       created_by_user_id="u4", card=card))
        self.assertEqual(sorted(p[0] for p in self.pushes), ["u1", "u2"])

    def test_the_approval_list_keeps_the_parents_tasks_from_a_helper(self):
        row = self.handed_to_kim()
        run(self.db["cards"].update_one({"card_id": row["card_id"]},
                                        {"$set": {"teen_star_status": "pending"}}))
        self.assertEqual(run(server.teen_approvals(user=dict(SAM)))["approvals"], [])
        with self.assertRaises(server.HTTPException):
            run(server.resolve_teen_approval(row["card_id"], server.TeenApprovalIn(approve=False),
                                             user=dict(SAM)))
        self.assertEqual([a["title"] for a in run(server.teen_approvals(user=dict(KIM)))["approvals"]], [JOB])


if __name__ == "__main__":
    unittest.main()
