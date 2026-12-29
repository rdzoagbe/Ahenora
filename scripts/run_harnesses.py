"""Run every browser harness against a freshly exported build.

Twelve harnesses now exist, and until this script they only protected the app
when somebody remembered to run them by hand. That is not protection, it is
a habit — and habits are exactly what a verification suite is supposed to
replace. This is what CI invokes.

Each harness gets its own fresh backend so a failure in one cannot poison the
next, and so the order they run in never changes the result.

Navigation waits on domcontentloaded, never networkidle. The app health-checks
every 30 seconds by design, so there is no such thing as an idle network here —
networkidle only ever worked by landing in the gaps between pings, and on a
loaded CI runner it eventually did not. Every harness follows its goto with an
explicit wait anyway; that is what gives the app time to render.

Export the web build with the matching backend URL before running this, or the
app will phone production from inside a test:

    cd frontend && EXPO_PUBLIC_BACKEND_URL=http://127.0.0.1:8800 \\
      npx expo export --platform web --output-dir ../docs/app --clear

Usage:  python3 scripts/run_harnesses.py [--only nav,kid] [--web-port N]
"""
import argparse
import functools
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Unbuffered: subprocesses write straight to the shared descriptor, so a
# buffered print() here means every header lands at the end of the log,
# detached from the output it labels. That is precisely when logs are read.
print = functools.partial(print, flush=True)  # noqa: A001

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))

