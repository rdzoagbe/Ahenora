"""Codes, admin access and mail, from the full review of 2026-12-06.

  * Guesses sent at once were all checked against the same "0 attempts", so
    60 simultaneous guesses at a code allowed 5 got the right one through
    (confirmation code and password reset alike).
  * An account that registered an admin address and never confirmed it got
    the admin tools, the household's free plan and the admins' pushes.
  * A returning Google or Apple sign-in copied the token's address onto the
    account, vouched for or not, even when another account held it.
  * The name typed at sign-up went, as typed, into mail sent to the address
    typed, which can be a stranger's; the support receipt carried any text to
    an address nobody had proven.
  * Each app launch replaced the confirmation code, so the one in the inbox
    stopped working.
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
class CodesAndAdmin(unittest.TestCase):
    def setUp(self):
        self.db = FakeDatabase()
        self._saved = (server.get_db, server.send_email_confirmation_email,
                       server.send_password_reset_email, server.ADMIN_EMAILS)
        server.get_db = lambda: self.db
        self.sent = []

        async def capture(to, name, code):
            self.sent.append(code)
            return {"sent": True}
        server.send_email_confirmation_email = capture
        server.send_password_reset_email = capture
        server._auth_fail.clear()
        server._ADMIN_FAMILY_CACHE.clear()

    def tearDown(self):
        (server.get_db, server.send_email_confirmation_email,
         server.send_password_reset_email, server.ADMIN_EMAILS) = self._saved
        server._auth_fail.clear()
        server._ADMIN_FAMILY_CACHE.clear()

    def _yielding(self):
        """A real database call suspends the request; the fake does not, which
        hides the interleaving. Make each call yield once, for this test."""
        Coll = type(self.db["x"])
        saved = {m: getattr(Coll, m) for m in ("find_one", "update_one")}

        def wrap(orig):
            async def w(self_, *a, **k):
                await asyncio.sleep(0.001)
                return await orig(self_, *a, **k)
            return w
        for m, orig in saved.items():
            setattr(Coll, m, wrap(orig))
        self.addCleanup(lambda: [setattr(Coll, m, o) for m, o in saved.items()])

    def _guesses(self, right, n=60):
        return [f"{i:06d}" for i in range(n - 1) if f"{i:06d}" != right] + [right]

    # ---- codes: at most the allowed number are ever compared -----------------

    def test_simultaneous_guesses_cannot_beat_the_confirmation_limit(self):
        out = run(server.register_email(server.EmailRegisterIn(
            name="Sam", email="victim@x.com", password="password-1")))
        user = run(self.db["users"].find_one({"user_id": out["user"]["user_id"]}, {"_id": 0}))
        right = self.sent[-1]
        self._yielding()

        async def one(code):
            try:
                await server.confirm_email_code(server.ConfirmEmailIn(code=code),
                                                user=dict(user), database=self.db)
                return "OK"
            except HTTPException as e:
                return e.status_code

        async def all_at_once():
            return await asyncio.gather(*[one(c) for c in self._guesses(right)])
        results = run(all_at_once())
        self.assertNotIn("OK", results)
        row = run(self.db["users"].find_one({"user_id": user["user_id"]}, {"_id": 0}))
        self.assertIsNot(row.get("email_verified"), True)
        self.assertLessEqual(row.get("email_code_attempts", 0), server.EMAIL_CONFIRM_MAX_ATTEMPTS)

    def test_simultaneous_guesses_cannot_beat_the_reset_limit(self):
        run(server.register_email(server.EmailRegisterIn(
            name="Vic", email="victim@x.com", password="victims-own-pw")))
        run(server.request_password_reset(server.RequestPasswordResetIn(email="victim@x.com")))
        right = self.sent[-1]
        server._auth_fail.clear()
        self._yielding()

        async def one(code):
            try:
                await server.reset_password(server.ResetPasswordIn(
                    email="victim@x.com", code=code, new_password="attacker-pw-1"))
                return "OK"
            except HTTPException as e:
                return e.status_code

        async def all_at_once():
            return await asyncio.gather(*[one(c) for c in self._guesses(right)])
        self.assertNotIn("OK", run(all_at_once()))
        with self.assertRaises(HTTPException):
            run(server.login_email(server.EmailLoginIn(email="victim@x.com", password="attacker-pw-1")))

    def test_the_right_code_still_works_after_wrong_ones(self):
        out = run(server.register_email(server.EmailRegisterIn(
            name="Sam", email="sam@x.com", password="password-1")))
        user = run(self.db["users"].find_one({"user_id": out["user"]["user_id"]}, {"_id": 0}))
        right = self.sent[-1]
        wrong = "000000" if right != "000000" else "111111"
        for _ in range(server.EMAIL_CONFIRM_MAX_ATTEMPTS - 1):
            with self.assertRaises(HTTPException):
                run(server.confirm_email_code(server.ConfirmEmailIn(code=wrong), user=user, database=self.db))
        server._auth_fail.clear()
        ok = run(server.confirm_email_code(server.ConfirmEmailIn(code=right), user=user, database=self.db))
        self.assertTrue(ok["user"]["email_confirmed"])

    # ---- admin needs an address that is not shown to be unproven -------------

    def test_an_unconfirmed_admin_address_is_not_an_admin(self):
        server.ADMIN_EMAILS = {"boss@x.com"}
        self.assertFalse(server.is_admin_user({"email": "boss@x.com", "email_verified": False}))
        self.assertTrue(server.is_admin_user({"email": "boss@x.com", "email_verified": True}))
        # Rows from before sign-up codes carry no flag: the real admins keep their tools.
        self.assertTrue(server.is_admin_user({"email": "boss@x.com"}))
        self.assertFalse(server.is_admin_user({"email": "other@x.com", "email_verified": True}))
        run(self.db["users"].insert_one({"user_id": "u1", "family_id": "f1",
                                         "email": "boss@x.com", "email_verified": False}))
        self.assertFalse(run(server.family_has_admin(self.db, "f1")))
        self.assertFalse(server.public_user({"user_id": "u1", "email": "boss@x.com", "name": "B",
                                             "family_id": "f1", "email_verified": False})["is_admin"])

    # ---- the address on a returning provider sign-in -------------------------

    def test_a_provider_changes_the_address_only_when_it_vouches_and_it_is_free(self):
        user = {"user_id": "u1", "email": "old@x.com", "email_verified": True}
        run(self.db["users"].insert_one(dict(user)))
        run(self.db["users"].insert_one({"user_id": "u2", "email": "taken@x.com"}))
        upd = server._provider_email_update
        self.assertEqual(run(upd(self.db, user, "new@x.com", False)), {})
        self.assertEqual(run(upd(self.db, user, "taken@x.com", True)), {})
        run(self.db["users"].insert_one({"user_id": "u3", "email": "Bob@X.com"}))
        self.assertEqual(run(upd(self.db, user, "bob@x.com", True)), {})   # whatever the case
        self.assertEqual(run(upd(self.db, user, "", True)), {})
        self.assertEqual(run(upd(self.db, user, "old@x.com", True)), {})
        self.assertEqual(run(upd(self.db, user, "new@x.com", True)),
                         {"email": "new@x.com", "email_verified": True})

    # ---- names in mail -------------------------------------------------------

    def test_the_greeting_name_is_one_plain_line(self):
        g = server.mail_greeting_name
        self.assertEqual(g("Ama"), "Ama")
        self.assertEqual(g("  Ama \n Mensah "), "Ama Mensah")
        self.assertEqual(g(None), "there")
        self.assertEqual(g(""), "there")
        for ok in ("Mr. Smith", "Dr. Ama", "J.R. Smith", "Ama B.", "Jean-Pierre", "O'Neil", "Zoë"):
            self.assertEqual(g(ok), ok, ok)
        for bad in ("Claim at https://evil.example", "www.evil.example", "win at evil.com now",
                    "write to me@evil.example", "Win $500 at evil.dev", "Go to evil.example",
                    "evil . com", "evil[.]com", "call 0612345678"):
            self.assertEqual(g(bad), "there", bad)
        self.assertLessEqual(len(g("A" * 200)), 40)

    def test_the_support_receipt_goes_only_to_a_proven_address(self):
        src = open(server.__file__, encoding="utf-8").read()
        self.assertIn('if kind == "support" and user.get("email_verified") is False:', src)

    # ---- the automatic send keeps the code in the inbox ----------------------

    def test_an_automatic_send_keeps_a_valid_code(self):
        run(self.db["users"].insert_one({
            "user_id": "u1", "email": "old@x.com", "email_verified": False,
            "password_hash": "x", "family_id": "f1"}))
        u = lambda: run(self.db["users"].find_one({"user_id": "u1"}, {"_id": 0}))  # noqa: E731
        run(server.send_email_confirmation_code(server.SendCodeIn(auto=True), user=u(), database=self.db))
        first = u()["email_code_hash"]
        self.assertEqual(len(self.sent), 1)
        server._auth_fail.clear()
        out = run(server.send_email_confirmation_code(server.SendCodeIn(auto=True), user=u(), database=self.db))
        self.assertTrue(out.get("kept"))
        self.assertEqual(u()["email_code_hash"], first)
        self.assertEqual(len(self.sent), 1)
        # A code with no attempts left is no use to keep.
        run(self.db["users"].update_one({"user_id": "u1"}, {"$set": {
            "email_code_attempts": server.EMAIL_CONFIRM_MAX_ATTEMPTS}}))
        server._auth_fail.clear()
        out = run(server.send_email_confirmation_code(server.SendCodeIn(auto=True), user=u(), database=self.db))
        self.assertFalse(out.get("kept"))
        self.assertEqual(len(self.sent), 2)
        self.sent.pop()
        # A tap on "send again" replaces it.
        run(server.send_email_confirmation_code(None, user=u(), database=self.db))
        self.assertEqual(len(self.sent), 2)
        # An expired code is replaced even by the automatic send.
        run(self.db["users"].update_one({"user_id": "u1"}, {"$set": {
            "email_code_expires_at": server.utcnow() - timedelta(minutes=1)}}))
        server._auth_fail.clear()
        run(server.send_email_confirmation_code(server.SendCodeIn(auto=True), user=u(), database=self.db))
        self.assertEqual(len(self.sent), 3)


if __name__ == "__main__":
    unittest.main()
