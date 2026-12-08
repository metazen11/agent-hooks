'use strict';
// Tests for landing/: squash-aware unlanded report + post-merge cleanup. Run: node test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scan, format } = require('./landing-report.js');
const { cleanup, prFromCommand } = require('./post-merge-cleanup.js');
const { isToolScratch } = require('../lib/tool-scratch.js');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-test-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (dir, f, c) => fs.writeFileSync(path.join(dir, f), c);

// Fake `gh`: `pr view <n>` answers from $FAKE_PR_STATE / $FAKE_PR_BRANCH.
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "{\\"state\\":\\"$FAKE_PR_STATE\\",\\"headRefName\\":\\"$FAKE_PR_BRANCH\\"}"\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

// ── fixture: bare origin + primary + worktrees ───────────────
const origin = path.join(tmp, 'origin.git');
const primary = path.join(tmp, 'primary');
git(tmp, 'init', '-q', '--bare', '--initial-branch=main', origin);
git(tmp, 'init', '-q', '--initial-branch=main', primary);
write(primary, 'seed.txt', 'seed\n');
git(primary, 'add', '.'); git(primary, 'commit', '-qm', 'seed');
git(primary, 'remote', 'add', 'origin', origin);
git(primary, 'push', '-q', '-u', 'origin', 'main');
const wtDir = path.join(primary, '.claude', 'worktrees');
fs.mkdirSync(wtDir, { recursive: true });
const addWt = n => { git(primary, 'worktree', 'add', '-q', '-b', `work/${n}`, path.join(wtDir, n), 'origin/main'); return path.join(wtDir, n); };

// squashed: two commits on the branch, landed on trunk as ONE different commit; then trunk moves on elsewhere.
const sq = addWt('squashed');
write(sq, 'a.txt', '1\n'); git(sq, 'add', '.'); git(sq, 'commit', '-qm', 'a1');
write(sq, 'a.txt', '1\n2\n'); write(sq, 'b.txt', 'b\n'); git(sq, 'add', '.'); git(sq, 'commit', '-qm', 'a2');
// unmerged: real work not on trunk
const um = addWt('unmerged');
write(um, 'c.txt', 'c\n'); git(um, 'add', '.'); git(um, 'commit', '-qm', 'c');
// land `squashed` on trunk as separate commits (not patch-identical to the branch's single diff)
write(primary, 'a.txt', '1\n2\n'); git(primary, 'add', '.'); git(primary, 'commit', '-qm', 'trunk: a');
write(primary, 'b.txt', 'b\n'); git(primary, 'add', '.'); git(primary, 'commit', '-qm', 'trunk: b');
git(primary, 'push', '-q', 'origin', 'main');
git(primary, 'fetch', '-q', 'origin');
git(primary, 'remote', 'set-head', 'origin', 'main');

// 1. report
const s = scan(primary);
assert.deepEqual(s.unlanded.map(w => w.branch), ['work/unmerged'], 'only genuinely unmerged work is unlanded');
assert.deepEqual(s.prunable.map(w => w.branch), ['work/squashed'], 'squash-landed worktree is prunable');
const text = format(s);
assert.match(text, /unlanded .*unmerged.*\+1 commits/);
assert.match(text, /prunable .*squashed.*squash-landed/);

// 2. cleanup refuses an unmerged PR
process.env.FAKE_PR_BRANCH = 'work/squashed';
process.env.FAKE_PR_STATE = 'OPEN';
let r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /not MERGED/);
assert.ok(fs.existsSync(sq), 'OPEN PR: worktree untouched');

// 3. cleanup refuses real uncommitted work, tolerates tool scratch
process.env.FAKE_PR_STATE = 'MERGED';
write(sq, 'wip.txt', 'precious\n');
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /wip\.txt/, 'prints the offending file');
assert.ok(fs.existsSync(sq), 'dirty worktree kept');
fs.unlinkSync(path.join(sq, 'wip.txt'));
fs.mkdirSync(path.join(sq, '.playwright-mcp'));
write(path.join(sq, '.playwright-mcp'), 'shot.png', 'x');

// 3b. refuses to remove the checkout it is run from
r = cleanup({ pr: 1, cwd: sq });
assert.equal(r.ok, false); assert.match(r.error, /primary checkout/);

// 4. dry run changes nothing; real run tags, removes worktree + branch + remote
git(primary, 'push', '-q', 'origin', 'work/squashed');
r = cleanup({ pr: 1, cwd: primary, dryRun: true });
assert.equal(r.ok, true); assert.ok(fs.existsSync(sq));
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, true, r.error);
assert.ok(!fs.existsSync(sq), 'worktree removed');
assert.equal(git(primary, 'branch', '--list', 'work/squashed'), '', 'local branch deleted');
assert.ok(git(primary, 'rev-parse', '--verify', 'refs/tags/backup/work/squashed-final'), 'backup tag kept at branch head');
assert.equal(git(primary, 'ls-remote', '--heads', 'origin', 'work/squashed'), '', 'remote branch deleted');
// idempotent: second run is a clean no-op
assert.equal(cleanup({ pr: 1, cwd: primary }).ok, true);
// report no longer lists it
assert.deepEqual(scan(primary).prunable, []);

// 5. hook command parsing + scratch list
assert.deepEqual(prFromCommand('gh pr merge 42 --squash'), { repo: undefined, pr: '42' });
assert.deepEqual(prFromCommand('cd x && gh -R o/r pr merge --squash 7 --match-head-commit abc'), { repo: 'o/r', pr: '7' });
assert.equal(prFromCommand('gh pr merge --squash'), null, 'bare merge (current branch) is not parsed');
assert.equal(prFromCommand('gh pr view 42'), null);
for (const p of ['.playwright-mcp/a.png', '.git-scratch-x', '.remember/m', '.claude/s.json']) assert.ok(isToolScratch(p), p);
for (const p of ['src/.claude/x', 'playwright-mcp/a', 'a.txt', '.git-scratchy']) assert.ok(!isToolScratch(p), p);

console.log('landing tests passed');
