'use strict';
/**
 * squash-landed.js - ONE definition of "this branch already landed on trunk"
 * that survives squash merges. Shared by worktree-cap (admission) and
 * landing/unlanded-report (SessionStart report) so they cannot disagree.
 *
 * A squash merge leaves the branch's commits "not in trunk" forever, so a
 * commit-ancestry check calls every squash-merged branch unlanded. Content is
 * the invariant: a branch is landed when every file it changed (relative to
 * its merge-base with trunk) has identical content in trunk (a later trunk
 * edit to the same file reads as NOT landed: conservative, fail closed).
 *
 * Returns true (landed), false (work not in trunk), null (git failed: unknown).
 * ponytail: set-intersection over two name lists, no per-file diff; fine to
 * tens of thousands of paths.
 */
const { spawnSync } = require('node:child_process');

function nameList(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, 'diff', '--name-only', '--no-renames', '-z', ...args],
    { encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : new Set(r.stdout.split('\0').filter(Boolean));
}

function contentLanded(cwd, trunk, ref = 'HEAD') {
  const base = spawnSync('git', ['-C', cwd, 'merge-base', trunk, ref], { encoding: 'utf8', timeout: 5000 });
  if (base.error || base.status !== 0 || !base.stdout.trim()) return null;
  const changed = nameList(cwd, [base.stdout.trim(), ref]);
  const differing = nameList(cwd, [trunk, ref]);
  if (!changed || !differing) return null;
  for (const f of changed) if (differing.has(f)) return false;
  return true;
}

module.exports = { contentLanded };
