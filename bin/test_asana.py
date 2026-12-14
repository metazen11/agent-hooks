"""Tests for bin/asana. Run: python3 -m unittest bin/test_asana.py -v"""
import importlib.machinery, importlib.util, io, json, os, unittest, urllib.error
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

_p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "asana")
_l = importlib.machinery.SourceFileLoader("asana_cli", _p)
asana = importlib.util.module_from_spec(importlib.util.spec_from_loader("asana_cli", _l))
_l.exec_module(asana)

SECRET = "1/SECRET-TOKEN-VALUE"


def resp(data):
    m = mock.MagicMock()
    m.read.return_value = json.dumps({"data": data}).encode()
    m.__enter__.return_value = m
    return m


def page(data, offset=None):
    m = mock.MagicMock()
    m.read.return_value = json.dumps({"data": data, "next_page": {"offset": offset} if offset else None}).encode()
    m.__enter__.return_value = m
    return m


def kc(out=SECRET, rc=0):
    return mock.Mock(returncode=rc, stdout=out + "\n" if out else "", stderr="")


def run(argv, env=None, keychain=None, urlopen=None):
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.dict(os.environ, env or {}, clear=True), \
         mock.patch.object(asana.subprocess, "run", return_value=keychain or kc()) as sp, \
         mock.patch.object(asana.urllib.request, "urlopen", urlopen or mock.Mock(return_value=resp({"gid": "1"}))) as uo, \
         redirect_stdout(out), redirect_stderr(err):
        rc = asana.main(argv)
    return rc, out.getvalue(), err.getvalue(), sp, uo


class TokenTests(unittest.TestCase):
    def test_token_from_keychain(self):
        rc, _, _, sp, uo = run(["me"], env={"USER": "tester"})
        self.assertEqual(rc, 0)
        self.assertEqual(sp.call_args[0][0], ["security", "find-generic-password", "-s", "asana-pat", "-a", "tester", "-w"])
        self.assertEqual(uo.call_args[0][0].get_header("Authorization"), "Bearer " + SECRET)

    def test_keychain_service_override(self):
        _, _, _, sp, _ = run(["me"], env={"ASANA_KEYCHAIN_SERVICE": "other"})
        self.assertIn("other", sp.call_args[0][0])

    def test_env_fallback(self):
        rc, _, _, _, uo = run(["me"], env={"ASANA_PAT": "envtok"}, keychain=kc("", 44))
        self.assertEqual(rc, 0)
        self.assertEqual(uo.call_args[0][0].get_header("Authorization"), "Bearer envtok")

    def test_missing_token_errors_without_calling_api(self):
        rc, out, err, _, uo = run(["me"], keychain=kc("", 44))
        self.assertNotEqual(rc, 0)
        self.assertIn("asana-pat", err)
        uo.assert_not_called()


class CommandTests(unittest.TestCase):
    def test_comment_uses_plain_text_field(self):
        rc, _, _, _, uo = run(["comment", "99", "hello"])
        body = json.loads(uo.call_args[0][0].data)
        self.assertEqual(rc, 0)
        self.assertEqual(body, {"data": {"text": "hello"}})
        self.assertTrue(uo.call_args[0][0].full_url.endswith("/tasks/99/stories"))

    def test_comment_stdin(self):
        with mock.patch.object(asana.sys, "stdin", io.StringIO("from stdin")):
            _, _, _, _, uo = run(["comment", "99", "-"])
        self.assertEqual(json.loads(uo.call_args[0][0].data)["data"]["text"], "from stdin")

    def test_complete(self):
        _, _, _, _, uo = run(["complete", "5"])
        r = uo.call_args[0][0]
        self.assertEqual((r.get_method(), json.loads(r.data)), ("PUT", {"data": {"completed": True}}))

    def test_create_assignee_me(self):
        _, _, _, _, uo = run(["create", "--project", "7", "--name", "N", "--assignee", "me"])
        self.assertEqual(json.loads(uo.call_args[0][0].data)["data"],
                         {"projects": ["7"], "name": "N", "assignee": "me"})

    def test_search_follows_next_page_offset(self):
        uo = mock.Mock(side_effect=[page([{"gid": "1"}], "tok A/b"), page([{"gid": "2"}], "tok2"), page([{"gid": "3"}])])
        rc, out, _, _, uo = run(["search", "--workspace", "w", "--text", "q"], urlopen=uo)
        self.assertEqual(rc, 0)
        self.assertEqual([t["gid"] for t in json.loads(out)], ["1", "2", "3"])
        urls = [c[0][0].full_url for c in uo.call_args_list]
        self.assertNotIn("offset=", urls[0])
        self.assertIn("offset=tok+A%2Fb", urls[1])
        self.assertIn("offset=tok2", urls[2])

    def test_pagination_loop_is_an_error(self):
        uo = mock.Mock(side_effect=lambda *a, **k: page([{"gid": "1"}], "same"))
        rc, _, err, _, _ = run(["search", "--workspace", "w", "--text", "q"], urlopen=uo)
        self.assertNotEqual(rc, 0)
        self.assertIn("pagination", err)

    def test_http_error_nonzero_and_no_secret(self):
        body = json.dumps({"errors": [{"message": "Not a recognized ID"}]}).encode()
        e = urllib.error.HTTPError("u", 404, "Not Found", {}, io.BytesIO(body))
        rc, _, err, _, _ = run(["get", "1"], urlopen=mock.Mock(side_effect=e))
        self.assertNotEqual(rc, 0)
        self.assertIn("404", err)
        self.assertIn("Not a recognized ID", err)
        self.assertNotIn(SECRET, err)


if __name__ == "__main__":
    unittest.main()
