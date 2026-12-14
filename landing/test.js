'use strict';
// Tests for landing/: squash-aware unlanded report + post-merge cleanup. Run: node test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scan, format } = require('./landing-report.js');
const { cleanup, parseArgs } = require('./post-merge-cleanup.js');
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
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nprintf "%s" "$FAKE_PR_JSON"\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

// ── fixture: bare origin + primary + worktrees ───────────────
const origin = path.join(tmp, 'origin.git');
const primary = path.join(tmp, 'primary');
git(tmp, 'init', '-q', '--bare', '--initial-branch=main', origin);
git(tmp, 'init', '-q', '--initial-branch=main', primary);
write(primary, 'seed.txt', 'seed\n');
git(primary, 'add', '.'); git(primary, 'commit', '-qm', 'seed');
git(primary, 'remote', 'add', 'origin', 'https://github.com/test/repo.git');
git(primary, 'config', `url.${origin}.insteadOf`, 'https://github.com/test/repo.git');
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

// 2. cleanup guards. The PR record comes from GitHub and is untrusted: bind it to this repo, a same-repo head, the merged commit.
const sqSha = git(primary, 'rev-parse', 'work/squashed');
const pr = (o = {}) => { process.env.FAKE_PR_JSON = JSON.stringify({ state: 'MERGED', headRefName: 'work/squashed', headRefOid: sqSha,
  isCrossRepository: false, baseRefName: 'main', url: 'https://github.com/test/repo/pull/1', ...o }); };
const refuses = (re, o, label) => {
  pr(o);
  const r = cleanup({ pr: 1, cwd: primary });
  assert.equal(r.ok, false, label); assert.match(r.error, re, label);
  assert.ok(fs.existsSync(sq) && git(primary, 'branch', '--list', 'work/squashed') !== '', `${label}: nothing removed`);
};
refuses(/not MERGED/, { state: 'OPEN' }, 'open PR');
refuses(/cross-repository/, { isCrossRepository: true }, 'fork PR');
refuses(/does not match origin/, { url: 'https://github.com/evil/other/pull/1' }, 'other repo');
for (const b of ['main', 'dev', 'master', 'staging']) refuses(/trunk/, { headRefName: b }, `trunk branch ${b}`);
refuses(/trunk/, { baseRefName: 'work/squashed' }, 'head equals base');
refuses(/not the merged head/, { headRefOid: 'a'.repeat(40) }, 'local tip != merged head');
pr();
let r = cleanup({ pr: 1, repo: 'evil/other', cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /--repo .* does not match origin/, 'untrusted -R is compared to origin');
// pre-existing backup tag at a different commit: refuse
git(primary, 'tag', 'backup/work/squashed-final', 'HEAD');
refuses(/already exists at a different commit/, {}, 'stale backup tag');
git(primary, 'tag', '-d', 'backup/work/squashed-final');

// 3. refuses real uncommitted work, tolerates tool scratch
write(sq, 'wip.txt', 'precious\n');
pr();
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /wip\.txt/, 'prints the offending file');
assert.ok(fs.existsSync(sq), 'dirty worktree kept');
fs.unlinkSync(path.join(sq, 'wip.txt'));
fs.mkdirSync(path.join(sq, '.playwright-mcp'));
write(path.join(sq, '.playwright-mcp'), 'shot.png', 'x');
// tracked project config under .claude/ is real work, not scratch
fs.mkdirSync(path.join(sq, '.claude'));
write(path.join(sq, '.claude'), 'settings.json', '{}');
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /\.claude\/settings\.json/, '.claude/settings.json is not scratch');
fs.unlinkSync(path.join(sq, '.claude', 'settings.json')); fs.rmdirSync(path.join(sq, '.claude'));

