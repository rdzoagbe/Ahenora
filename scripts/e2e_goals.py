"""Goals for the year: the board a family writes in January and reads in December.

What this holds, in a real browser against the real server:

  A. the door on the Family page is there exactly when the server says the
     feature is open, and never for a household it is not open to;
  B. a goal typed is a goal stored: owner, words, steps and month reach the
     server as written, and the board groups it under the right person;
  C. a tick is kept: ticking a step moves the count on the board and survives
     a reload;
  D. "we achieved this" marks the goal, and the summary counts it;
  E. a deleted goal is gone from the board and from the server.

The feature opens on 1 January 2027. The household under test is an admin
household, which previews it earlier, so this runs the same before and after.

Usage:  python3 scripts/e2e_goals.py <web_port> <api_port> [screenshot_dir]
"""
import asyncio
import json
import os
import sys
import urllib.request
import uuid

from playwright.async_api import async_playwright

from e2e_browser import launch_chromium

WEB = f"http://127.0.0.1:{sys.argv[1]}/app"
API = f"http://127.0.0.1:{sys.argv[2]}/api"
SHOTS = sys.argv[3] if len(sys.argv) > 3 else None


def api(method, path, body=None, token=None):
    req = urllib.request.Request(
        f"{API}{path}",
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json",
                 **({"Authorization": f"Bearer {token}"} if token else {})},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read().decode() or "{}")


