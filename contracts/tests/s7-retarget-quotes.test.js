'use strict';
// agent-hooks#78: the §7 gate must follow `git -C <repo>` / `cd <repo> &&` for its tag lookup,
// and must not match destructive-looking words inside quoted (inert) text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const s7 = require('../checks/s7-reversibility-gate.js');

const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
const run = (cwd, command) => s7.check('Bash', { command }, { cwd });
const RM = ['r', 'm -rf'].join('');
const BD = ['branch', '-D'].join(' ');

function repoWithBranch() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 's7rt-'));
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 't@t'); g(work, 'config', 'user.name', 't');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'one');
  g(work, 'branch', 'b');
  return work;
}

test('git -C <repo> branch -D b with backup tag on b -> allow from an unrelated cwd', () => {
  const work = repoWithBranch();
  assert.strictEqual(run(os.tmpdir(), `git -C ${work} ${BD} b`).allow, false, 'no tag yet');
  g(work, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(os.tmpdir(), `git -C ${work} ${BD} b`).allow, true);
});
test('cd <repo> && git branch -D b follows the cd for the tag lookup', () => {
  const work = repoWithBranch();
  assert.strictEqual(run(os.tmpdir(), `cd ${work} && git ${BD} b`).allow, false);
  g(work, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(os.tmpdir(), `cd ${work} && git ${BD} b`).allow, true);
});
test('a tag in the hook cwd repo does not back a delete in the -C repo', () => {
  const a = repoWithBranch(); const other = repoWithBranch();
  g(a, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(a, `git -C ${other} ${BD} b`).allow, false);
});
test('destructive words inside quoted echo text are not matched', () => {
  const cwd = os.tmpdir();
  assert.strictEqual(run(cwd, `echo "then git ${BD} old; never ${RM} /"`).allow, true);
  assert.strictEqual(run(cwd, `echo 'git ${BD} x'`).allow, true);
});
test('quoted text the shell would execute stays denied', () => {
  const cwd = os.tmpdir();
  assert.strictEqual(run(cwd, `bash -c "${RM} /tmp/x"`).allow, false);
  assert.strictEqual(run(cwd, `sh -c 'git ${BD} x'`).allow, false);
  assert.strictEqual(run(cwd, `echo "$(${RM} /tmp/x)"`).allow, false);
  assert.strictEqual(run(cwd, 'psql -c "DROP TABLE t"').allow, false);
  assert.strictEqual(run(cwd, `${RM} /tmp/x`).allow, false);
});
