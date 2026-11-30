"""The smoke test's made-up addresses are never handed to the email provider.

Reported 2026-11-30 with a screenshot of the email dashboard: a column of
"Bounced" rows to smoke-…@household-coo.smoke, one per production smoke run.
Every bounce counts against the sender's reputation, which decides whether a
real family's invitation or password code reaches the inbox.
"""
import asyncio
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))

try:
    import server
    HAVE_DEPS = True
except Exception:  # pragma: no cover
    HAVE_DEPS = False


@unittest.skipUnless(HAVE_DEPS, "backend dependencies not installed")
class SmokeAddressesAreNeverMailed(unittest.TestCase):
    def setUp(self):
        self.patches = [
            mock.patch.object(server, "RESEND_API_KEY", "re_test"),
            mock.patch.object(server, "INVITE_FROM_EMAIL", "hello@example.com"),
            mock.patch("urllib.request.urlopen",
                       side_effect=AssertionError("the provider must not be called")),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def test_the_pattern(self):
        self.assertTrue(server.is_reserved_test_address("smoke-1a2b3c@household-coo.smoke"))
        self.assertTrue(server.is_reserved_test_address(" Smoke-Inviter@Household-Coo.Smoke "))
        self.assertFalse(server.is_reserved_test_address("parent@gmail.com"))
        self.assertFalse(server.is_reserved_test_address("household-coo.smoke@gmail.com"))
        self.assertFalse(server.is_reserved_test_address(""))

    def test_an_invitation_to_one_is_not_sent(self):
        out = asyncio.run(server.send_invite_email(
            "smoke-1a2b3c@household-coo.smoke", "https://ahenora.com/join?x", "Smoke Inviter"))
        self.assertFalse(out["sent"])
        self.assertEqual(out["provider"], "skipped")

    def test_the_other_emails_are_not_sent_either(self):
        out = asyncio.run(server.send_password_reset_email(
            "smoke-1a2b3c@household-coo.smoke", "Smoke", "123456"))
        self.assertEqual(out.get("provider"), "skipped")
        out = asyncio.run(server.send_account_deleted_email(
            "smoke-1a2b3c@household-coo.smoke", "Smoke"))
        self.assertEqual(out.get("provider"), "skipped")


@unittest.skipUnless(HAVE_DEPS, "backend dependencies not installed")
class RealAddressesStillGo(unittest.TestCase):
    def test_a_real_invitation_reaches_the_provider(self):
        called = []

        class Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b'{"id":"em_1"}'

        def fake_urlopen(req, timeout=0):
            called.append(req.full_url)
            return Resp()

        with mock.patch.object(server, "RESEND_API_KEY", "re_test"), \
             mock.patch.object(server, "INVITE_FROM_EMAIL", "hello@example.com"), \
             mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            out = asyncio.run(server.send_invite_email(
                "parent@example.org", "https://ahenora.com/join?x", "A parent"))
        self.assertTrue(out["sent"])
        self.assertEqual(called, ["https://api.resend.com/emails"])


if __name__ == "__main__":
    unittest.main()
