'use strict';
// agent-hooks#78: lock must never outlive its command, and must target the repo the command acts on.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const hook = path.join(__dirname, '..', 'worktree-cap.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtcap-lock-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const origin = path.join(tmp, 'origin');
fs.mkdirSync(origin);
git(origin, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(origin, '.reconcile-gate.json'), '{"model":"single-trunk"}');
git(origin, 'add', '.');
git(origin, 'commit', '-q', '-m', 'i');
const meta = path.join(tmp, 'meta');
git(tmp, 'clone', '-q', origin, meta);
const sub = path.join(meta, 'sub');
git(tmp, 'clone', '-q', origin, sub);
const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, 'state') };
const SESS = 'session-abcdef12';

const run = (event, input) => spawnSync(process.execPath, [hook, event], { input: JSON.stringify({ session_id: SESS, ...input }), env, encoding: 'utf8' });
const denied = r => {
  try {
    const o = JSON.parse(r.stdout).hookSpecificOutput;
    if (o.permissionDecision === 'deny' && process.env.DBG) console.error(o.permissionDecisionReason);
    return o.permissionDecision === 'deny';
  } catch { return false; }
};
const authorize = cwd => run('claude-user-prompt', { cwd, prompt: 'I authorize creating a worktree for this task.' });
const pre = (cwd, command, id) => run('claude-pretool', { cwd, tool_use_id: id, tool_name: 'Bash', tool_input: { command } });
const post = (cwd, command, id) => run('claude-post-tool', { cwd, tool_use_id: id, tool_name: 'Bash', tool_input: { command } });
const lock = repo => path.join(repo, '.git', 'worktree-cap.lock');

test('multi-add deny leaves no lock', () => {
  authorize(meta);
  assert.equal(denied(pre(meta, 'git worktree add ../a && git worktree add ../b', 'tu-multi')), true);
  assert.equal(fs.existsSync(lock(meta)), false);
});

test('cd <dir> && git worktree add locks the target repo, and post releases the same one', () => {
  const cmd = 'cd sub && git worktree add ../x';
  authorize(sub);
  assert.equal(denied(pre(meta, cmd, 'tu-cd')), false);
  assert.equal(fs.existsSync(lock(sub)), true, 'lock lands in the target repo');
  assert.equal(fs.existsSync(lock(meta)), false, 'meta repo is not locked');
  // PostToolUse may report the shell cwd AFTER the cd: release must still hit the locked repo.
  post(sub, cmd, 'tu-cd');
  assert.equal(fs.existsSync(lock(sub)), false, 'lock released');
});

test('orphan lock whose owner tool_use has a tool_result in the transcript is recovered', () => {
  const cmd = 'git -C sub worktree add ../y';
  authorize(sub);
  assert.equal(denied(pre(meta, cmd, 'tu-orphan')), false); // owner; PostToolUse never runs (another hook denied it)
  assert.equal(fs.existsSync(lock(sub)), true);
  const transcript = path.join(tmp, 't.jsonl');
  fs.writeFileSync(transcript, '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-orphan"}]}}\n');
  authorize(sub);
  const blocked = run('claude-pretool', { cwd: meta, tool_use_id: 'tu-next', transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } });
  assert.equal(denied(blocked), true, 'no tool_result yet: owner may still be running');
  fs.appendFileSync(transcript, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-orphan"}]}}\n');
  authorize(sub);
  const ok = run('claude-pretool', { cwd: meta, tool_use_id: 'tu-next', transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } });
  assert.equal(denied(ok), false, 'finished owner cleared');
});
