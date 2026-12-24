'use strict';
// agent-hooks#78: the §7 gate must follow `git -C <repo>` / `cd <repo> &&` for its tag lookup,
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
// Quote-stripping was REMOVED on purpose: it let sh -c / ssh / python -c / node -e hide the operation.
// Matching inside echo text is a harmless false positive (reword the command); the gate stays fail-closed on the raw text.
test('destructive text inside quotes stays denied (sh -c, ssh, python -c, node -e, echo)', () => {
  const cwd = os.tmpdir();
  for (const c of [`sh -c 'git ${BD} x'`, `bash -c "${RM} /tmp/x"`, `ssh h '${RM} /x'`,
    `python3 -c "import os; os.system('${RM} /x')"`, `node -e "require('child_process').execSync('git ${BD} x')"`,
    `echo "git ${BD} x"`, `echo "$(${RM} /tmp/x)"`, 'psql -c "DROP TABLE t"']) {
    assert.strictEqual(run(cwd, c).allow, false, c);
  }
});
test('relative `..` retargets are refused (see the `..` test); plain cd + branch -D is evidenced', () => {
  const work = repoWithBranch();
  fs.mkdirSync(path.join(work, 'sub'));
  g(work, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(work, `cd sub && git -C .. ${BD} b`).allow, false, '.. is refused even with a tag');
  assert.strictEqual(run(work, `cd sub && git ${BD} b`).allow, true, 'sub is inside the tagged repo');
});
test('symlinked cd resolves physically (tag in the lexical parent must not back it)', () => {
  const target = repoWithBranch();           // real repo holding branch b (no tag)
  const real = path.join(target, 'sub'); fs.mkdirSync(real);
  const meta = repoWithBranch(); g(meta, 'tag', 'backup/b', 'b'); // lexical parent has a tagged b
  fs.symlinkSync(real, path.join(meta, 'link'));
  assert.strictEqual(run(os.tmpdir(), `cd ${meta}/link && git ${BD} b`).allow, false);
  g(target, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(os.tmpdir(), `cd ${meta}/link && git ${BD} b`).allow, true);
});
test('a `..` component in -C / cd operands gives no evidence (symlink differential)', () => {
  const target = repoWithBranch(); const real = path.join(target, 'sub'); fs.mkdirSync(real);
  const meta = repoWithBranch();
  fs.symlinkSync(real, path.join(meta, 'link'));
  g(target, 'tag', 'backup/b', 'b'); g(meta, 'tag', 'backup/b', 'b'); // both candidate repos are "backed"
  assert.strictEqual(run(os.tmpdir(), `git -C ${meta}/link/.. ${BD} b`).allow, false);
  assert.strictEqual(run(os.tmpdir(), `cd ${meta}/link/.. && git ${BD} b`).allow, false);
  assert.strictEqual(run(meta, `git -C link/.. ${BD} b`).allow, false);
});
test('cd operands starting with - (cd -, cd -P) give no evidence', () => {
  const work = repoWithBranch(); g(work, 'tag', 'backup/b', 'b');
  assert.strictEqual(run(work, `cd - && git ${BD} b`).allow, false);
  assert.strictEqual(run(work, `cd -P && git ${BD} b`).allow, false);
});
