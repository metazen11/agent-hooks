"""bin/local-gate: the `local-gate` commit status may be success only for a full, clean, green run on that SHA.

Ported from ude.centralize.biz tests/test_local_gate_status.py (the reference implementation). Every test runs
the real CLI against a fake `gh` on PATH and asserts what reached GitHub, not what a helper returned.
Run: bash bin/test-local-gate.sh
"""

import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

CLI = Path(__file__).resolve().parent / "local-gate"
SHA = "0123456789abcdef0123456789abcdef01234567"
_GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]
_OK = [{"context": "local-gate", "state": "success", "description": "PASS: 3 steps; 12 tests, 0 failed; evidence sha256 abc"}]


def git(repo, *args):
    return subprocess.run([*_GIT, "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()


class Base(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)

    def tearDown(self):
        self._td.cleanup()

    def evidence(self, *, tree="clean", selection="full", gates=None, verdict="PASS", junit=("1",),
                 tests=12, failures=(), sha=SHA, write_xml=True):
        gates = gates or {"lint": "PASS", "unit tests": "PASS"}
        short = sha[:12]
        rows = []
        for i, (n, r) in enumerate(gates.items()):
            j = f"{short}.{junit[0]}.xml" if (junit and n == "unit tests") else "-"
            rows.append(f"| {n} | `cmd` | {j} | {r} in 3s |")
        md = self.tmp / f"{short}.md"
        md.write_text(
            f"# local gate — {short}\n\n- sha: `{sha}`\n- branch: `b`\n- tree: {tree}\n- host: x\n"
            f"- config: .local-gate.json sha256 abc\n- selection: {selection}\n- started: t\n\n"
            "| gate | command | junit | result |\n|---|---|---|---|\n" + "\n".join(rows) +
            f"\n\n- finished: t\n- verdict: **{verdict}**\n"
        )
        if junit and write_xml:
            cases = "".join(f'<testcase classname="{c}" name="{n}"><failure message="x"/></testcase>' for c, n in failures)
            cases += '<testcase classname="t" name="ok"/>' if tests else ''
            (self.tmp / f"{short}.{junit[0]}.xml").write_text(
                f'<testsuites><testsuite name="x" tests="{tests}" failures="{len(failures)}">{cases}</testsuite></testsuites>')
        return md

    def run_cli(self, args, *, cwd=None, gh_fails=False, statuses=None):
        log = self.tmp / "gh.calls"
        (self.tmp / "status.json").write_text(json.dumps({"statuses": statuses or []}))
        gh = self.tmp / "fakebin" / "gh"
        gh.parent.mkdir(exist_ok=True)
        gh.write_text(textwrap.dedent(f"""\
            #!{sys.executable}
            import json, sys
            if sys.argv[-1].endswith("/status"):
                print(open({str(self.tmp / "status.json")!r}).read()); sys.exit(0)
            with open({str(log)!r}, "a") as f:
                f.write(json.dumps(sys.argv[1:]) + "\\n")
            sys.exit({int(gh_fails)})
            """))
        gh.chmod(0o755)
        env = {**os.environ, "PATH": f"{gh.parent}:{os.environ['PATH']}"}
        r = subprocess.run([sys.executable, str(CLI), *args], env=env, cwd=cwd, capture_output=True, text=True)
        calls = [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []
        return r, calls

    @staticmethod
    def field(call, key):
        return next(call[i + 1].split("=", 1)[1] for i, a in enumerate(call)
                    if a == "-f" and call[i + 1].startswith(f"{key}="))

    def repo(self, config=None, ignore=True):
        repo = self.tmp / "repo"
        repo.mkdir()
        git(repo, "init", "-q")
        (repo / "f").write_text("1\n")
        if ignore:
            (repo / ".gitignore").write_text(".local-gate/\n")
        if config is not None:
            (repo / ".local-gate.json").write_text(json.dumps(config))
        git(repo, "add", "-A")
        git(repo, "commit", "-qm", "a")
        return repo, git(repo, "rev-parse", "HEAD")


class Judge(Base):
    def test_clean_pass_posts_success_on_the_evidence_sha(self):
        r, calls = self.run_cli(["post", str(self.evidence())])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(calls), 1)
        self.assertIn(f"repos/{{owner}}/{{repo}}/statuses/{SHA}", calls[0])
        self.assertEqual(self.field(calls[0], "state"), "success")
        self.assertEqual(self.field(calls[0], "context"), "local-gate")
        self.assertIn("12 tests", self.field(calls[0], "description"))
        self.assertLessEqual(len(self.field(calls[0], "description")), 140)

    def test_a_failed_gate_posts_failure_and_exits_1(self):
        md = self.evidence(gates={"lint": "FAIL (exit 1)", "unit tests": "PASS"}, verdict="FAIL")
        r, calls = self.run_cli(["post", str(md)])
        self.assertEqual(r.returncode, 1)
        self.assertEqual([self.field(c, "state") for c in calls], ["failure"])

    def test_evidence_that_does_not_prove_the_commit_is_refused_and_nothing_posted(self):
        cases = {
            "dirty": {"tree": "DIRTY (3 paths) — evidence covers the tree, not the commit"},
            "fast": {"selection": "--fast (skipped: unit tests)"},
            "declared junit missing": {"write_xml": False},
            "short sha": {"sha": "0123456789ab"},
        }
        for why, kw in cases.items():
            with self.subTest(why):
                for p in self.tmp.glob("*.xml"):
                    p.unlink()
                r, calls = self.run_cli(["post", str(self.evidence(**kw))])
                self.assertEqual(r.returncode, 2, f"{why}: {r.stderr}")
                self.assertIn("local-gate status refused", r.stderr)
                self.assertEqual(calls, [], f"{why}: refused evidence must not reach GitHub")

    def test_a_run_with_no_gates_is_refused(self):
        md = self.evidence()
        md.write_text("\n".join(x for x in md.read_text().splitlines() if not x.startswith("| ") or "gate |" in x or "---" in x))
        r, calls = self.run_cli(["post", str(md)])
        self.assertEqual((r.returncode, calls), (2, []), r.stderr)
        self.assertIn("no gate", r.stderr)

    def test_a_junit_step_that_examined_no_tests_is_refused(self):
        r, calls = self.run_cli(["post", str(self.evidence(tests=0))])
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn("examined no tests", r.stderr)

    def test_a_pass_verdict_over_a_failing_testcase_is_failure(self):
        r, calls = self.run_cli(["post", str(self.evidence(failures=(("t", "x"),)))])
        self.assertEqual(r.returncode, 1)
        self.assertEqual([self.field(c, "state") for c in calls], ["failure"])

    def test_suite_level_failure_counts_are_honoured(self):
        md = self.evidence()
        (self.tmp / f"{SHA[:12]}.1.xml").write_text('<testsuite tests="5" failures="0" errors="2"><testcase name="a"/></testsuite>')
        r, calls = self.run_cli(["post", str(md)])
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertEqual([self.field(c, "state") for c in calls], ["failure"])

    def test_malformed_junit_from_a_red_step_posts_failure_from_a_green_step_is_refused(self):
        for result, rc, states in (("FAIL (exit 1)", 1, ["failure"]), ("PASS", 2, [])):
            with self.subTest(result=result):
                (self.tmp / "gh.calls").unlink(missing_ok=True)
                md = self.evidence(gates={"unit tests": result}, verdict="FAIL" if rc == 1 else "PASS")
                (self.tmp / f"{SHA[:12]}.1.xml").write_text("<testsuite tests=")
                r, calls = self.run_cli(["post", str(md)])
                self.assertEqual(r.returncode, rc, r.stderr)
                self.assertEqual([self.field(c, "state") for c in calls], states)

    def test_testcases_directly_under_testsuites_are_counted(self):
        # node --test-reporter=junit writes <testsuites><testcase/>... with no <testsuite> wrapper
        md = self.evidence()
        (self.tmp / f"{SHA[:12]}.1.xml").write_text('<testsuites><testcase name="a"/><testcase name="b"/></testsuites>')
        r, calls = self.run_cli(["post", str(md)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("2 tests", self.field(calls[0], "description"))
        (self.tmp / f"{SHA[:12]}.1.xml").write_text('<testsuites><testcase name="a"><failure/></testcase></testsuites>')
        r, calls = self.run_cli(["post", str(md)])
        self.assertEqual((r.returncode, self.field(calls[-1], "state")), (1, "failure"))

    def test_steps_without_junit_can_pass_and_say_so(self):
        r, calls = self.run_cli(["post", str(self.evidence(junit=()))])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("no junit", self.field(calls[0], "description"))

    def test_a_github_error_is_loud_and_nonzero(self):
        r, calls = self.run_cli(["post", str(self.evidence())], gh_fails=True)
        self.assertEqual((r.returncode, len(calls)), (1, 1))
        self.assertIn("local-gate post", r.stderr)


class FromGate(Base):
    def test_posts_when_head_and_tree_unchanged(self):
        repo, head = self.repo()
        r, calls = self.run_cli(["post", "--from-gate", str(self.evidence(sha=head))], cwd=repo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([self.field(c, "state") for c in calls], ["success"])

    def test_refuses_when_head_moved(self):
        repo, head = self.repo()
        md = self.evidence(sha=head)
        git(repo, "commit", "-q", "--allow-empty", "-m", "b")
        r, calls = self.run_cli(["post", "--from-gate", str(md)], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn("HEAD moved", r.stderr)

    def test_refuses_when_tree_changed(self):
        repo, head = self.repo()
        md = self.evidence(sha=head)
        (repo / "f").write_text("2\n")
        r, calls = self.run_cli(["post", "--from-gate", str(md)], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn("tree changed", r.stderr)


class Carry(Base):
    def test_reposts_source_success_on_same_tree_commit(self):
        repo, src = self.repo()
        dst = git(repo, "commit-tree", f"{src}^{{tree}}", "-p", src, "-m", "promotion")
        r, calls = self.run_cli(["carry", src, dst], cwd=repo, statuses=_OK)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"repos/{{owner}}/{{repo}}/statuses/{dst}", calls[0])
        desc = self.field(calls[0], "description")
        self.assertIn(src[:12], desc)
        self.assertLessEqual(len(desc), 140)

    def test_refuses_a_different_tree(self):
        repo, src = self.repo()
        (repo / "f").write_text("2\n")
        git(repo, "commit", "-qam", "b")
        r, calls = self.run_cli(["carry", src, "HEAD"], cwd=repo, statuses=_OK)
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn("does not have", r.stderr)

    def test_refuses_a_source_without_success(self):
        repo, src = self.repo()
        dst = git(repo, "commit-tree", f"{src}^{{tree}}", "-p", src, "-m", "p")
        for st in ([], [{"context": "local-gate", "state": "failure"}], [{"context": "ci", "state": "success"}]):
            with self.subTest(st=st):
                r, calls = self.run_cli(["carry", src, dst], cwd=repo, statuses=st)
                self.assertEqual((r.returncode, calls), (2, []))
                self.assertIn("no 'local-gate' success", r.stderr)


class Run(Base):
    """`local-gate run` end to end: real steps in a real repo, the post judged from the evidence it wrote."""

    JUNIT_STEP = {"name": "unit tests", "junit": True,
                  "cmd": "printf '<testsuite tests=\"2\"><testcase classname=\"a\" name=\"b\"/></testsuite>' > \"$LOCAL_GATE_JUNIT\""}

    def test_green_steps_post_success_and_write_evidence(self):
        repo, head = self.repo({"steps": [{"name": "lint", "cmd": "true"}, self.JUNIT_STEP]})
        r, calls = self.run_cli(["run"], cwd=repo)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual([self.field(c, "state") for c in calls], ["success"])
        self.assertIn(f"statuses/{head}", calls[0][3])
        self.assertIn("2 tests", self.field(calls[0], "description"))
        self.assertTrue((repo / ".local-gate" / f"{head[:12]}.md").is_file())

    def test_a_red_step_posts_failure_and_later_steps_still_run(self):
        repo, _ = self.repo({"steps": [{"name": "lint", "cmd": "exit 3"}, {"name": "b", "cmd": "touch .local-gate/ran"}]})
        r, calls = self.run_cli(["run"], cwd=repo)
        self.assertEqual(r.returncode, 1)
        self.assertEqual([self.field(c, "state") for c in calls], ["failure"])
        self.assertTrue((repo / ".local-gate" / "ran").exists())

    def test_fast_skips_slow_steps_and_is_never_success(self):
        repo, _ = self.repo({"steps": [{"name": "lint", "cmd": "true"}, {"name": "e2e", "cmd": "exit 1", "slow": True}]})
        r, calls = self.run_cli(["run", "--fast"], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []), r.stderr)

    def test_a_dirty_tree_is_never_success(self):
        repo, _ = self.repo({"steps": [{"name": "lint", "cmd": "true"}]})
        (repo / "f").write_text("dirty\n")
        r, calls = self.run_cli(["run"], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []))

    def test_a_step_that_edits_the_tree_is_refused(self):
        repo, _ = self.repo({"steps": [{"name": "fmt", "cmd": "echo x >> f"}]})
        r, calls = self.run_cli(["run"], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn("tree changed", r.stderr)

    def test_unignored_evidence_dir_is_a_usage_error(self):
        repo, _ = self.repo({"steps": [{"name": "lint", "cmd": "true"}]}, ignore=False)
        r, calls = self.run_cli(["run"], cwd=repo)
        self.assertEqual((r.returncode, calls), (2, []))
        self.assertIn(".gitignore", r.stderr)

    def test_bad_config_is_a_usage_error(self):
        for cfg in ({"steps": []}, {"steps": [{"name": "x"}]}, {}):
            with self.subTest(cfg=cfg):
                (self.tmp / "repo").exists() and subprocess.run(["rm", "-rf", str(self.tmp / "repo")])
                repo, _ = self.repo(cfg)
                r, calls = self.run_cli(["run"], cwd=repo)
                self.assertEqual((r.returncode, calls), (2, []), r.stderr)

    def test_post_without_args_uses_heads_evidence(self):
        repo, head = self.repo({"steps": [{"name": "lint", "cmd": "true"}]})
        self.run_cli(["run"], cwd=repo)
        r, calls = self.run_cli(["post"], cwd=repo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"statuses/{head}", calls[-1][3])


if __name__ == "__main__":
    unittest.main()
