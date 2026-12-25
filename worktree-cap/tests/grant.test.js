'use strict';
// Standing grant: the operator authorizes a repository once, for a bounded time, so parallel agents can each open a worktree
// (up to the cap) while earlier ones are still unlanded. Without a grant nothing changes: one-shot token, unresolved worktrees block.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const hook = path.join(__dirname, '..', 'worktree-cap.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtcap-grant-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const bare = path.join(tmp, 'origin.git');
git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
const repo = path.join(tmp, 'repo');
git(tmp, 'clone', '-q', bare, repo);
fs.writeFileSync(path.join(repo, '.reconcile-gate.json'), '{"model":"single-trunk"}\n');
git(repo, 'add', '.');
git(repo, 'commit', '-q', '-m', 'seed');
git(repo, 'push', '-q', 'origin', 'main');
git(repo, 'fetch', '-q', 'origin');
// One unlanded, dirty worktree: an agent mid-task.
const busy = path.join(repo, '.claude', 'worktrees', 'busy');
git(repo, 'worktree', 'add', '-q', '-b', 'work/issue-1-busy', busy, 'origin/main');
fs.writeFileSync(path.join(busy, 'wip.txt'), 'x\n');
git(busy, 'add', '.');
git(busy, 'commit', '-q', '-m', 'wip');
fs.writeFileSync(path.join(busy, 'more.txt'), 'y\n');

const state = path.join(tmp, 'state');
const env = { ...process.env, XDG_STATE_HOME: state, HOME: tmp };
delete env.WORKTREE_CAP;
const run = (args, input = {}) => spawnSync(process.execPath, [hook, ...args], { input: JSON.stringify(input), env, encoding: 'utf8' });
const create = name => run(['claude-worktree-create'], { session_id: 'session-abcdef12', cwd: repo, name });
const grantFiles = () => (fs.existsSync(path.join(state, 'worktree-cap')) ? fs.readdirSync(path.join(state, 'worktree-cap')) : []).filter(f => f.startsWith('grant-'));

test('the cap defaults to ten and can only be lowered', () => {
  const cap = extra => spawnSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(hook)}).CAP)`], { env: { ...env, ...extra }, encoding: 'utf8' }).stdout.trim();
  assert.equal(cap({}), '10');
  assert.equal(cap({ WORKTREE_CAP: '5' }), '5');
  assert.equal(cap({ WORKTREE_CAP: '50' }), '10');
});

test('without a grant, an unlanded worktree still blocks creation', () => {
  const r = create('second');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Unresolved worktrees block creation/);
});

test('a grant longer than 72 hours or for a non-repository is refused', () => {
  assert.notEqual(run(['grant', repo, '73']).status, 0);
  assert.notEqual(run(['grant', path.join(tmp, 'nope'), '2']).status, 0);
  assert.deepEqual(grantFiles(), []);
});

test('with a grant, worktrees open in parallel up to the cap, with no per-turn token', () => {
  const g = run(['grant', repo, '2']);
  assert.equal(g.status, 0, g.stderr);
  assert.match(g.stdout, /granted/);
  for (const n of ['second', 'third']) {
    const r = create(n);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(r.stdout.trim()), `${n} worktree exists`);
  }
  const audit = fs.readFileSync(path.join(state, 'worktree-cap', 'native-audit.jsonl'), 'utf8');
  assert.equal((audit.match(/"grant_used"/g) || []).length, 2, 'every grant use is audited');
});

test('the cap still holds under a grant', () => {
  const r = spawnSync(process.execPath, [hook, 'claude-worktree-create'], {
    input: JSON.stringify({ session_id: 'session-abcdef12', cwd: repo, name: 'fourth' }), env: { ...env, WORKTREE_CAP: '4' }, encoding: 'utf8',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cap reached \(4\/4\)/);
});

test('an expired grant is ignored and the old rules apply', () => {
  const file = path.join(state, 'worktree-cap', grantFiles()[0]);
  const grant = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...grant, expires: Date.now() - 1000 }));
  const r = create('fifth');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Unresolved worktrees block creation/);
});

test('an agent cannot grant itself: only the operator runs grant, outside the tool path', () => {
  for (const event of ['claude-pretool', 'codex']) {
    for (const command of [`node ${hook} grant ${repo} 2`, `cd / && node "${hook}" 'grant' ${repo} 2`]) {
      const r = run([event], { session_id: 'session-abcdef12', turn_id: 't1', tool_use_id: 'x1', cwd: repo, tool_name: 'Bash', tool_input: { command } });
      assert.match(r.stdout, /"permissionDecision":"deny"/, `${event}: ${command}`);
      assert.match(r.stdout, /operator/);
    }
  }
  const ok = run(['claude-pretool'], { session_id: 'session-abcdef12', tool_use_id: 'x2', cwd: repo, tool_name: 'Bash', tool_input: { command: 'grep grant README.md' } });
  assert.equal(ok.stdout, '');
});

test('a hand-written grant cannot outlast 72 hours by starting in the future, and issuing one is audited', () => {
  const file = path.join(state, 'worktree-cap', grantFiles()[0]);
  const grant = JSON.parse(fs.readFileSync(file, 'utf8'));
  const start = Date.now() + 1000 * 3600 * 1000;
  fs.writeFileSync(file, JSON.stringify({ ...grant, created: start, expires: start + 3600 * 1000 }));
  assert.match(create('sixth').stderr, /Unresolved worktrees block creation/);
  assert.match(fs.readFileSync(path.join(state, 'worktree-cap', 'native-audit.jsonl'), 'utf8'), /"grant_issued"/);
});