async def main():
    r = {}
    admin = api("POST", "/auth/register",
                {"name": "Maya", "email": "e2e-admin@sim.test", "password": "password123"})
    token = admin["session_token"]
    api("POST", "/auth/complete-onboarding", {}, token)
    api("POST", "/family/members", {"name": "Leo", "role": "Child"}, token)
    members = api("GET", "/family/members", None, token)
    leo = next(m for m in members if m["name"] == "Leo")

    other = api("POST", "/auth/register",
                {"name": "Other", "email": f"goal-{uuid.uuid4().hex[:6]}@sim.test",
                 "password": "password123"})
    other_token = other["session_token"]
    api("POST", "/auth/complete-onboarding", {}, other_token)

    def board(tok=token):
        year = api("GET", "/year-goals", None, tok)["year"]
        return api("GET", f"/year-goals?year={year}", None, tok)

    async with async_playwright() as pw:
        browser = await launch_chromium(pw)

        async def session(tok, scale=1):
            ctx = await browser.new_context(viewport={"width": 390, "height": 844},
                                            device_scale_factor=scale)
            page = await ctx.new_page()

            async def route(ro):
                path = ro.request.url.split("/api/", 1)[1]
                resp = await ctx.request.fetch(
                    f"{API}/{path}", method=ro.request.method,
                    headers={k: v for k, v in ro.request.headers.items()
                             if k.lower() not in ("host", "content-length", "origin", "referer")},
                    data=ro.request.post_data)
                await ro.fulfill(status=resp.status, content_type="application/json",
                                 body=await resp.body())

            await page.route("**/api/**", route)
            await page.add_init_script(f"localStorage.setItem('coo_session_token','{tok}');")
            return ctx, page

        async def shot(page, name):
            if SHOTS:
                os.makedirs(SHOTS, exist_ok=True)
                await page.screenshot(path=os.path.join(SHOTS, f"{name}.png"))

        # --- A. the door follows the server -------------------------------
        octx, opage = await session(other_token)
        await opage.goto(f"{WEB}/kids", wait_until="domcontentloaded")
        await opage.wait_for_timeout(4500)
        other_open = board(other_token)["available"]
        other_card = await opage.locator('[data-testid="family-year-goals"]').count()
        r["A1 a household it is not open to sees no door (or sees it once open)"] = (
            (other_card > 0) == other_open)
        await octx.close()

        ctx, page = await session(token, scale=2 if SHOTS else 1)
        crashes = []
        page.on("pageerror", lambda e: crashes.append(str(e)))
        page.on("dialog", lambda d: asyncio.ensure_future(d.accept()))

        await page.goto(f"{WEB}/kids", wait_until="domcontentloaded")
        await page.wait_for_selector('[data-testid="family-year-goals"]', timeout=20000)
        r["A2 the door is on the Family page when the feature is open"] = True
        await shot(page, "1-family-card-empty")
        await page.click('[data-testid="family-year-goals"]')
        await page.wait_for_selector('[data-testid="goals-empty"]', timeout=15000)
        await shot(page, "2-empty-board")

        # --- B. a goal typed is a goal stored -----------------------------
        async def add(owner, title, steps=(), month=None):
            first = await page.locator('[data-testid="goals-add-first"]').count()
            await page.click(f'[data-testid="{"goals-add-first" if first else "goals-add"}"]')
            await page.wait_for_selector('[data-testid="goal-form"]')
            await page.click(f'[data-testid="goal-owner-{owner}"]')
            await page.fill('[data-testid="goal-title"]', title)
            for i, text in enumerate(steps):
                if i > 0:
                    await page.click('[data-testid="goal-step-add"]')
                await page.fill(f'[data-testid="goal-step-input-{i}"]', text)
            if month:
                await page.click(f'[data-testid="goal-month-{month}"]')
            if SHOTS and steps:
                await shot(page, "3-new-goal")
            await page.click('[data-testid="goal-save"]')
            await page.wait_for_selector('[data-testid="goal-form"]', state="detached")
            await page.wait_for_timeout(600)

        await add("together", "A week by the sea, all of us", month=7)
        await add(leo["member_id"], "Learn to swim 25 metres",
                  ["Join the Saturday class", "Swim a width", "Swim a length"], month=6)
        goals = board()["goals"]
        swim = next((g for g in goals if g["title"] == "Learn to swim 25 metres"), None)
        sea = next((g for g in goals if g["title"] == "A week by the sea, all of us"), None)
        r["B1 both goals reached the server"] = bool(swim and sea)
        r["B2 the owner, steps and month are as typed"] = bool(
            swim and swim["owner_member_id"] == leo["member_id"]
            and [s["text"] for s in swim["steps"]] == ["Join the Saturday class", "Swim a width", "Swim a length"]
            and swim["target_month"] == 6 and sea["owner_member_id"] is None and sea["target_month"] == 7)
        text = await page.inner_text("body")
        r["B3 the board groups them under Together and Leo"] = (
            text.upper().find("TOGETHER") != -1 and text.upper().find("LEO") > text.upper().find("TOGETHER"))

        # --- C. a tick is kept --------------------------------------------
        await page.click(f'[data-testid="goal-{swim["goal_id"]}"]')
        await page.wait_for_selector('[data-testid="goal-sheet"]')
        await page.click(f'[data-testid="goal-step-{swim["steps"][0]["step_id"]}"]')
        await page.wait_for_timeout(1200)
        await shot(page, "4-goal-steps")
        r["C1 the tick reached the server"] = next(
            g for g in board()["goals"] if g["goal_id"] == swim["goal_id"])["steps_done"] == 1
        await page.click('[data-testid="goal-sheet-close"]')
        await page.reload(wait_until="domcontentloaded")
        await page.wait_for_selector(f'[data-testid="goal-{swim["goal_id"]}"]', timeout=20000)
        r["C2 the board says 1 of 3 after a reload"] = "1 of 3" in await page.inner_text("body")

        # --- D. achieved --------------------------------------------------
        await page.click(f'[data-testid="goal-{sea["goal_id"]}"]')
        await page.wait_for_selector('[data-testid="goal-achieve"]')
        await page.click('[data-testid="goal-achieve"]')
        await page.wait_for_timeout(1500)
        r["D1 the server has it as achieved"] = next(
            g for g in board()["goals"] if g["goal_id"] == sea["goal_id"])["status"] == "achieved"
        summary = await page.inner_text('[data-testid="goals-summary"]')
        r["D2 the summary counts it"] = "2 goals" in summary and "1 achieved" in summary
        await page.wait_for_timeout(2500)
        await shot(page, "5-board")

        await page.click('[data-testid="goals-back"]')
        await page.wait_for_selector('[data-testid="family-year-goals"]', timeout=15000)
        await page.wait_for_timeout(1500)
        card = await page.inner_text('[data-testid="family-year-goals"]')
        r["D3 the Family card says the same"] = "2 goals" in card and "1 achieved" in card
        await shot(page, "6-family-card")

        # --- E. deleted is gone -------------------------------------------
        await page.click('[data-testid="family-year-goals"]')
        await page.wait_for_selector(f'[data-testid="goal-{swim["goal_id"]}"]', timeout=15000)
        await page.click(f'[data-testid="goal-{swim["goal_id"]}"]')
        await page.wait_for_selector('[data-testid="goal-delete"]')
        await page.click('[data-testid="goal-delete"]')
        await page.wait_for_timeout(1500)
        r["E1 the goal left the server"] = all(
            g["goal_id"] != swim["goal_id"] for g in board()["goals"])
        r["E2 and the board"] = await page.locator(
            f'[data-testid="goal-{swim["goal_id"]}"]').count() == 0

        r["no page crashed"] = not crashes
        if crashes:
            print("crashes:", crashes[:3])
        await browser.close()

    ok = True
    for name, passed in r.items():
        print(("PASS" if passed else "FAIL"), name)
        ok = ok and passed
    sys.exit(0 if ok else 1)


asyncio.run(main())
