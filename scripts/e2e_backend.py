"""Run the REAL backend/server.py on localhost with the in-memory database.

Usage: python3 scripts/e2e_backend.py [port]

Every route handler executes its actual production code; only the storage
layer is swapped (scripts/fake_mongo.py). Used by e2e_journey.py.
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
sys.path.insert(0, os.path.dirname(__file__))

# Billing "live": gates enforce exactly as in production (no free window).
os.environ.setdefault("RC_WEBHOOK_SECRET", "e2e-gating-live")

import server  # noqa: E402
from fake_mongo import FakeDatabase  # noqa: E402

server.db = FakeDatabase()
# A fixed tester identity the journey can bring into a household to flip it
# premium — exercising the household-level admin elevation end to end.
server.ADMIN_EMAILS = set(server.ADMIN_EMAILS) | {
    "e2e-admin@sim.test",
    # The store capture registers one admin per language against one backend
    # (store_capture.py); without these the seeded household sat on Free and
    # every screenshot carried an upgrade banner.
    "e2e-admin-en@sim.test", "e2e-admin-fr@sim.test",
}

# Every new household starts with the whole app for fourteen days. Most
# harnesses test what a household on Free sees (a paywall, a locked kitchen),
# so their households start on Free: a trial that ends the moment it starts.
# The harnesses that test the trial itself ask for it.
if os.environ.get("E2E_NEW_HOUSEHOLD_TRIAL") != "1":
    server.TRIAL_DAYS = 0

# The browser harnesses exercise the children's side on a household that has
# not paid (stars, chores, kid mode). Free became a plan for adults on
# 2026-09-29, with households that already had children keeping them for a
# notice period; the harness households are treated as those, whatever the
# date the run happens on, so no harness starts failing on the day the
# notice period ends. The new rules have their own unit tests.
from datetime import datetime, timezone  # noqa: E402
server.NEW_FREE_FROM = datetime(2999, 1, 1, tzinfo=timezone.utc)
server.LEGACY_FREE_UNTIL = datetime(2999, 1, 1, tzinfo=timezone.utc)

# No mail leaves this process, so a harness could never read the sign-up code a
# new account is sent. This launcher (never production) keeps the last code
# per address and serves it, so a persona can confirm the way a person would:
# by reading it from their inbox. The route does not exist in server.py.
_E2E_CODES: dict = {}


async def _keep_code(to_email, name, code):
    _E2E_CODES[(to_email or "").lower()] = code
    # Almost every harness is about something other than sign-up, and an
    # unconfirmed account would have the confirmation card over every screen it
    # photographs. Those accounts are confirmed on creation; the harnesses that
    # test the code itself (E2E_REQUIRE_EMAIL_CODE=1) are left to enter it.
    if os.environ.get("E2E_REQUIRE_EMAIL_CODE") != "1":
        await server.get_db()["users"].update_one(
            {"email": (to_email or "").lower()}, {"$set": {"email_verified": True}})
    return {"sent": True}


server.send_email_confirmation_email = _keep_code


@server.app.get("/api/__e2e/email-code")
async def _e2e_email_code(email: str):
    return {"code": _E2E_CODES.get(email.strip().lower())}


if __name__ == "__main__":
    import uvicorn
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8990
    uvicorn.run(server.app, host="127.0.0.1", port=port, log_level="warning")
