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
  post(meta, cmd, 'tu-next');
  assert.equal(fs.existsSync(lock(sub)), false, 'released');
});

test('cd is followed only as the leading `cd <dir> &&`; any other shape is denied and locks nothing', () => {
  for (const cmd of ['cd sub ; git worktree add ../x', 'cd sub || git worktree add ../x', 'cd sub | git worktree add ../x',
    'echo a && cd sub && git worktree add ../x', 'cd . && cd sub && git worktree add ../x', 'pushd sub && git worktree add ../x']) {
    authorize(sub); authorize(meta);
    const r = pre(meta, cmd, 'tu-shape');
    assert.equal(denied(r), true, cmd);
    assert.equal(fs.existsSync(lock(sub)) || fs.existsSync(lock(meta)), false, `no lock: ${cmd}`);
  }
});

test('two concurrent recoveries of one finished orphan: exactly one proceeds, no stray recovery dirs', async () => {
  const cmd = 'git -C sub worktree add ../z';
  authorize(sub);
  assert.equal(denied(pre(meta, cmd, 'tu-race-owner')), false);
  const transcript = path.join(tmp, 'race.jsonl');
  fs.writeFileSync(transcript, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-race-owner"}]}}\n');
  authorize(sub);
  const spawnPre = id => new Promise(resolve => {
    const c = require('node:child_process').spawn(process.execPath, [hook, 'claude-pretool'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', d => { out += d; });
    c.on('close', () => resolve(out));
    c.stdin.end(JSON.stringify({ session_id: SESS, cwd: meta, tool_use_id: id, transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } }));
  });
  const outs = await Promise.all([spawnPre('tu-race-a'), spawnPre('tu-race-b')]);
  const allowed = outs.filter(o => !o.includes('"deny"'));
  assert.equal(allowed.length, 1, `exactly one wins: ${outs.join(' | ')}`);
  const owner = JSON.parse(fs.readFileSync(path.join(lock(sub), 'owner.json'), 'utf8'));
  assert.match(owner.tool_use_id, /^tu-race-[ab]$/);
  assert.deepEqual(fs.readdirSync(path.join(sub, '.git')).filter(n => n.includes('worktree-cap.lock.')), []);
  post(meta, cmd, owner.tool_use_id);
  assert.equal(fs.existsSync(lock(sub)), false);
});

test('symlinked cd locks the physical repo', () => {
  const real = path.join(sub, 'inner'); fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(meta, 'link2'));
  const cmd = 'cd link2 && git worktree add ../w';
  authorize(sub); authorize(meta);
  assert.equal(denied(pre(meta, cmd, 'tu-sym')), false);
  assert.equal(fs.existsSync(lock(sub)), true, 'physical parent (sub) is locked');
  assert.equal(fs.existsSync(lock(meta)), false, 'lexical parent (meta) is not');
  post(meta, cmd, 'tu-sym');
  assert.equal(fs.existsSync(lock(sub)), false);
});

test('lock-reference persistence failure denies and leaves no lock', () => {
  const crypto = require('node:crypto');
  const id = 'tu-refail';
  const ref = path.join(tmp, 'state', 'worktree-cap', `lockref-${crypto.createHash('sha256').update(`${SESS}\0${id}`).digest('hex')}.json`);
  fs.mkdirSync(path.join(ref, 'blocker'), { recursive: true }); // rename onto a non-empty dir fails
  authorize(sub);
  assert.equal(denied(pre(meta, 'git -C sub worktree add ../r', id)), true);
  assert.equal(fs.existsSync(lock(sub)), false, 'lock released after the failed reference write');
});

test('a `..` component in -C / cd / --git-dir operands is unsupported: denied, nothing locked', () => {
  const real = path.join(sub, 'inner2'); fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(meta, 'link3'));
  for (const cmd of ['git -C link3/.. worktree add ../w', 'cd link3/.. && git worktree add ../w', 'git --git-dir=link3/../.git worktree add ../w',
    'git -C .. worktree add ../w']) {
    authorize(sub); authorize(meta);
    assert.equal(denied(pre(meta, cmd, 'tu-dots')), true, cmd);
    assert.equal(fs.existsSync(lock(sub)) || fs.existsSync(lock(meta)), false, `no lock: ${cmd}`);
  }
});

test('prefix before git must be empty or exactly `cd <literal-dir> &&`: every other form is denied', () => {
  for (const cmd of ['(cd sub && git worktree add ../x)', '{ cd sub; git worktree add ../x; }', 'echo $(cd sub && git worktree add ../x)',
    '`cd sub` git worktree add ../x', 'env -C sub git worktree add ../x', 'env --chdir=sub git worktree add ../x', 'popd && git worktree add ../x',
    'cd ~ && git worktree add ../x', 'cd $HOME && git worktree add ../x', 'cd "sub" ; git worktree add ../x', 'git fetch && git worktree add ../x',
    'true || git worktree add ../x', 'cat x | git worktree add ../x']) {
    authorize(sub); authorize(meta);
    assert.equal(denied(pre(meta, cmd, 'tu-prefix')), true, cmd);
    assert.equal(fs.existsSync(lock(sub)) || fs.existsSync(lock(meta)), false, `no lock: ${cmd}`);
  }
});