# Ordered cheapest-first: a broken export or a dead route shows up in seconds
# rather than after the slowest harness has finished.
HARNESSES = [
    # First, and cheap: a brand-new household with nothing in it. Every other
    # harness seeds content to exercise a feature, so day one — which is the
    # whole of a new family's first session — went unlooked-at for months.
    "e2e_firstrun.py",
    # Setup itself, which had no harness at all: e2e_firstrun skips it by
    # calling complete-onboarding directly, so the four steps every new
    # household actually walks through were verified by nobody.
    "e2e_onboarding.py",
    "e2e_pages.py",
    "e2e_nav.py",
    "e2e_quickadd.py",
    # Choosing WHEN. The due date was typed for the life of the app until a
    # parent said so; this holds the calendar that replaced it, and measures
    # the selected day's painted width — the bug it shipped with was a cell
    # collapsed to a sliver, which every presence check happily passed.
    "e2e_duedate.py",
    # The capture bar routes a typed line to the list, the menu or a card. Its
    # whole risk is a wrong guess, so the harness leans on what must NOT move.
    "e2e_capture.py",
    # The shopping list in aisles: items sorted however they arrive, in the
    # order a shop is walked, and a household's own re-sorting remembered.
    "e2e_aisles.py",
    "e2e_activity.py",
    "e2e_search.py",
    "e2e_handoff.py",
    "e2e_kid.py",
    "e2e_notes.py",
    "e2e_record.py",
    # The money screen — the one place in the app where being misread costs
    # money rather than time, and the only one that had no browser coverage at
    # all. Drives a real RevenueCat webhook through the real endpoint and reads
    # the row the founder reads.
    "e2e_billing_screen.py",
    # The Plans page with Duo: which way each button goes, what a move down
    # says before it happens, and that Duo hides the children's side without
    # deleting it.
    "e2e_plans.py",
    "e2e_week.py",
    "e2e_contrast.py",
    # Narrow phones: every other harness runs at 390 or wider, so the end of the
    # range where layouts actually break went unchecked.
    "e2e_smallscreen.py",
    # Anything painting past the edge of the screen. A screenshot only shows
    # the bug if somebody looks at the right screen; this measures the laid-out
    # page and names the element. Written after the teen screen shipped an
    # "Add" button ending at 401px on a 390px phone, and immediately found a
    # second one — the Kitchen item count, 9px off the edge at 320.
    "e2e_overflow.py",
    # Two browsers, one conversation. Everything a chat is for — a message
    # landing while you look at the screen, and being told yours was read —
    # needs two people in the room, and every earlier test had one.
    "e2e_chat.py",
    # Controls a thumb can hit, and whether hitSlop actually reaches past them
    # on the web build — where react-native-web's Pressable ignores it.
    "e2e_targets.py",
    "e2e_offline.py",
    # Scanning: the most-touched feature in the app, and it had no harness at
    # all until a slow scan on a working connection was reported as being
    # offline. Deliberately holds the CLIENT's side of it — the budget and the
    # message — because the three faults behind that one sentence were all on
    # this side of the wire. Costs ~50s of wall clock, nearly all of it the
    # 35-second slow-scan case, which is the only way to prove a timeout
    # budget without asserting the constant that defines it.
    "e2e_scan.py",
    # The vault: the one screen where a mistake costs a passport scan rather
    # than an afternoon. Holds that a document saved survives a reload, that
    # the storage figure is a measurement and not decoration, that deleting
    # names what it is about to delete, and that a failed save says so.
    "e2e_vault.py",
    # Expenses: the one screen where being misread costs money rather than
    # time. Holds the amount to the cent, the month total as arithmetic, and
    # a decimal COMMA — "12,50" is how half this app's market writes twelve
    # fifty, and reading it as twelve loses fifty cents in silence.
    "e2e_expenses.py",
    # Goals for the year: the door on Family follows the server's switch, a
    # goal typed is a goal stored, a tick survives a reload, "achieved" is
    # counted, and a deleted goal is gone.
    "e2e_goals.py",
    # What the receipts give the shopping list: a price under each item, the
    # cheaper shop and by how much, "À racheter bientôt", suggestions while
    # typing, the total as arithmetic, Par magasin, and a scanned receipt
    # ticking the list (and undoing it). Each part had unit tests; none had
    # been held together in a browser. The scan itself is stubbed: reading a
    # photo is Gemini's, and the server's tests hold that side. ~25s.
    "e2e_shop_receipts.py",
    # A shopping list that arrived as a FILE (PDF, or a JPG/PNG not in the
    # gallery): picked from files, sent to the right reader, read into the
    # same ticked review as a photo; HEIC, Word, too-heavy and unreadable
    # files said so, the last by the real server. The read is stubbed; the
    # server's tests hold Gemini's side. ~20s.
    "e2e_shopping_file.py",
    # A receipt too long for one photo: the top read alone (no total, said so),
    # then the rest added and both read as ONE receipt; and a receipt as a PDF
    # file. The read is stubbed; the server's tests hold Gemini's side. ~20s.
    "e2e_long_receipt.py",
    # Recently deleted: "Annuler" after a delete, a cleared list as one row in
    # the bin with any one item coming back alone, an expense restored, and
    # erasing / emptying each asked first. The server's tests hold who may see
    # what and the Coffre's storage. ~20s.
    "e2e_recently_deleted.py",
    # A morning summary that counts several things ("2 choses encore en
    # attente") opens "À traiter", the list of exactly them, not a Feed that
    # leads with today; a normal launch does not. ~15s.
    "e2e_digest_tap.py",
    # Health details kept, not lost by mistake: a medicine no longer taken is
    # stopped and kept among the past ones; erasing asks first, is done on the
    # server at once (the law), and "Annuler" writes it back for 10 s. ~25s.
    "e2e_health_kept.py",
    # The meal planner and the claim it is sold on: "plan dinners, share the
    # list". Buys the plan through a real RevenueCat webhook rather than
    # granting itself entitlements, then checks the shopping list actually
    # moves — and does not move twice when the button is pressed twice.
    "e2e_meals.py",
    "e2e_calendar.py",
    "e2e_invite.py",
    # A shared invitation arrives as an invitation: its page names who is
    # inviting and offers this phone's store, and the app takes it pasted.
    "e2e_join.py",
    "e2e_webupdate.py",
    "e2e_sharelink.py",
    "e2e_journey.py",
    # Signing up on an invited address: the app asks for the mailed code, and the
    # invitation appears only once it is entered.
    "e2e_confirm_email.py",
]


# Harnesses whose households keep the fourteen-day trial every new household
# starts with. Every other harness starts its households on Free, because that
# is what they test.
TRIAL_HARNESSES = {"e2e_onboarding.py"}
# Harnesses that must enter the sign-up code themselves, because what they test
# depends on the address being unconfirmed until they do (invitations are held
# back from an unconfirmed address).
EMAIL_CODE_HARNESSES = {"e2e_journey.py", "e2e_confirm_email.py"}