// tracked edit inside a scratch-named dir is real work (scratch list excuses untracked only)
fs.mkdirSync(path.join(sq, '.claude', 'worktrees'), { recursive: true });
write(path.join(sq, '.claude', 'worktrees'), 'tracked.txt', 'v1\n');
git(sq, 'add', '-f', '.claude/worktrees/tracked.txt'); git(sq, 'commit', '-qm', 'track scratch-named file');
const sqSha2 = git(sq, 'rev-parse', 'HEAD');
write(path.join(sq, '.claude', 'worktrees'), 'tracked.txt', 'v2 edited\n');
// (branch tip moved: use matching merged head)
pr({ headRefOid: sqSha2 });
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /tracked\.txt/, 'tracked edit under scratch-named dir blocks');
git(sq, 'checkout', '-q', '--', '.claude/worktrees/tracked.txt');
// ignored file outside scratch blocks and is printed; ignored file inside scratch does not
write(sq, '.gitignore', 'secret.env\n'); git(sq, 'add', '.gitignore'); git(sq, 'commit', '-qm', 'ignore');
const sqSha3 = git(sq, 'rev-parse', 'HEAD'); pr({ headRefOid: sqSha3 });
write(sq, 'secret.env', 'KEEP=me\n');
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /secret\.env/, 'ignored non-scratch file blocks and is printed');
fs.unlinkSync(path.join(sq, 'secret.env'));

// 3b. refuses to remove the checkout it is run from
r = cleanup({ pr: 1, cwd: sq });
assert.equal(r.ok, false); assert.match(r.error, /primary checkout/);

// 4. dry run changes nothing; real run tags, removes worktree + branch + remote
git(primary, 'push', '-q', 'origin', 'work/squashed');
pr({ headRefOid: sqSha3 });
r = cleanup({ pr: 1, cwd: primary, dryRun: true });
assert.equal(r.ok, true, r.error); assert.ok(fs.existsSync(sq));
r = cleanup({ pr: 1, cwd: primary });
assert.equal(r.ok, true, r.error);
assert.ok(!fs.existsSync(sq), 'worktree removed');
assert.equal(git(primary, 'branch', '--list', 'work/squashed'), '', 'local branch deleted');
assert.equal(git(primary, 'rev-parse', 'refs/tags/backup/work/squashed-final'), sqSha3, 'backup tag at branch head');
assert.equal(git(primary, 'ls-remote', '--heads', 'origin', 'work/squashed'), '', 'remote branch deleted');
assert.equal(cleanup({ pr: 1, cwd: primary }).ok, true, 'idempotent');
assert.deepEqual(scan(primary).prunable, []);

