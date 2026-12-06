"""Household safety, from the full review of 2026-12-06.

Each test below was a reproduction during that review, run against the code
of the day and showing the fault; here it is the rule that keeps it fixed.

  * A co-parent removed from a household signed in again with the same
    invitation link and was back in as a parent.
  * Joining another household took every child along, even out of a
    household where the other parent still lived (Roland's rule: the
    children move only with the last adult).
  * The joiner's own row stayed in the household they left; removing that
    stale row later moved their account out of the household they had joined.
  * A single parent could not remove a helper or a teen ("last parent"), and
    a removed helper or teen kept the restriction in a household of their own.
  * An account with no member row was treated as the owner by the removal
    route.
  * Somebody who squatted an address could put it in their own household; the
    real owner's first Google sign-in landed among strangers.
  * "Add now" acted on an invitation merely displayed in the invitee's app,
    and could make an existing account a teen or a helper.
  * A helper could read the household's invitation links.
  * A co-parent who joined was walked through the new-household setup, which
    seeds sample jobs and shopping into the shared household.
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
    HAVE = True
except ImportError:
    HAVE = False

if HAVE:
    import server
    from fake_mongo import FakeDatabase
    from fastapi import HTTPException


def run(coro):
    return asyncio.run(coro)


@unittest.skipUnless(HAVE, "backend deps not installed")
class HouseholdSafety(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._saved = (server.get_db, server.send_email_confirmation_email,
                       server.send_push_to_user)
        server.get_db = lambda: self.db

        async def no_mail(*a, **k):
            return {"sent": True}

        async def no_push(*a, **k):
            return None
        server.send_email_confirmation_email = no_mail
        server.send_push_to_user = no_push
        server._auth_fail.clear()

    def tearDown(self):
        (server.get_db, server.send_email_confirmation_email,
         server.send_push_to_user) = self._saved
        server._auth_fail.clear()

    # ---- helpers ---------------------------------------------------------

    def U(self, email):
        return run(self.db["users"].find_one({"email": email}, {"_id": 0}))

    def register(self, name, email, token=None, confirm=True):
        run(server.register_email(server.EmailRegisterIn(
            name=name, email=email, password="password1", invite_token=token)))
        if confirm:
            run(self.db["users"].update_one({"email": email}, {"$set": {"email_verified": True}}))
        return self.U(email)

    def invite(self, owner, email, **kw):
        run(self.db["family_invites"].insert_one(server._new_invite_doc(owner, email=email, **kw)))
        row = run(self.db["family_invites"].find_one(
            {"email": email, "family_id": owner["family_id"]}, {"_id": 0}))
        return row["token"]

    def join(self, owner, email, name, **kw):
        return self.register(name, email, token=self.invite(owner, email, **kw))

    def row(self, user):
        return run(self.db["family_members"].find_one({"user_id": user["user_id"]}, {"_id": 0}))

    def members(self, family_id):
        return [m for m in self.db["family_members"].rows if m.get("family_id") == family_id]

    def refused(self, coro):
        try:
            run(coro)
        except HTTPException as e:
            return e.status_code
        return None

    # ---- a removed co-parent stays out -------------------------------------

    def test_a_removed_coparent_cannot_come_back_with_the_old_link(self):
        alice = self.register("Alice", "alice@x.com")
        fam = alice["family_id"]
        token = self.invite(alice, "bob@x.com")
        bob = self.register("Bob", "bob@x.com", token=token)
        self.assertEqual(bob["family_id"], fam)
        run(server.delete_family_member(self.row(bob)["member_id"], user=alice))
        self.assertNotEqual(self.U("bob@x.com")["family_id"], fam)
        status = self.refused(server.login_email(server.EmailLoginIn(
            email="bob@x.com", password="password1", invite_token=token)))
        self.assertEqual(status, 410)
        self.assertNotEqual(self.U("bob@x.com")["family_id"], fam)
        self.assertEqual(self.U("bob@x.com")["family_id"], self.U("bob@x.com")["family_id"])
        self.assertFalse([m for m in self.members(fam) if m.get("user_id") == bob["user_id"]])

    def test_check_invite_usable_rules(self):
        now = server.utcnow()
        base = {"invite_id": "i1", "expires_at": now + timedelta(days=3)}
        run(self.db["family_invites"].insert_one(dict(base)))
        for status in ("removed", "revoked", "expired"):
            with self.assertRaises(HTTPException) as ctx:
                run(server._check_invite_usable(self.db, {**base, "status": status}, "a@x.com"))
            self.assertEqual(ctx.exception.status_code, 410)
        run(server._check_invite_usable(self.db, {**base, "status": "pending"}, "a@x.com"))
        accepted = {**base, "status": "accepted", "accepted_by_email": "a@x.com"}
        run(server._check_invite_usable(self.db, accepted, "a@x.com"))
        with self.assertRaises(HTTPException) as ctx:
            run(server._check_invite_usable(self.db, accepted, "b@x.com"))
        self.assertEqual(ctx.exception.status_code, 409)

    # ---- children move only with the last adult ----------------------------

    def _mum_dad_and_kids(self):
        mum = self.register("Mum", "mum@x.com")
        run(self.db["families"].update_one({"family_id": mum["family_id"]},
                                           {"$set": {"plan": "household"}}))
        dad = self.join(mum, "dad@x.com", "Dad")
        for name in ("Emma", "Noah"):
            run(server.create_family_member(server.ChildIn(name=name), user=mum))
        return mum, dad

    def test_a_parent_joining_elsewhere_leaves_the_children_with_the_other_parent(self):
        mum, dad = self._mum_dad_and_kids()
        home = mum["family_id"]
        gran = self.register("Gran", "gran@x.com")
        token = self.invite(gran, "dad@x.com", relationship="Son")
        run(server._accept_invite_request(token, self.U("dad@x.com"), via="test"))
        kids_home = sorted(m["name"] for m in self.members(home) if m.get("role") == "Child")
        self.assertEqual(kids_home, ["Emma", "Noah"])
        self.assertFalse([m for m in self.members(gran["family_id"]) if m.get("role") == "Child"])
        # Dad's row in the household he left is gone, so it cannot be "removed"
        # later and pull his account out of Gran's household.
        self.assertFalse([m for m in self.members(home) if m.get("user_id") == dad["user_id"]])
        self.assertEqual(self.U("dad@x.com")["family_id"], gran["family_id"])

    def test_the_last_parent_brings_the_children_along(self):
        solo = self.register("Ama", "ama@x.com")
        run(self.db["families"].update_one({"family_id": solo["family_id"]},
                                           {"$set": {"plan": "household"}}))
        run(server.create_family_member(server.ChildIn(name="Jonael"), user=solo))
        other = self.register("Kofi", "kofi@x.com")
        token = self.invite(other, "ama@x.com")
        run(server._accept_invite_request(token, self.U("ama@x.com"), via="test"))
        kids = [m["name"] for m in self.members(other["family_id"]) if m.get("role") == "Child"]
        self.assertEqual(kids, ["Jonael"])

    def test_a_helper_leaving_takes_no_children(self):
        mum, _ = self._mum_dad_and_kids()
        nanny = self.join(mum, "nanny@x.com", "Nanny", is_helper=True)
        elsewhere = self.register("Other", "other@x.com")
        token = self.invite(elsewhere, "nanny@x.com")
        run(server._accept_invite_request(token, self.U("nanny@x.com"), via="test"))
        kids = [m["name"] for m in self.members(mum["family_id"]) if m.get("role") == "Child"]
        self.assertEqual(sorted(kids), ["Emma", "Noah"])
        self.assertIsNotNone(nanny)

    # ---- removing people ---------------------------------------------------

    def test_a_single_parent_removes_a_helper_or_teen_and_the_flags_go(self):
        alice = self.register("Alice", "alice@x.com")
        fam = alice["family_id"]
        run(self.db["families"].update_one({"family_id": fam}, {"$set": {"plan": "household"}}))
        helper = self.join(alice, "helper@x.com", "Helper", is_helper=True)
        teen = self.join(alice, "teen@x.com", "Teen", is_teen=True, age=15)
        nanny = self.join(alice, "nanny@x.com", "Nanny", relationship="Nanny")
        self.assertTrue(helper.get("is_helper"))
        self.assertTrue(teen.get("is_teen"))
        for who in (helper, teen, nanny):
            run(server.delete_family_member(self.row(who)["member_id"], user=alice))
            after = self.U(who["email"])
            self.assertNotEqual(after["family_id"], fam)
            self.assertFalse(after.get("is_helper"))
            self.assertFalse(after.get("is_teen"))
        # Alice is still the parent of her household.
        self.assertEqual(self.U("alice@x.com")["family_id"], fam)

    def test_the_last_parent_still_cannot_be_removed(self):
        alice = self.register("Alice", "alice@x.com")
        bob = self.join(alice, "bob@x.com", "Bob")
        run(server.delete_family_member(self.row(bob)["member_id"], user=alice))
        # Alice alone: her own row is the last parent's.
        status = self.refused(server.delete_family_member(self.row(alice)["member_id"], user=alice))
        self.assertIn(status, (400, 403, 409))

    def test_an_account_without_a_row_is_not_the_owner(self):
        alice = self.register("Alice", "alice@x.com")
        bob = self.join(alice, "bob@x.com", "Bob")
        # Bob's row disappears (an interrupted join of old): he is not the owner.
        run(self.db["family_members"].delete_many({"user_id": bob["user_id"]}))
        bob = self.U("bob@x.com")
        status = self.refused(server.delete_family_member(self.row(alice)["member_id"], user=bob))
        self.assertEqual(status, 403)
        self.assertEqual(self.U("alice@x.com")["family_id"], alice["family_id"])

    def test_removing_a_stale_row_does_not_move_an_account_that_left(self):
        mum, dad = self._mum_dad_and_kids()
        home = mum["family_id"]
        stale = {"member_id": "m_stale", "family_id": home, "user_id": dad["user_id"],
                 "name": "Dad", "role": "Parent", "email": "dad@x.com",
                 "created_at": server.utcnow()}
        gran = self.register("Gran", "gran@x.com")
        token = self.invite(gran, "dad@x.com", relationship="Son")
        run(server._accept_invite_request(token, self.U("dad@x.com"), via="test"))
        run(self.db["family_members"].insert_one(stale))
        dad_session = self._session(self.U("dad@x.com"))
        run(server.delete_family_member("m_stale", user=mum))
        self.assertEqual(self.U("dad@x.com")["family_id"], gran["family_id"])
        # And he stays signed in where he lives now.
        self.assertTrue([s for s in self.db["user_sessions"].rows
                         if s["token_hash"] == server.sha256(dad_session.split(" ", 1)[1])])

    # ---- a squatted address claimed by its owner ---------------------------

    def test_the_real_owner_leaves_the_squatters_household(self):
        squatter = self.register("Mallory", "mallory@x.com")
        token = self.invite(squatter, "victim@x.com")
        # Registered with the victim's address, never confirmed.
        claimed_row = self.register("Victim?", "victim@x.com", token=token, confirm=False)
        self.assertEqual(claimed_row["family_id"], squatter["family_id"])
        out = run(server.claim_account_for_provider(self.db, claimed_row, {"google_sub": "g-victim"}))
        after = self.U("victim@x.com")
        self.assertNotEqual(after["family_id"], squatter["family_id"])
        self.assertEqual(out["family_id"], after["family_id"])
        self.assertFalse([m for m in self.members(squatter["family_id"])
                          if m.get("user_id") == after["user_id"]])
        self.assertFalse(after.get("onboarding_completed"))   # their own household gets set up
        mine = self.members(after["family_id"])
        self.assertEqual([(m["user_id"], m["role"]) for m in mine], [(after["user_id"], "Parent")])
        self.assertFalse(after.get("password_hash"))

    def test_a_claimed_account_alone_keeps_its_household(self):
        alone = self.register("Sam", "sam@x.com", confirm=False)
        out = run(server.claim_account_for_provider(self.db, alone, {"google_sub": "g-sam"}))
        self.assertEqual(out["family_id"], alone["family_id"])
        self.assertEqual(self.U("sam@x.com")["family_id"], alone["family_id"])

    def test_a_real_parent_signing_in_with_google_stays_home(self):
        # An older password account has no confirmation flag at all: that is a
        # real parent, not a squatter, and their family must not be split.
        alice = self.register("Alice", "alice@x.com")
        bob = self.join(alice, "bob@x.com", "Bob")
        run(self.db["users"].update_one({"user_id": alice["user_id"]},
                                        {"$unset": {"email_verified": ""}}))
        out = run(server.claim_account_for_provider(self.db, self.U("alice@x.com"), {"google_sub": "g-a"}))
        self.assertEqual(out["family_id"], alice["family_id"])
        self.assertEqual(self.U("alice@x.com")["family_id"], alice["family_id"])
        self.assertTrue([m for m in self.members(alice["family_id"]) if m.get("user_id") == alice["user_id"]])
        self.assertEqual(self.U("bob@x.com")["family_id"], alice["family_id"])
        self.assertIsNotNone(bob)

    def test_a_founder_who_never_confirmed_keeps_their_household(self):
        alice = self.register("Alice", "alice@x.com", confirm=False)
        self.join(alice, "bob@x.com", "Bob")
        out = run(server.claim_account_for_provider(self.db, self.U("alice@x.com"), {"google_sub": "g-a"}))
        self.assertEqual(out["family_id"], alice["family_id"])

    def test_someone_who_left_cannot_come_back_with_the_old_link(self):
        mum = self.register("Mum", "mum@x.com")
        token = self.invite(mum, "dad@x.com")
        self.register("Dad", "dad@x.com", token=token)
        gran = self.register("Gran", "gran@x.com")
        run(server._accept_invite_request(self.invite(gran, "dad@x.com", relationship="Son"),
                                          self.U("dad@x.com"), via="test"))
        status = self.refused(server.login_email(server.EmailLoginIn(
            email="dad@x.com", password="password1", invite_token=token)))
        self.assertEqual(status, 410)
        self.assertEqual(self.U("dad@x.com")["family_id"], gran["family_id"])

    def test_two_sign_ins_without_an_address_are_not_the_same_person(self):
        now = server.utcnow()
        accepted = {"invite_id": "i1", "status": "accepted", "accepted_by_email": "",
                    "expires_at": now + timedelta(days=3)}
        with self.assertRaises(HTTPException) as ctx:
            run(server._check_invite_usable(self.db, accepted, ""))
        self.assertEqual(ctx.exception.status_code, 409)

    def test_an_older_account_without_a_row_is_still_not_the_owner(self):
        alice = self.register("Alice", "alice@x.com")
        bob = self.join(alice, "bob@x.com", "Bob")
        run(self.db["users"].update_one({"user_id": bob["user_id"]}, {"$set": {
            "created_at": server.utcnow() - timedelta(days=400)}}))
        run(self.db["family_members"].delete_many({"user_id": bob["user_id"]}))
        status = self.refused(server.delete_family_member(self.row(alice)["member_id"], user=self.U("bob@x.com")))
        self.assertEqual(status, 403)
        self.assertEqual(self.U("alice@x.com")["family_id"], alice["family_id"])

    # ---- "Add now" ---------------------------------------------------------

    def _add_now_setup(self, **kw):
        alice = self.register("Alice", "alice@x.com")
        run(self.db["families"].update_one({"family_id": alice["family_id"]},
                                           {"$set": {"plan": "household"}}))
        bob = self.register("Bob", "bob@x.com")
        token = self.invite(alice, "bob@x.com", **kw)
        invite = run(self.db["family_invites"].find_one({"token": token}, {"_id": 0}))
        return alice, bob, token, invite

    def _session(self, user):
        tok = "sess-" + user["user_id"]
        run(self.db["user_sessions"].insert_one({
            "user_id": user["user_id"], "token_hash": server.sha256(tok),
            "expires_at": server.utcnow() + timedelta(days=1)}))
        return "Bearer " + tok

    def test_showing_the_card_is_not_a_yes(self):
        alice, bob, token, invite = self._add_now_setup()
        run(server.family_invite_lookup(token, authorization=self._session(bob)))
        stored = run(self.db["family_invites"].find_one({"token": token}, {"_id": 0}))
        self.assertIsNone(stored.get("seen_by_user_id"))
        status = self.refused(server.complete_family_invite(invite["invite_id"], user=alice))
        self.assertEqual(status, 409)
        self.assertNotEqual(self.U("bob@x.com")["family_id"], alice["family_id"])

    def test_the_tap_on_join_is_the_yes(self):
        alice, bob, token, invite = self._add_now_setup()
        run(server.invites_for_me(redeem=None, x_redeem=None, x_seen=token, user=bob))
        out = run(server.complete_family_invite(invite["invite_id"], user=alice))
        self.assertTrue(out["ok"])
        self.assertEqual(self.U("bob@x.com")["family_id"], alice["family_id"])

    def test_add_now_never_makes_an_existing_account_a_teen_or_helper(self):
        for kw in (dict(is_helper=True), dict(is_teen=True, age=15)):
            self.db = FakeDatabase()   # a clean slate per case; get_db reads self.db
            alice, bob, token, invite = self._add_now_setup(**kw)
            run(server.invites_for_me(redeem=None, x_redeem=None, x_seen=token, user=bob))
            status = self.refused(server.complete_family_invite(invite["invite_id"], user=alice))
            self.assertEqual(status, 409, kw)
            after = self.U("bob@x.com")
            self.assertFalse(after.get("is_helper") or after.get("is_teen"))
            self.assertNotEqual(after["family_id"], alice["family_id"])

    def test_a_helper_reaches_neither_the_links_nor_add_now(self):
        import inspect
        for fn in (server.family_invites, server.complete_family_invite):
            dep = inspect.signature(fn).parameters["user"].default
            self.assertIs(dep.dependency, server.require_full_member, fn.__name__)
        with self.assertRaises(HTTPException) as ctx:
            run(server.require_full_member({"user_id": "h", "is_helper": True}))
        self.assertEqual(ctx.exception.status_code, 403)

    # ---- a joining co-parent skips the setup -------------------------------

    def test_a_joiner_skips_the_new_household_setup(self):
        alice = self.register("Alice", "alice@x.com")
        self.assertFalse(alice.get("onboarding_completed"))
        bob = self.join(alice, "bob@x.com", "Bob")
        self.assertTrue(bob.get("onboarding_completed"))
        # An existing account accepting while signed in, too.
        carl = self.register("Carl", "carl@x.com")
        token = self.invite(alice, "carl@x.com", relationship="Grandpa")
        run(server._accept_invite_request(token, carl, via="test"))
        self.assertTrue(self.U("carl@x.com").get("onboarding_completed"))
        # Whoever made a household still gets it.
        self.assertFalse(self.U("alice@x.com").get("onboarding_completed"))


if __name__ == "__main__":
    unittest.main()