def wait_for(url: str, timeout: float = 60.0, need_ok: bool = False) -> bool:
    """Wait for a URL to answer.

    need_ok matters more than it looks. A missing web export still answers —
    with 404 — so treating "answered at all" as ready let the run continue and
    fail nine harnesses with nine confusing messages instead of one clear one.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=3) as res:
                return res.status < 400
        except urllib.error.HTTPError as e:
            if not need_ok:
                return True      # a backend answering 4xx is up
            if e.code == 404:    # the file genuinely is not there
                return False
            return True
        except Exception:
            time.sleep(0.5)
    return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="", help="comma-separated harness names")
    # Must match the port baked into the export's EXPO_PUBLIC_BACKEND_URL: the
    # bundle learns its backend at BUILD time, so a runner on a different port
    # would leave the app pointing somewhere that is not there.
    ap.add_argument("--web-port", type=int,
                    default=int(os.environ.get("HARNESS_WEB_PORT", "8800")))
    ap.add_argument("--api-port", type=int, default=8801)
    args = ap.parse_args()

    wanted = HARNESSES
    if args.only:
        names = {n.strip().replace("e2e_", "").replace(".py", "")
                 for n in args.only.split(",") if n.strip()}
        wanted = [h for h in HARNESSES
                  if h.replace("e2e_", "").replace(".py", "") in names]
        if not wanted:
            print(f"no harness matches {args.only!r}; known: "
                  f"{[h.replace('e2e_', '').replace('.py', '') for h in HARNESSES]}")
            return 2

    web = subprocess.Popen(
        [sys.executable, os.path.join(HERE, "serve_web.py"), str(args.web_port), ROOT],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait_for(f"http://127.0.0.1:{args.web_port}/app/feed",
                    timeout=20, need_ok=True):
        print("No web build at docs/app. Run, from frontend/:\n"
              "  npx expo export --platform web --output-dir ../docs/app --clear")
        web.kill()
        return 1

    results, detail, api_port = {}, {}, args.api_port
    try:
        for harness in wanted:
            # A fresh backend per harness: shared state between them would
            # make a failure depend on what ran before it, which is the
            # least debuggable kind of failure there is.
            api_port += 1
            api = subprocess.Popen(
                [sys.executable, os.path.join(HERE, "e2e_backend.py"), str(api_port)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env={**os.environ,
                     "E2E_NEW_HOUSEHOLD_TRIAL": "1" if harness in TRIAL_HARNESSES else "0",
                     "E2E_REQUIRE_EMAIL_CODE": "1" if harness in EMAIL_CODE_HARNESSES else "0"})
            name = harness.replace("e2e_", "").replace(".py", "")
            if not wait_for(f"http://127.0.0.1:{api_port}/api/health"):
                print(f"--- {name}: backend never came up")
                results[name] = False
                api.kill()
                continue

            print(f"\n=== {name} " + "=" * (60 - len(name)))
            started = time.time()
            # Captured as well as echoed: a failing harness's reasons are
            # hundreds of lines above the summary in a CI log, which meant
            # reading a failure took several round trips to find the one line
            # that mattered. Keep it and reprint it at the bottom.
            proc = subprocess.run(
                [sys.executable, os.path.join(HERE, harness),
                 str(args.web_port), str(api_port)],
                cwd=ROOT, capture_output=True, text=True)
            print(proc.stdout, end="")
            if proc.stderr:
                print(proc.stderr, end="")
            results[name] = proc.returncode == 0
            if not results[name]:
                detail[name] = (proc.stdout + proc.stderr).strip().splitlines()
            print(f"--- {name}: {'PASS' if results[name] else 'FAIL'} "
                  f"({time.time() - started:.0f}s)")
            api.terminate()
            try:
                api.wait(timeout=10)
            except subprocess.TimeoutExpired:
                api.kill()
    finally:
        web.terminate()
        try:
            web.wait(timeout=10)
        except subprocess.TimeoutExpired:
            web.kill()

    print("\n" + "=" * 68)
    for name, ok in results.items():
        print(f"  {'PASS' if ok else 'FAIL'}  {name}")
    failed = [n for n, ok in results.items() if not ok]
    print("=" * 68)
    if failed:
        # Repeat the reasons here so the end of the log is enough to act on.
        for name in failed:
            lines = [ln for ln in detail.get(name, []) if "True" not in ln]
            print(f"\nwhy {name} failed:")
            for ln in lines[-25:]:
                print(f"    {ln}")
        print()
        print(f"{len(failed)} of {len(results)} harnesses failed: {', '.join(failed)}")
        return 1
    print(f"all {len(results)} harnesses passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