// 4b. remote-only branch: backed up (tag at merged head) before the leased delete; stale remote tip refused
const ro = 'work/remote-only';
git(primary, 'checkout', '-q', '-b', ro, 'origin/main'); write(primary, 'ro.txt', 'r\n'); git(primary, 'add', '.'); git(primary, 'commit', '-qm', 'ro');
const roSha = git(primary, 'rev-parse', 'HEAD');
git(primary, 'push', '-q', 'origin', ro); git(primary, 'checkout', '-q', 'main'); git(primary, 'branch', '-D', ro);
pr({ headRefName: ro, headRefOid: 'b'.repeat(40) });
r = cleanup({ pr: 2, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /origin\/work\/remote-only .* not the merged head/, 'remote tip must equal merged head');
pr({ headRefName: ro, headRefOid: roSha });
r = cleanup({ pr: 2, cwd: primary });
assert.equal(r.ok, true, r.error);
assert.equal(git(primary, 'rev-parse', `refs/tags/backup/${ro}-final`), roSha, 'remote-only head backed up before delete');
assert.equal(git(primary, 'ls-remote', '--heads', 'origin', ro), '', 'remote-only branch deleted');
// ls-remote failure is an error, not "branch absent"
fs.renameSync(origin, `${origin}.down`);
pr({ headRefName: 'work/ghost', headRefOid: roSha });
r = cleanup({ pr: 3, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /ls-remote failed/);
fs.renameSync(`${origin}.down`, origin);

// 4c. nested worktree under a scratch-named path must block plain removal (it is real work, not scratch)
const nest = addWt('nest');
git(nest, 'commit', '--allow-empty', '-qm', 'n');
const nestSha = git(nest, 'rev-parse', 'HEAD');
fs.mkdirSync(path.join(nest, '.claude'), { recursive: true });
git(primary, 'worktree', 'add', '-q', '-b', 'work/inner', path.join(nest, '.claude', 'worktrees', 'inner'), 'origin/main');
pr({ headRefName: 'work/nest', headRefOid: nestSha });
r = cleanup({ pr: 4, cwd: primary });
assert.equal(r.ok, false, 'nested worktree blocks'); assert.match(r.error, /inner/);
assert.ok(fs.existsSync(path.join(nest, '.claude', 'worktrees', 'inner', '.git')), 'nested worktree untouched');
assert.ok(git(primary, 'branch', '--list', 'work/nest') !== '', 'branch kept');
git(primary, 'worktree', 'remove', '--force', path.join(nest, '.claude', 'worktrees', 'inner'));
// scratch-only (untracked + ignored scratch) is cleared and then removed with a PLAIN remove
fs.mkdirSync(path.join(nest, '.playwright-mcp')); write(path.join(nest, '.playwright-mcp'), 'a.png', 'x');
r = cleanup({ pr: 4, cwd: primary });
assert.equal(r.ok, true, r.error); assert.ok(!fs.existsSync(nest), 'scratch-only worktree removed');

// 4d. nested worktree inside an IGNORED scratch dir (.playwright-mcp/inner) blocks; nothing deleted
const nest2 = addWt('nest2');
git(nest2, 'commit', '--allow-empty', '-qm', 'n2');
const nest2Sha = git(nest2, 'rev-parse', 'HEAD');
fs.mkdirSync(path.join(nest2, '.playwright-mcp'));
write(nest2, '.gitignore', '.playwright-mcp/\n'); git(nest2, 'add', '.gitignore'); git(nest2, 'commit', '-qm', 'ignore');
const nest2Tip = git(nest2, 'rev-parse', 'HEAD');
git(primary, 'worktree', 'add', '-q', '-b', 'work/inner2', path.join(nest2, '.playwright-mcp', 'inner'), 'origin/main');
pr({ headRefName: 'work/nest2', headRefOid: nest2Tip });
r = cleanup({ pr: 5, cwd: primary });
assert.equal(r.ok, false, 'nested worktree in ignored scratch blocks');
assert.ok(fs.existsSync(path.join(nest2, '.playwright-mcp', 'inner', '.git')), 'nested worktree untouched');
git(primary, 'worktree', 'remove', '--force', path.join(nest2, '.playwright-mcp', 'inner'));

// 4e. local branch delete is conditional on the verified tip: a tip that moves mid-cleanup is kept
const realGitBin = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
const shim = path.join(tmp, 'shim'); fs.mkdirSync(shim);
fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-D" ] || [ "$a" = "-d" ]; then ${realGitBin} -C ${primary} update-ref refs/heads/work/nest2 ${nest2Sha}; fi; done\nexec ${realGitBin} "$@"\n`, { mode: 0o755 });
const savedPath = process.env.PATH; process.env.PATH = `${shim}${path.delimiter}${savedPath}`;
r = cleanup({ pr: 5, cwd: primary });
process.env.PATH = savedPath;
assert.equal(r.ok, false); assert.match(r.error, /branch delete failed/);
assert.equal(git(primary, 'rev-parse', 'work/nest2'), nest2Sha, 'moved tip is NOT deleted');

// 4f. report is READ-ONLY (SessionStart): a stale registration (dir deleted by hand) is listed as stale, never "unlanded +?", never pruned
const regs = () => git(primary, 'worktree', 'list', '--porcelain');
const stale = addWt('stale'); fs.rmSync(stale, { recursive: true });
const sc = scan(primary);
assert.deepEqual(sc.stale, [stale], 'scan reports the stale registration');
assert.ok(!sc.unlanded.some(w => w.path === stale), 'stale registration is not "unlanded +?"');
assert.match(format(sc), /stale .*stale.*post-merge-cleanup/);
assert.ok(regs().includes(stale), 'scan did not prune (advisory hook stays read-only)');
git(primary, 'worktree', 'prune');
assert.deepEqual(scan(primary).stale, [], 'nothing stale after an explicit prune');

// 4f1. a LOCKED registration whose dir is gone: git never marks it prunable, but it is still stale (listed, never pruned)
const lockedGone = addWt('locked-gone'); git(primary, 'worktree', 'lock', lockedGone); fs.rmSync(lockedGone, { recursive: true });
const scl = scan(primary);
assert.deepEqual(scl.stale, [lockedGone], 'locked missing registration is reported as stale');
assert.ok(!scl.unlanded.some(w => w.path === lockedGone), 'locked missing registration is not "unlanded +?"');
git(primary, 'worktree', 'unlock', lockedGone); git(primary, 'worktree', 'prune');

const stale2 = addWt('stale2'); fs.rmSync(stale2, { recursive: true });
git(primary, 'branch', 'work/pr-x', 'origin/main');
pr({ headRefName: 'work/pr-x', headRefOid: git(primary, 'rev-parse', 'work/pr-x') });
r = cleanup({ pr: 6, cwd: primary, dryRun: true });
assert.equal(r.ok, true, r.error); assert.ok(r.steps.some(x => x.includes(stale2) && /prune/.test(x)), 'dry run reports the prune');
assert.ok(regs().includes(stale2), 'dry run does not prune');
r = cleanup({ pr: 6, cwd: primary });
assert.equal(r.ok, true, r.error); assert.ok(r.steps.some(x => x.includes(stale2) && /prune/.test(x)), 'cleanup reports what it pruned');
assert.ok(!regs().includes(stale2), 'cleanup pruned the stale registration');

// 4f2. a PR that fails the repo guard must not prune anything
const stale3 = addWt('stale3'); fs.rmSync(stale3, { recursive: true });
pr({ headRefName: 'work/pr-x', url: 'https://github.com/evil/other/pull/1' });
r = cleanup({ pr: 6, cwd: primary });
assert.equal(r.ok, false); assert.ok(regs().includes(stale3), 'guard failure left registrations alone');
git(primary, 'worktree', 'prune');

// 4f3. a refusal AFTER the repo guards (conflicting backup tag) must not have pruned either
git(primary, 'branch', 'work/pr-y', 'origin/main');
git(primary, 'tag', 'backup/work/pr-y-final', sqSha);
const stale5 = addWt('stale5'); fs.rmSync(stale5, { recursive: true });
pr({ headRefName: 'work/pr-y', headRefOid: git(primary, 'rev-parse', 'work/pr-y') });
r = cleanup({ pr: 8, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /already exists at a different commit/);
assert.ok(regs().includes(stale5), 'late refusal left registrations alone');
git(primary, 'tag', '-d', 'backup/work/pr-y-final'); git(primary, 'branch', '-D', 'work/pr-y'); git(primary, 'worktree', 'prune');

// 4g. the PR branch checked out in MORE THAN ONE worktree (git needs --force for this): refuse, remove nothing
const dup = addWt('dup');
const dup2 = path.join(wtDir, 'dup2');
git(primary, 'worktree', 'add', '-q', '--force', dup2, 'work/dup');
pr({ headRefName: 'work/dup', headRefOid: git(primary, 'rev-parse', 'work/dup') });
r = cleanup({ pr: 7, cwd: primary });
assert.equal(r.ok, false); assert.match(r.error, /more than one worktree/);
assert.ok(fs.existsSync(dup) && fs.existsSync(dup2), 'both worktrees untouched');
assert.ok(git(primary, 'branch', '--list', 'work/dup') !== '', 'branch kept');

// 5. strict argv: exactly one <number|url> + known flags
assert.deepEqual(parseArgs(['42']), { dryRun: false, repo: undefined, pr: '42' });
assert.deepEqual(parseArgs(['--dry-run', '--repo', 'o/r', 'https://github.com/o/r/pull/7']), { dryRun: true, repo: 'o/r', pr: 'https://github.com/o/r/pull/7' });
for (const bad of [[], ['1', '2'], ['--squash', '1'], ['--repo'], ['--repo', 'nope', '1'], ['feature-branch'], ['--match-head-commit', 'abc', '1']]) assert.equal(parseArgs(bad), null, bad.join(' '));

for (const p of ['.playwright-mcp/a.png', '.git-scratch-x', '.remember/m', '.claude/worktrees/s.json']) assert.ok(isToolScratch(p), p);
for (const p of ['.claude/settings.json', 'src/.claude/x', 'playwright-mcp/a', 'a.txt', '.git-scratchy']) assert.ok(!isToolScratch(p), p);

console.log('landing tests passed');
