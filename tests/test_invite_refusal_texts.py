"""Every "Add now" refusal the server can send is one the app translates.

The app (frontend/src/inviteRefusal.ts) recognises the server's English
sentences by how they start and shows its own translation. A sentence changed
or added here without a matching line there would reach French and Spanish
phones in English again, as it did before the review of 2026-12-06.

Run with:  python3 -m pytest tests/test_invite_refusal_texts.py -q
"""
import ast
import os
import re
import unittest

ROOT = os.path.join(os.path.dirname(__file__), "..")


def _refusals_sent_by_add_now():
    src = open(os.path.join(ROOT, "backend", "server.py"), encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.AsyncFunctionDef) and n.name == "complete_family_invite")
    out = []
    for node in ast.walk(fn):
        if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "HTTPException":
            for kw in node.keywords:
                if kw.arg == "detail":
                    out.append(ast.literal_eval(kw.value))
    return out


def _prefixes_the_app_knows():
    src = open(os.path.join(ROOT, "frontend", "src", "inviteRefusal.ts"), encoding="utf-8").read()
    return re.findall(r"\['([^']+)', 'set_invite_err_[a-z_]+'\]", src)


class AddNowRefusalsAreTranslated(unittest.TestCase):
    def test_every_refusal_has_a_translation(self):
        sent = _refusals_sent_by_add_now()
        self.assertGreaterEqual(len(sent), 8)
        known = _prefixes_the_app_knows()
        missing = [d for d in sent
                   if d != "This invite has no email address"   # not reachable from the app
                   and not any(d.startswith(p) for p in known)]
        self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
