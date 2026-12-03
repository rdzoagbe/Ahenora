"""A new account is asked to prove its address, and an invitation waits for it.

Anyone can type anyone's address into the sign-up form, so the server holds
back invitations addressed to an address nobody has proven (security scan
2026-12, F3). This drives the real app the way the person at the keyboard would:

  1. sign up on an address somebody has invited, as a stranger might;
  2. the app asks for the mailed code, and no invitation is offered yet;
  3. a wrong code is refused, in words;
  4. the right code (read from the "inbox" the harness backend keeps) closes
     the card, and the invitation then appears.

Usage:  python3 scripts/e2e_confirm_email.py <web_port> <api_port>
"""
import asyncio, json, sys, urllib.request, uuid
from playwright.async_api import async_playwright

from e2e_browser import launch_chromium

WEB = f"http://127.0.0.1:{sys.argv[1]}/app"
API = f"http://127.0.0.1:{sys.argv[2]}/api"


def api(method, path, body=None, token=None):
    req = urllib.request.Request(
        f"{API}{path}",
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json",
                 **({"Authorization": f"Bearer {token}"} if token else {})},
        method=method)
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read().decode() or "{}")


async def main():
    r = {}
    run = uuid.uuid4().hex[:6]
    owner_mail, invited_mail = f"own-{run}@sim.test", f"inv-{run}@sim.test"
    owner = api("POST", "/auth/register",
                {"name": "Roland Sim", "email": owner_mail, "password": "password123"})
    tok_o = owner["session_token"]
    api("POST", "/auth/complete-onboarding", {}, tok_o)
    # The owner confirms (the harness backend leaves this one unconfirmed too).
    api("POST", "/auth/email/confirm",
        {"code": api("GET", f"/__e2e/email-code?email={owner_mail}")["code"]}, tok_o)
    api("POST", "/family/invite", {"email": invited_mail, "relationship": "Grandma"}, tok_o)

    # The stranger: signs up on the invited address.
    stranger = api("POST", "/auth/register",
                   {"name": "Someone Else", "email": invited_mail, "password": "password123"})
    tok = stranger["session_token"]
    api("POST", "/auth/complete-onboarding", {}, tok)
    r["server_says_unconfirmed"] = stranger["user"]["email_confirmed"] is False
    r["no_invitation_offered_yet"] = api("GET", "/family/invites/for-me", None, tok) == []

    async with async_playwright() as pw:
        br = await launch_chromium(pw)
        ctx = await br.new_context(viewport={"width": 390, "height": 844})
        page = await ctx.new_page()
        errs = []
        page.on("pageerror", lambda e: errs.append(str(e)))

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
        await page.goto(f"{WEB}/", wait_until="domcontentloaded")
        await page.wait_for_timeout(4000)

        code_box = page.locator('[data-testid="confirm-email-code"]')
        r["card_asks_for_the_code"] = await code_box.count() == 1
        r["no_join_card_while_unconfirmed"] = await page.locator('[data-testid="invite-join-accept"]').count() == 0
        await page.screenshot(path="confirm_email_card.png")

        await code_box.fill("000000")
        await page.click('[data-testid="confirm-email-submit"]')
        await page.wait_for_timeout(1500)
        body = (await page.inner_text("body")).lower()
        r["wrong_code_is_refused_in_words"] = "did not work" in body or "didn't work" in body
        r["card_still_there_after_wrong_code"] = await code_box.count() == 1
        await page.screenshot(path="confirm_email_wrong.png")

        real = api("GET", f"/__e2e/email-code?email={invited_mail}")["code"]
        await code_box.fill(real)
        await page.click('[data-testid="confirm-email-submit"]')
        await page.wait_for_timeout(2500)
        r["card_closes_when_confirmed"] = await page.locator('[data-testid="confirm-email-code"]').count() == 0
        r["the_invitation_then_appears"] = await page.locator('[data-testid="invite-join-accept"]').count() == 1
        await page.screenshot(path="confirm_email_invitation.png")
        r["no_page_errors"] = not errs
        if errs:
            print("page errors:", errs[:3])
        await br.close()

    for k, v in r.items():
        print(f"{k}: {v}")
    ok = all(r.values())
    print("ALL PASS" if ok else "FAILURES PRESENT")
    sys.exit(0 if ok else 1)


asyncio.run(main())
