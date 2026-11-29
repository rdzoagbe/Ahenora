"""Every answer the server gives carries the standard protective headers.

Checked on 2026-11-29 against the live server: none of them was being sent.
Nothing was known to be exploitable; this is the browser being told rather
than left to guess.
"""
import asyncio
import inspect
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))

try:
    import server
    from starlette.responses import JSONResponse, Response
    HAVE_DEPS = True
except Exception:  # pragma: no cover - the CI job installs these
    HAVE_DEPS = False


def _through(response):
    """One response, passed through the middleware exactly as a request would."""
    mw = server.SecurityHeadersMiddleware(app=None)

    async def call_next(_request):
        return response

    return asyncio.run(mw.dispatch(None, call_next))


@unittest.skipUnless(HAVE_DEPS, "backend dependencies not installed")
class EveryAnswerCarriesThem(unittest.TestCase):
    def test_an_ordinary_answer(self):
        out = _through(JSONResponse({"ok": True}))
        self.assertEqual(out.headers["x-content-type-options"], "nosniff")
        self.assertEqual(out.headers["x-frame-options"], "DENY")
        self.assertEqual(out.headers["referrer-policy"], "no-referrer")
        self.assertIn("max-age=", out.headers["strict-transport-security"])

    def test_https_is_remembered_for_a_year(self):
        out = _through(JSONResponse({}))
        seconds = int(out.headers["strict-transport-security"].split("max-age=")[1].split(";")[0])
        self.assertGreaterEqual(seconds, 31536000)

    def test_a_refusal_carries_them_too(self):
        out = _through(JSONResponse({"detail": "no"}, status_code=403))
        self.assertEqual(out.headers["x-content-type-options"], "nosniff")

    def test_a_route_that_set_its_own_keeps_it(self):
        own = Response("x", headers={"Referrer-Policy": "same-origin"})
        self.assertEqual(_through(own).headers["referrer-policy"], "same-origin")

    def test_it_wraps_the_rate_limiter(self):
        # Starlette runs the middleware added LAST first, so being added
        # after the limiter is what puts the headers on a 429 as well.
        src = inspect.getsource(server)
        self.assertLess(src.index("app.add_middleware(RateLimitMiddleware)"),
                        src.index("app.add_middleware(SecurityHeadersMiddleware)"))


@unittest.skipUnless(HAVE_DEPS, "backend dependencies not installed")
class ThroughTheRealApp(unittest.TestCase):
    """Through the whole middleware stack, not one layer handed a response.

    The case a unit test of the middleware cannot see: an exception never
    returns through it, so a 500 is answered by the error handler outside
    it, and without the handler's own copy carried none of these. Found in
    review (Codex) on 2026-11-29.
    """

    @classmethod
    def setUpClass(cls):
        from starlette.testclient import TestClient
        path = "/api/__test_security_headers_boom"
        if not any(getattr(r, "path", None) == path for r in server.app.routes):
            @server.app.get(path)
            async def _boom():
                raise RuntimeError("deliberate, for the header test")
        cls.path = path
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    def test_an_ordinary_answer(self):
        r = self.client.get("/api/health")
        self.assertEqual(r.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(r.headers.get("x-frame-options"), "DENY")

    def test_an_unexpected_error(self):
        r = self.client.get(self.path)
        self.assertEqual(r.status_code, 500)
        self.assertEqual(r.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(r.headers.get("x-frame-options"), "DENY")
        self.assertEqual(r.headers.get("referrer-policy"), "no-referrer")
        self.assertIn("max-age=", r.headers.get("strict-transport-security", ""))


if __name__ == "__main__":
    unittest.main()
