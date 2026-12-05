"""A join that is refused half-way must leave nothing behind.

A security scan (2026-12) found that every join path moved the account into the
household first and wrote its member row second. A join the second step refused
(the two-parent backstop, an under-13 teen invite) left a stranger in the
household with NO member row, and the member-removal route reads "no row" as
"the owner who predates member rows": the stranger could then remove the real
parents. Two fixes are pinned here:

  * `join_household` makes the join all-or-nothing;
  * the two-parent cap at invite time also counts a typed "Parent"/"Co-parent"
    relationship, which used to skip the cap and be accepted later.

Run with:  python3 -m unittest discover -s tests -v
"""
import asyncio
import os
import sys
import unittest
from datetime import timedelta

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

try:
    import fastapi  # noqa: F401
    import server
    from fake_mongo import FakeDatabase
    from fastapi import HTTPException
    HAVE = True
except ImportError:
    HAVE = False


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE, "backend deps not installed")
class AFailedJoinLeavesNoTrace(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._get_db = server.get_db
        server.get_db = lambda: self.db
        run(self._seed())

    def tearDown(self):
        server.get_db = self._get_db

    async def _seed(self):
        now = server.utcnow()
        # A household with its two parents already in place.
        await self.db["families"].insert_one({
            "family_id": "fam_full", "plan": "village", "billing_cycle": "monthly",
            "grandfathered": False, "updated_at": now})
        for mid, uid, name, role, days in (
                ("m_owner", "u_owner", "Owner", "Parent", 0),
                ("m_co", "u_co", "Co", "Co-parent", 5)):
            await self.db["family_members"].insert_one({
                "member_id": mid, "family_id": "fam_full", "user_id": uid,
                "email": f"{uid}@x.com", "name": name, "role": role,
                "created_at": now - timedelta(days=100 - days)})
            await self.db["users"].insert_one({
                "user_id": uid, "family_id": "fam_full", "email": f"{uid}@x.com",
                "name": name})
        # An outsider with a household of their own.
        await self.db["families"].insert_one({
            "family_id": "fam_out", "plan": "village", "updated_at": now})
        await self.db["users"].insert_one({
            "user_id": "u_out", "family_id": "fam_out", "email": "out@x.com",
            "name": "Outsider"})
        await self.db["family_members"].insert_one({
            "member_id": "m_out", "family_id": "fam_out", "user_id": "u_out",
            "email": "out@x.com", "name": "Outsider", "role": "Parent",
            "created_at": now})

    def _outsider(self):
        return run(self.db["users"].find_one({"user_id": "u_out"}, {"_id": 0}))

    def _rows_for(self, uid, family_id):
        return [m for m in self.db["family_members"].rows
                if m.get("user_id") == uid and m.get("family_id") == family_id]

    # ---- the parent cap at invite time ---------------------------------

    def test_a_typed_parent_relationship_counts_toward_the_two_parent_cap(self):
        for typed in ("Parent", "parent", "Co-parent", " Co-Parent ", "co-parent"):
            with self.assertRaises(HTTPException, msg=typed) as ctx:
                run(server._enforce_parent_limit(self.db, "fam_full", typed))
            self.assertEqual(ctx.exception.status_code, 409)

    def test_an_empty_relationship_still_counts_and_a_named_one_still_does_not(self):
        with self.assertRaises(HTTPException):
            run(server._enforce_parent_limit(self.db, "fam_full", None))
        # Grandma, Nanny and the like are family members, never blocked here.
        for named in ("Grandma", "Nanny", "Parent's friend"):
            run(server._enforce_parent_limit(self.db, "fam_full", named))

    def test_a_household_with_room_still_takes_a_typed_parent_invite(self):
        # The outsider's household has one parent: one more is fine.
        run(server._enforce_parent_limit(self.db, "fam_out", "Parent"))

    # ---- the join is all or nothing -------------------------------------

    def _invite(self, **extra):
        doc = {"invite_id": "inv1", "token": "tok1", "family_id": "fam_full",
               "status": "pending", "email": "out@x.com",
               "relationship": "Parent",
               "expires_at": server.utcnow() + timedelta(days=5)}
        doc.update(extra)
        run(self.db["family_invites"].insert_one(doc))
        return doc

    def test_a_refused_parent_join_puts_the_account_back_where_it_was(self):
        # An invite made while there was room, accepted once the household is
        # full: the backstop refuses, and the account must not stay inside.
        invite = self._invite()
        with self.assertRaises(HTTPException) as ctx:
            run(server._accept_invite_for_user(
                self.db, self._outsider(), invite, "fam_full"))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self._outsider()["family_id"], "fam_out")
        self.assertEqual(self._rows_for("u_out", "fam_full"), [])

    def test_the_stranger_cannot_remove_the_real_parents_after_a_refused_join(self):
        invite = self._invite()
        with self.assertRaises(HTTPException):
            run(server._accept_invite_for_user(
                self.db, self._outsider(), invite, "fam_full"))
        stranger = self._outsider()
        # Back in their own household, the co-parent is not theirs to remove.
        with self.assertRaises(HTTPException) as ctx:
            run(server.delete_family_member("m_co", user=stranger))
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(len(self._rows_for("u_co", "fam_full")), 1)

    def test_a_refused_teen_join_leaves_no_restriction_flag_behind(self):
        # A teen invite for a child recorded as under 13 is refused after the
        # is_teen flag was already written: that flag locked the account out of
        # its own household.
        run(self.db["family_members"].insert_one({
            "member_id": "m_kid", "family_id": "fam_full", "name": "Outsider",
            "role": "Child", "age": 9, "created_at": server.utcnow()}))
        invite = self._invite(is_teen=True, relationship=None)
        with self.assertRaises(HTTPException) as ctx:
            run(server._accept_invite_for_user(
                self.db, self._outsider(), invite, "fam_full"))
        self.assertEqual(ctx.exception.status_code, 400)
        after = self._outsider()
        self.assertEqual(after["family_id"], "fam_out")
        self.assertFalse(after.get("is_teen"))
        self.assertFalse(after.get("is_helper"))

    def test_a_flag_the_account_already_had_is_not_removed_by_the_undo(self):
        run(self.db["users"].update_one(
            {"user_id": "u_out"}, {"$set": {"is_helper": True}}))
        invite = self._invite()
        with self.assertRaises(HTTPException):
            run(server._accept_invite_for_user(
                self.db, self._outsider(), invite, "fam_full"))
        self.assertTrue(self._outsider().get("is_helper"))

    def test_a_refused_signup_join_removes_the_half_made_account(self):
        run(self.db["users"].insert_one({
            "user_id": "u_new", "family_id": "fam_full", "email": "new@x.com",
            "name": "New"}))
        new = run(self.db["users"].find_one({"user_id": "u_new"}, {"_id": 0}))
        with self.assertRaises(HTTPException):
            run(server.join_household(self.db, new, "fam_full", "Parent",
                                      new_account=True))
        self.assertIsNone(run(self.db["users"].find_one({"user_id": "u_new"})))

    def test_a_refused_teen_join_keeps_the_child_profile_and_its_history(self):
        # A teen invite for a child whose name matches a recorded profile, with
        # the household already full of parents' worth of cap: the refusal used
        # to arrive after the child's profile had been deleted.
        run(self.db["family_members"].insert_one({
            "member_id": "m_kid", "family_id": "fam_full", "name": "Outsider",
            "role": "Child", "age": 14, "created_at": server.utcnow()}))
        run(self.db["families"].update_one(
            {"family_id": "fam_full"}, {"$set": {"plan": "free"}}))
        invite = self._invite(is_teen=True, relationship=None)
        real = server.count_young_people

        async def full(database, family_id):
            return 999
        server.count_young_people = full
        try:
            with self.assertRaises(HTTPException) as ctx:
                run(server._accept_invite_for_user(
                    self.db, self._outsider(), invite, "fam_full"))
        finally:
            server.count_young_people = real
        self.assertEqual(ctx.exception.status_code, 402)
        ids = [m["member_id"] for m in self.db["family_members"].rows
               if m["family_id"] == "fam_full"]
        self.assertIn("m_kid", ids)
        self.assertEqual(self._outsider()["family_id"], "fam_out")

    def _teen_join_at_the_cap(self, with_matching_child):
        if with_matching_child:
            run(self.db["family_members"].insert_one({
                "member_id": "m_kid", "family_id": "fam_full", "name": "Outsider",
                "role": "Child", "age": 14, "created_at": server.utcnow()}))
        invite = self._invite(is_teen=True, relationship=None)
        real_count, real_sub = server.count_young_people, server.build_subscription

        async def two(database, family_id):
            return 2

        async def limit_two(family_id):
            return {"limits": {"max_children": 2}}
        server.count_young_people, server.build_subscription = two, limit_two
        try:
            return run(server._accept_invite_for_user(
                self.db, self._outsider(), invite, "fam_full"))
        finally:
            server.count_young_people, server.build_subscription = real_count, real_sub

    def test_replacing_a_child_with_a_teen_is_allowed_at_the_young_people_cap(self):
        # Two young people counted, limit two: swapping one child for the teen
        # adds nobody, so it must be accepted.
        user, joined = self._teen_join_at_the_cap(with_matching_child=True)
        self.assertTrue(joined)
        ids = [m["member_id"] for m in self.db["family_members"].rows
               if m["family_id"] == "fam_full"]
        self.assertNotIn("m_kid", ids)

    def test_a_teen_who_replaces_nobody_is_still_refused_at_the_cap(self):
        with self.assertRaises(HTTPException) as ctx:
            self._teen_join_at_the_cap(with_matching_child=False)
        self.assertEqual(ctx.exception.status_code, 402)

    def test_a_successful_teen_join_still_retires_the_matching_child(self):
        run(self.db["family_members"].insert_one({
            "member_id": "m_kid", "family_id": "fam_full", "name": "Outsider",
            "role": "Child", "age": 14, "created_at": server.utcnow()}))
        invite = self._invite(is_teen=True, relationship=None)
        run(server._accept_invite_for_user(
            self.db, self._outsider(), invite, "fam_full"))
        ids = [m["member_id"] for m in self.db["family_members"].rows
               if m["family_id"] == "fam_full"]
        self.assertNotIn("m_kid", ids)
        self.assertEqual(len(self._rows_for("u_out", "fam_full")), 1)

    def test_an_account_with_no_household_is_not_left_in_the_refused_one(self):
        run(self.db["users"].update_one(
            {"user_id": "u_out"}, {"$unset": {"family_id": ""}}))
        invite = self._invite()
        with self.assertRaises(HTTPException):
            run(server.join_household(self.db, self._outsider() | {"family_id": "fam_full"},
                                      "fam_full", "Parent", previous_family_id=None))
        run(self.db["users"].update_one(
            {"user_id": "u_out"}, {"$set": {"family_id": "fam_full"}}))
        with self.assertRaises(HTTPException):
            run(server.join_household(self.db, self._outsider(), "fam_full", "Parent",
                                      previous_family_id=None))
        self.assertNotIn("family_id", self._outsider())

    def test_a_good_join_is_untouched(self):
        invite = self._invite(relationship="Grandma")
        user, joined = run(server._accept_invite_for_user(
            self.db, self._outsider(), invite, "fam_full"))
        self.assertTrue(joined)
        self.assertEqual(self._outsider()["family_id"], "fam_full")
        self.assertEqual(len(self._rows_for("u_out", "fam_full")), 1)


if __name__ == "__main__":
    unittest.main()