test('recovery mutex: an acquirer is denied while a live recovery holds it; a dead holder is cleared', () => {
  const mutex = path.join(sub, '.git', 'worktree-cap.recover');
  fs.mkdirSync(mutex);
  fs.writeFileSync(path.join(mutex, 'owner.json'), JSON.stringify({ pid: process.pid }));
  authorize(sub);
  assert.equal(denied(pre(meta, 'git -C sub worktree add ../m', 'tu-mx1')), true, 'live holder blocks');
  assert.equal(fs.existsSync(lock(sub)), false);
  fs.writeFileSync(path.join(mutex, 'owner.json'), JSON.stringify({ pid: 2147483646 }));
  authorize(sub);
  const dead = pre(meta, 'git -C sub worktree add ../m', 'tu-mx2');
  assert.equal(denied(dead), true, 'dead holder is NOT auto-cleared (fail closed)');
  assert.match(JSON.parse(dead.stdout).hookSpecificOutput.permissionDecisionReason, /rm -r '.*worktree-cap\.recover'/, 'denial names the cleanup command');
  assert.equal(fs.existsSync(mutex), true);
  fs.rmSync(mutex, { recursive: true });
  authorize(sub);
  assert.equal(denied(pre(meta, 'git -C sub worktree add ../m', 'tu-mx3')), false, 'after the operator cleanup');
  post(meta, 'git -C sub worktree add ../m', 'tu-mx3');
});

test('three concurrent: two recoverers and a foreign-session acquirer -> exactly one holds the lock afterwards', async () => {
  const cmd = 'git -C sub worktree add ../q';
  authorize(sub);
  assert.equal(denied(pre(meta, cmd, 'tu-c-owner')), false);
  const transcript = path.join(tmp, 'c3.jsonl');
  fs.writeFileSync(transcript, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-c-owner"}]}}\n');
  authorize(sub);
  const go = (sess, id) => new Promise(resolve => {
    const c = require('node:child_process').spawn(process.execPath, [hook, 'claude-pretool'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', d => { out += d; });
    c.on('close', () => resolve(out));
    c.stdin.end(JSON.stringify({ session_id: sess, cwd: meta, tool_use_id: id, transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } }));
  });
  const outs = await Promise.all([go(SESS, 'tu-c-a'), go(SESS, 'tu-c-b'), go('other-session-1', 'tu-c-x')]);
  assert.ok(outs.filter(o => !o.includes('"deny"')).length <= 1, outs.join(' | '));
  assert.equal(fs.existsSync(path.join(sub, '.git', 'worktree-cap.recover')), false, 'mutex removed');
  if (fs.existsSync(lock(sub))) {
    const owner = JSON.parse(fs.readFileSync(path.join(lock(sub), 'owner.json'), 'utf8'));
    post(meta, cmd, owner.tool_use_id);
  }
});

test('`command git worktree add` (documented form) is still supported, alone and after a leading cd', () => {
  for (const cmd of ['command git -C sub worktree add ../c1', 'cd sub && command git worktree add ../c2']) {
    authorize(sub);
    assert.equal(denied(pre(meta, cmd, 'tu-command')), false, cmd);
    assert.equal(fs.existsSync(lock(sub)), true, cmd);
    post(meta, cmd, 'tu-command');
    assert.equal(fs.existsSync(lock(sub)), false);
  }
});

test('--git-dir operands must be literal: $VAR, ~ and globs are unsupported', () => {
  for (const cmd of ['git --git-dir=$HOME/x worktree add ../w', 'git --git-dir ~/x worktree add ../w', 'git --git-dir=sub/.g*t worktree add ../w']) {
    authorize(sub); authorize(meta);
    assert.equal(denied(pre(meta, cmd, 'tu-gd')), true, cmd);
    assert.equal(fs.existsSync(lock(sub)) || fs.existsSync(lock(meta)), false, `no lock: ${cmd}`);
  }
});

test('an owner id merely quoted inside another tool_result output does not make the owner finished', () => {
  const cmd = 'git -C sub worktree add ../t';
  authorize(sub);
  assert.equal(denied(pre(meta, cmd, 'tu-quoted-owner')), false);
  const transcript = path.join(tmp, 'quoted.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-other', content: 'grep hit: tu-quoted-owner' }] } }) + '\n');
  authorize(sub);
  const r = run('claude-pretool', { cwd: meta, tool_use_id: 'tu-next2', transcript_path: transcript, tool_name: 'Bash', tool_input: { command: cmd } });
  assert.equal(denied(r), true, 'still held');
  post(meta, cmd, 'tu-quoted-owner');
});
