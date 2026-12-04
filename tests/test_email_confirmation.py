"""An email address has to be proven before it counts as the account's own.

A security scan (2026-12) found two ways in that came from the same gap, that
sign-up never checked the address it was given:

  * F3 — anyone could register with someone else's address and then be SHOWN
    (and accept) the invitations addressed to it;
  * F1 — anyone could register with a stranger's address and a password of
    their own, wait for the real owner to arrive through Google or Apple, and
    keep a password and sessions on the owner's account.

Pinned here: the sign-up code, what an unconfirmed account cannot see or do,
and that a provider sign-in clears out whatever a squatter left behind.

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
class EmailConfirmation(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._saved = (server.get_db, server.send_email_confirmation_email,
                       server.GOOGLE_CLIENT_IDS)
        server.get_db = lambda: self.db
        self.sent = []

        async def capture(to_email, name, code):
            self.sent.append({"to": to_email, "code": code})
            return {"sent": True}
        server.send_email_confirmation_email = capture
        server.GOOGLE_CLIENT_IDS = ["test-client"]
        server._auth_fail.clear()

    def tearDown(self):
        (server.get_db, server.send_email_confirmation_email,
         server.GOOGLE_CLIENT_IDS) = self._saved
        server._auth_fail.clear()

    # ---- helpers ---------------------------------------------------------

    def register(self, email="victim@x.com", invite_token=None):
        return run(server.register_email(server.EmailRegisterIn(
            name="Sam", email=email, password="squatter-pass-1", invite_token=invite_token)))

    def user(self, user_id):
        return run(self.db["users"].find_one({"user_id": user_id}, {"_id": 0}))

    def user_by_email(self, email):
        return run(self.db["users"].find_one({"email": email}, {"_id": 0}))

    def session_count(self, user_id):
        return len([s for s in self.db["user_sessions"].rows if s["user_id"] == user_id])

    def _seed_household_with_invite(self, invitee_email="victim@x.com"):
        now = server.utcnow()
        run(self.db["families"].insert_one({
            "family_id": "fam_main", "plan": "village", "billing_cycle": "monthly",
            "grandfathered": False, "updated_at": now}))
        run(self.db["users"].insert_one({
            "user_id": "u_owner", "family_id": "fam_main", "email": "owner@x.com",
            "email_verified": True, "name": "Owner"}))
        run(self.db["family_members"].insert_one({
            "member_id": "m_owner", "family_id": "fam_main", "user_id": "u_owner",
            "email": "owner@x.com", "name": "Owner", "role": "Parent", "created_at": now}))
        invite = {"invite_id": "inv1", "token": "tok1", "family_id": "fam_main",
                  "status": "pending", "email": invitee_email, "relationship": "Grandma",
                  "created_by_user_id": "u_owner",
                  "expires_at": now + timedelta(days=5)}
        run(self.db["family_invites"].insert_one(invite))
        return invite

    # ---- who counts as confirmed -------------------------------------------

    def test_who_counts_as_confirmed(self):
        c = server.email_confirmed
        self.assertTrue(c({"email_verified": True}))
        self.assertFalse(c({"email_verified": False}))
        self.assertFalse(c({"password_hash": "x"}))                    # legacy password row
        self.assertTrue(c({"google_sub": "g"}))                        # legacy Google row
        self.assertTrue(c({"apple_sub": "a"}))                         # legacy Apple row
        # A Google row made from an address Google did NOT vouch for stays unconfirmed.
        self.assertFalse(c({"google_sub": "g", "email_verified": False}))

    # ---- sign-up ----------------------------------------------------------

    def test_signing_up_sends_a_code_and_starts_unconfirmed(self):
        out = self.register()
        self.assertFalse(out["user"]["email_confirmed"])
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["to"], "victim@x.com")
        stored = self.user(out["user"]["user_id"])
        self.assertNotIn(self.sent[0]["code"], str(stored))   # only a hash is kept

    def test_an_invitation_link_to_that_address_does_not_confirm_it(self):
        # Whoever creates an invitation is handed its link, so arriving with a
        # link addressed to this email proves nothing: an attacker could
        # invite a victim's address and register with the link themselves.
        self._seed_household_with_invite("victim@x.com")
        out = self.register("victim@x.com", invite_token="tok1")
        self.assertFalse(out["user"]["email_confirmed"])
        self.assertEqual(len(self.sent), 1)

    def test_the_link_holder_still_joins_the_household_but_stays_unconfirmed(self):
        self._seed_household_with_invite("victim@x.com")
        out = self.register("victim@x.com", invite_token="tok1")
        self.assertEqual(self.user(out["user"]["user_id"])["family_id"], "fam_main")
        self.assertFalse(server.email_confirmed(self.user(out["user"]["user_id"])))

    def test_an_attacker_who_invited_the_victims_address_cannot_use_it_to_get_confirmed(self):
        self._seed_household_with_invite("victim@x.com")
        squat = self.register("victim@x.com", invite_token="tok1")
        run(self.db["users"].update_one({"user_id": squat["user"]["user_id"]},
                                        {"$set": {"family_id": "fam_elsewhere"}}))
        self._google("victim@x.com")
        row = self.user(squat["user"]["user_id"])
        self.assertNotIn("password_hash", row)

    # ---- the code -----------------------------------------------------------

    def _signed_up(self):
        out = self.register()
        return self.user(out["user"]["user_id"])

    def confirm(self, user, code):
        return run(server.confirm_email_code(
            server.ConfirmEmailIn(code=code), user=user, database=self.db))

    def test_the_right_code_confirms_the_address(self):
        user = self._signed_up()
        out = self.confirm(user, self.sent[-1]["code"])
        self.assertTrue(out["user"]["email_confirmed"])
        row = self.user(user["user_id"])
        self.assertTrue(row["email_verified"])
        self.assertNotIn("email_code_hash", row)

    def test_a_wrong_code_does_not(self):
        user = self._signed_up()
        wrong = "000000" if self.sent[-1]["code"] != "000000" else "111111"
        with self.assertRaises(HTTPException) as ctx:
            self.confirm(user, wrong)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertFalse(server.email_confirmed(self.user(user["user_id"])))

    def test_an_expired_code_does_not(self):
        user = self._signed_up()
        run(self.db["users"].update_one(
            {"user_id": user["user_id"]},
            {"$set": {"email_code_expires_at": server.utcnow() - timedelta(minutes=1)}}))
        with self.assertRaises(HTTPException):
            self.confirm(user, self.sent[-1]["code"])

    def test_a_code_cannot_be_guessed_by_trying_many(self):
        user = self._signed_up()
        real = self.sent[-1]["code"]
        wrong = "000000" if real != "000000" else "111111"
        for _ in range(server.EMAIL_CONFIRM_MAX_ATTEMPTS):
            with self.assertRaises(HTTPException):
                self.confirm(user, wrong)
        # Even the right code is refused once the tries are used up.
        with self.assertRaises(HTTPException):
            self.confirm(user, real)

    def test_asking_again_sends_a_fresh_code(self):
        user = self._signed_up()
        run(server.send_email_confirmation_code(user=user, database=self.db))
        self.assertEqual(len(self.sent), 2)
        self.confirm(self.user(user["user_id"]), self.sent[-1]["code"])
        self.assertTrue(server.email_confirmed(self.user(user["user_id"])))

    def test_a_confirmed_account_is_not_mailed_again(self):
        user = self._signed_up()
        self.confirm(user, self.sent[-1]["code"])
        out = run(server.send_email_confirmation_code(
            user=self.user(user["user_id"]), database=self.db))
        self.assertTrue(out.get("already_confirmed"))
        self.assertEqual(len(self.sent), 1)

    def test_resending_is_rate_limited(self):
        user = self._signed_up()
        with self.assertRaises(HTTPException) as ctx:
            for _ in range(server.AUTH_FAIL_MAX + 2):
                run(server.send_email_confirmation_code(user=user, database=self.db))
        self.assertEqual(ctx.exception.status_code, 429)

    # ---- F3: invitations held back until the address is proven ---------------

    def test_an_unconfirmed_account_is_not_shown_invitations_to_its_address(self):
        self._seed_household_with_invite("victim@x.com")
        squatter = self._signed_up()
        self.assertEqual(run(server.invites_for_me(user=squatter)), [])

    def test_once_confirmed_the_invitation_appears(self):
        self._seed_household_with_invite("victim@x.com")
        user = self._signed_up()
        self.confirm(user, self.sent[-1]["code"])
        rows = run(server.invites_for_me(user=self.user(user["user_id"])))
        self.assertEqual([r["token"] for r in rows], ["tok1"])

    def test_the_inviter_cannot_pull_an_unconfirmed_account_in(self):
        self._seed_household_with_invite("victim@x.com")
        squatter = self._signed_up()
        run(self.db["family_invites"].update_one(
            {"invite_id": "inv1"}, {"$set": {"seen_by_user_id": squatter["user_id"]}}))
        owner = self.user("u_owner")
        with self.assertRaises(HTTPException) as ctx:
            run(server.complete_family_invite("inv1", user=owner))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self.user(squatter["user_id"])["family_id"] != "fam_main", True)

    def test_an_unconfirmed_session_never_stamps_an_invitation_as_seen(self):
        invite = self._seed_household_with_invite("victim@x.com")
        out = self.register()
        run(server._note_invite_seen_by_session(
            self.db, invite, f"Bearer {out['session_token']}"))
        stored = run(self.db["family_invites"].find_one({"invite_id": "inv1"}))
        self.assertIsNone(stored.get("seen_by_user_id"))

    # ---- F1: a squatter's password does not survive the owner's arrival -------

    def _google(self, email, sub="g-owner", verified=True):
        claims = {"sub": sub, "email": email, "email_verified": verified, "name": "Real Owner"}
        real = server.google_id_token.verify_oauth2_token
        server.google_id_token.verify_oauth2_token = lambda *a, **k: claims
        try:
            return run(server.exchange_session(server.SessionIn(session_id="x")))
        finally:
            server.google_id_token.verify_oauth2_token = real

    def test_google_sign_in_by_the_real_owner_removes_the_squatters_password_and_sessions(self):
        squat = self.register("victim@x.com")
        uid = squat["user"]["user_id"]
        self.assertEqual(self.session_count(uid), 1)
        self._google("victim@x.com")
        row = self.user(uid)
        self.assertNotIn("password_hash", row)
        self.assertEqual(row["google_sub"], "g-owner")
        self.assertTrue(row["email_verified"])
        # The squatter's session is gone; only the owner's new one remains.
        self.assertNotIn(squat["session_token"],
                         [s.get("token_hash") for s in self.db["user_sessions"].rows])
        # And the squatter's password no longer opens the door.
        with self.assertRaises(HTTPException):
            run(server.login_email(server.EmailLoginIn(
                email="victim@x.com", password="squatter-pass-1")))

    def test_a_confirmed_password_account_keeps_its_password_when_google_links(self):
        out = self.register("victim@x.com")
        user = self.user(out["user"]["user_id"])
        self.confirm(user, self.sent[-1]["code"])
        self._google("victim@x.com")
        row = self.user(user["user_id"])
        self.assertIn("password_hash", row)
        self.assertEqual(row["google_sub"], "g-owner")

    def test_an_address_google_did_not_vouch_for_links_nothing(self):
        out = self.register("victim@x.com")
        self._google("victim@x.com", verified=False)
        row = self.user(out["user"]["user_id"])
        self.assertNotIn("google_sub", row)
        self.assertIn("password_hash", row)

    def _apple(self, email, sub="a-owner"):
        claims = {"sub": sub, "email": email, "email_verified": "true"}
        real = server.apple_auth.verify_apple_identity_token
        server.apple_auth.verify_apple_identity_token = lambda *a, **k: claims
        try:
            return run(server.exchange_apple_session(server.AppleSessionIn(identity_token="x")))
        finally:
            server.apple_auth.verify_apple_identity_token = real

    def test_apple_sign_in_by_the_real_owner_removes_the_squatters_password_too(self):
        squat = self.register("victim@x.com")
        uid = squat["user"]["user_id"]
        self._apple("victim@x.com")
        row = self.user(uid)
        self.assertNotIn("password_hash", row)
        self.assertEqual(row["apple_sub"], "a-owner")
        self.assertTrue(row["email_verified"])
        self.assertNotIn(squat["session_token"],
                         [s.get("token_hash") for s in self.db["user_sessions"].rows])

    def test_a_provider_sign_in_confirms_an_existing_provider_account_of_the_same_address(self):
        run(self.db["users"].insert_one({
            "user_id": "u_g", "family_id": "f_g", "email": "victim@x.com",
            "google_sub": "g-owner", "email_verified": False, "name": "Real Owner"}))
        self._google("victim@x.com")
        self.assertTrue(self.user("u_g")["email_verified"])

    def test_the_squatters_push_routes_are_removed_when_the_owner_claims_the_account(self):
        squat = self.register("victim@x.com")
        uid = squat["user"]["user_id"]
        run(self.db["notification_tokens"].insert_one(
            {"token": "ExponentPushToken[squatter]", "user_id": uid, "active": True}))
        run(self.db["web_push_subscriptions"].insert_one(
            {"endpoint": "https://push.example/squatter", "user_id": uid}))
        self._google("victim@x.com")
        self.assertEqual(self.db["notification_tokens"].rows, [])
        self.assertEqual(self.db["web_push_subscriptions"].rows, [])

    def test_a_confirmed_accounts_push_routes_survive_a_provider_link(self):
        out = self.register("victim@x.com")
        user = self.user(out["user"]["user_id"])
        self.confirm(user, self.sent[-1]["code"])
        run(self.db["notification_tokens"].insert_one(
            {"token": "ExponentPushToken[mine]", "user_id": user["user_id"], "active": True}))
        self._google("victim@x.com")
        self.assertEqual(len(self.db["notification_tokens"].rows), 1)

    def test_the_invitation_token_is_not_pushed_to_an_unconfirmed_holder_of_the_address(self):
        self._seed_household_with_invite("someone@x.com")
        self.register("victim@x.com")
        pushes = []

        async def capture(database, user_id, title, body, data=None):
            pushes.append(data)
        real_push, real_mail = server.send_push_to_user, server.send_invite_email
        server.send_push_to_user = capture

        async def no_mail(*a, **k):
            return {"sent": False}
        server.send_invite_email = no_mail
        try:
            run(server.family_invite(
                server.InviteIn(email="victim@x.com", relationship="Grandma"),
                user=self.user("u_owner")))
        finally:
            server.send_push_to_user, server.send_invite_email = real_push, real_mail
        self.assertEqual(pushes, [])

    def test_a_login_already_past_the_password_check_does_not_survive_the_claim(self):
        squat = self.register("victim@x.com")
        uid = squat["user"]["user_id"]
        real = server._accept_invite_for_user

        async def claim_midway(database, user, invite, target):
            # The owner's Google sign-in lands after the squatter's password
            # was checked and before the squatter is given a session.
            row = await database["users"].find_one({"user_id": uid}, {"_id": 0})
            await server.claim_account_for_provider(database, row, {"google_sub": "g-owner"})
            return await real(database, user, invite, target)
        server._accept_invite_for_user = claim_midway
        try:
            with self.assertRaises(HTTPException) as ctx:
                run(server.login_email(server.EmailLoginIn(
                    email="victim@x.com", password="squatter-pass-1")))
        finally:
            server._accept_invite_for_user = real
        self.assertEqual(ctx.exception.status_code, 401)
        # Nothing the squatter could hold: the sign-up session went with the
        # claim and the login's session was taken back.
        self.assertEqual(self.session_count(uid), 0)
        self.assertNotIn("password_hash", self.user(uid))

    def test_a_password_change_already_under_way_cannot_put_the_password_back(self):
        squat = self.register("victim@x.com")
        uid = squat["user"]["user_id"]
        squatter_row = self.user(uid)
        real = server.run_in_threadpool

        async def claim_while_hashing(func, *args, **kwargs):
            # The squatter's change-password request has proven the old
            # password and is hashing the new one when the owner arrives.
            if func is server.hash_password:
                row = await self.db["users"].find_one({"user_id": uid}, {"_id": 0})
                await server.claim_account_for_provider(self.db, row, {"google_sub": "g-owner"})
            return await real(func, *args, **kwargs)
        server.run_in_threadpool = claim_while_hashing
        try:
            with self.assertRaises(HTTPException) as ctx:
                run(server.change_password(
                    server.ChangePasswordIn(current_password="squatter-pass-1",
                                            new_password="attacker-chosen-9"),
                    user=squatter_row, authorization="Bearer whatever"))
        finally:
            server.run_in_threadpool = real
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertNotIn("password_hash", self.user(uid))
        with self.assertRaises(HTTPException):
            run(server.login_email(server.EmailLoginIn(
                email="victim@x.com", password="attacker-chosen-9")))

    def test_an_ordinary_password_change_still_works(self):
        out = self.register("victim@x.com")
        uid = out["user"]["user_id"]
        run(server.change_password(
            server.ChangePasswordIn(current_password="squatter-pass-1",
                                    new_password="a-better-pass-2"),
            user=self.user(uid), authorization="Bearer whatever"))
        res = run(server.login_email(server.EmailLoginIn(
            email="victim@x.com", password="a-better-pass-2")))
        self.assertEqual(res["user"]["user_id"], uid)

    def test_a_normal_login_is_unaffected_by_the_recheck(self):
        out = self.register("victim@x.com")
        res = run(server.login_email(server.EmailLoginIn(
            email="victim@x.com", password="squatter-pass-1")))
        self.assertEqual(res["user"]["user_id"], out["user"]["user_id"])

    def test_resending_reports_a_failed_delivery_honestly(self):
        user = self._signed_up()

        async def fail(to_email, name, code):
            return {"sent": False}
        server.send_email_confirmation_email = fail
        out = run(server.send_email_confirmation_code(user=user, database=self.db))
        self.assertIs(out["sent"], False)

    # ---- a reset code is the same proof ---------------------------------------

    def test_resetting_the_password_with_the_mailed_code_confirms_the_address(self):
        out = self.register("victim@x.com")
        uid = out["user"]["user_id"]
        sent = []

        async def reset_capture(to_email, name, code):
            sent.append(code)
            return {"sent": True}
        real = server.send_password_reset_email
        server.send_password_reset_email = reset_capture
        try:
            run(server.request_password_reset(server.RequestPasswordResetIn(email="victim@x.com")))
        finally:
            server.send_password_reset_email = real
        run(server.reset_password(server.ResetPasswordIn(
            email="victim@x.com", code=sent[-1], new_password="a-new-password")))
        self.assertTrue(self.user(uid)["email_verified"])


@unittest.skipUnless(HAVE, "backend deps not installed")
class TheSmokeTestCanConfirmItsOwnAddress(unittest.TestCase):
    """The production smoke invitee lives at a domain that receives no mail.

    It can never enter a code, so the live check "a confirmed person finds
    their invitation with no link" needs one narrow door: an account under the
    reserved smoke pattern may mark its own address confirmed. Nobody else may.
    """

    SMOKE = "smoke-abc123@household-coo.smoke"

    # The same fake database and helpers, without running that class's tests
    # a second time.
    setUp = EmailConfirmation.setUp
    tearDown = EmailConfirmation.tearDown
    register = EmailConfirmation.register
    user = EmailConfirmation.user
    _seed_household_with_invite = EmailConfirmation._seed_household_with_invite

    def test_a_smoke_address_confirms_itself_and_then_finds_its_invitation(self):
        self._seed_household_with_invite(self.SMOKE)
        out = self.register(self.SMOKE)
        uid = out["user"]["user_id"]
        self.assertEqual(run(server.invites_for_me(user=self.user(uid))), [])
        res = run(server.smoke_confirm(user=self.user(uid)))
        self.assertTrue(res["ok"])
        self.assertTrue(res["user"]["email_confirmed"])
        row = self.user(uid)
        self.assertTrue(row["email_verified"])
        self.assertNotIn("email_code_hash", row)
        rows = run(server.invites_for_me(user=row))
        self.assertEqual([r["token"] for r in rows], ["tok1"])

    def test_confirming_twice_changes_nothing(self):
        out = self.register(self.SMOKE)
        uid = out["user"]["user_id"]
        run(server.smoke_confirm(user=self.user(uid)))
        res = run(server.smoke_confirm(user=self.user(uid)))
        self.assertTrue(res["ok"])
        self.assertTrue(self.user(uid)["email_verified"])

    def test_a_real_address_is_refused_and_stays_unconfirmed(self):
        for address in ("parent@gmail.com", "household-coo.smoke@gmail.com",
                        "smoke-abc@household-coo.smoke.evil.com",
                        "someone@household-coo.smoke"):
            with self.subTest(address=address):
                out = self.register(address)
                uid = out["user"]["user_id"]
                with self.assertRaises(HTTPException) as ctx:
                    run(server.smoke_confirm(user=self.user(uid)))
                self.assertEqual(ctx.exception.status_code, 403)
                self.assertFalse(server.email_confirmed(self.user(uid)))

    def test_the_door_needs_a_signed_in_account(self):
        route = [r for r in server.app.routes
                 if getattr(r, "path", "") == "/api/auth/smoke-confirm"]
        # The smoke script skips its discovery step on a 404, so the route
        # disappearing must fail here rather than pass quietly there.
        self.assertEqual(len(route), 1)
        self.assertEqual(route[0].methods, {"POST"})
        depends = [d.call for d in route[0].dependant.dependencies]
        self.assertIn(server.require_user, depends)

    # ---- a run that died between inviting and accepting ----------------------

    def _household_after_a_dead_run(self):
        now = server.utcnow()
        run(self.db["families"].insert_one({"family_id": "fam_smoke"}))
        run(self.db["families"].insert_one({"family_id": "fam_orphan"}))
        run(self.db["users"].insert_one({
            "user_id": "u_inv", "family_id": "fam_smoke",
            "email": "smoke-inviter@household-coo.smoke", "name": "Smoke Inviter"}))
        run(self.db["family_members"].insert_one({
            "member_id": "m_inviter", "family_id": "fam_smoke", "user_id": "u_inv",
            "email": "smoke-inviter@household-coo.smoke", "name": "Smoke Inviter",
            "role": "Parent"}))
        # The dead run: an account in a household of its own, never joined.
        run(self.db["users"].insert_one({
            "user_id": "u_orphan", "family_id": "fam_orphan",
            "email": "smoke-deadbeef@household-coo.smoke", "name": "Smoke Invitee"}))
        run(self.db["family_members"].insert_one({
            "member_id": "m_orphan", "family_id": "fam_orphan", "user_id": "u_orphan",
            "email": "smoke-deadbeef@household-coo.smoke", "name": "Smoke Invitee",
            "role": "Parent"}))
        run(self.db["user_sessions"].insert_one({"user_id": "u_orphan", "token_hash": "x"}))
        run(self.db["family_invites"].insert_one({
            "invite_id": "i_dead", "token": "t_dead", "family_id": "fam_smoke",
            "status": "pending", "email": "smoke-deadbeef@household-coo.smoke",
            "expires_at": now + timedelta(days=5)}))
        # This run's invitee, joined and now cleaning up.
        me = {"user_id": "u_me", "family_id": "fam_smoke",
              "email": "smoke-abc123@household-coo.smoke", "name": "Smoke Invitee"}
        run(self.db["users"].insert_one(dict(me)))
        run(self.db["family_members"].insert_one({
            "member_id": "m_me", "family_id": "fam_smoke", "user_id": "u_me",
            "email": me["email"], "name": "Smoke Invitee", "role": "Co-parent"}))
        return me

    def test_cleanup_removes_an_invitee_that_never_joined(self):
        me = self._household_after_a_dead_run()
        run(server.smoke_cleanup(server.SmokeCleanupIn(), user=me))
        self.assertEqual([u["user_id"] for u in self.db["users"].rows], ["u_inv"])
        self.assertEqual([m["member_id"] for m in self.db["family_members"].rows], ["m_inviter"])
        self.assertEqual(self.db["family_invites"].rows, [])
        self.assertEqual(self.db["user_sessions"].rows, [])
        self.assertEqual(sorted(f["family_id"] for f in self.db["families"].rows), ["fam_smoke"])

    def test_cleanup_leaves_a_real_persons_pending_invitation_alone(self):
        me = self._household_after_a_dead_run()
        now = server.utcnow()
        run(self.db["users"].insert_one({
            "user_id": "u_real", "family_id": "fam_real", "email": "granny@gmail.com"}))
        run(self.db["family_invites"].insert_one({
            "invite_id": "i_real", "token": "t_real", "family_id": "fam_smoke",
            "status": "pending", "email": "granny@gmail.com",
            "expires_at": now + timedelta(days=5)}))
        run(server.smoke_cleanup(server.SmokeCleanupIn(), user=me))
        self.assertEqual([i["invite_id"] for i in self.db["family_invites"].rows], ["i_real"])
        self.assertIn("u_real", [u["user_id"] for u in self.db["users"].rows])

    def test_a_stranger_cannot_use_cleanup_to_erase_the_smoke_inviter(self):
        """Anyone can register a smoke address and write an invitation.

        From a household of their own they invite the inviter's address, and
        another run's invitee, then ask for cleanup. Nothing outside their own
        account may go.
        """
        self._household_after_a_dead_run()
        run(self.db["families"].insert_one({"family_id": "fam_evil"}))
        evil = {"user_id": "u_evil", "family_id": "fam_evil",
                "email": "smoke-evil@household-coo.smoke", "name": "Stranger"}
        run(self.db["users"].insert_one(dict(evil)))
        run(self.db["family_members"].insert_one({
            "member_id": "m_evil", "family_id": "fam_evil", "user_id": "u_evil",
            "email": evil["email"], "name": "Stranger", "role": "Parent"}))
        for n, target in enumerate(("smoke-inviter@household-coo.smoke",
                                    "smoke-deadbeef@household-coo.smoke",
                                    "smoke-abc123@household-coo.smoke")):
            run(self.db["family_invites"].insert_one({
                "invite_id": f"i_evil{n}", "token": f"t_evil{n}", "family_id": "fam_evil",
                "status": "pending", "email": target}))
        run(server.smoke_cleanup(server.SmokeCleanupIn(), user=evil))
        self.assertEqual(sorted(u["user_id"] for u in self.db["users"].rows),
                         ["u_inv", "u_me", "u_orphan"])
        self.assertEqual(sorted(m["member_id"] for m in self.db["family_members"].rows),
                         ["m_inviter", "m_me", "m_orphan"])
        self.assertIn("fam_smoke", [f["family_id"] for f in self.db["families"].rows])
        self.assertIn("fam_orphan", [f["family_id"] for f in self.db["families"].rows])

    def test_cleanup_removes_a_co_parent_invitee_left_by_a_run_that_died_after_joining(self):
        """The invitee joins as "Co-parent", which is a parent role, so the
        non-parent rule alone never swept it and the next run stayed red."""
        me = self._household_after_a_dead_run()
        run(self.db["users"].insert_one({
            "user_id": "u_old", "family_id": "fam_smoke",
            "email": "smoke-0ld0ld@household-coo.smoke", "name": "Smoke Invitee"}))
        run(self.db["family_members"].insert_one({
            "member_id": "m_old", "family_id": "fam_smoke", "user_id": "u_old",
            "email": "smoke-0ld0ld@household-coo.smoke", "name": "Smoke Invitee",
            "role": "Co-parent"}))
        run(server.smoke_cleanup(server.SmokeCleanupIn(), user=me))
        self.assertEqual([u["user_id"] for u in self.db["users"].rows], ["u_inv"])
        self.assertEqual([m["member_id"] for m in self.db["family_members"].rows], ["m_inviter"])

    def test_cleanup_never_touches_the_founder_even_if_invited_by_mistake(self):
        me = self._household_after_a_dead_run()
        run(self.db["family_invites"].insert_one({
            "invite_id": "i_self", "token": "t_self", "family_id": "fam_smoke",
            "status": "pending", "email": "smoke-inviter@household-coo.smoke"}))
        run(server.smoke_cleanup(server.SmokeCleanupIn(), user=me))
        self.assertIn("u_inv", [u["user_id"] for u in self.db["users"].rows])
        self.assertIn("m_inviter", [m["member_id"] for m in self.db["family_members"].rows])


if __name__ == "__main__":
    unittest.main()
