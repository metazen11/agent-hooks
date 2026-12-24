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
 * `timeLeftMs` lets a caller under a deadline bound every git call; no time left reads as unknown.
 * ponytail: set-intersection over two name lists, no per-file diff; fine to
 * tens of thousands of paths.
 */
const { spawnSync } = require('node:child_process');

function git(cwd, args, maxMs, timeLeftMs) {
  const timeout = Math.min(maxMs, timeLeftMs());
  if (timeout <= 0) return null;
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : r.stdout;
}

function nameList(cwd, args, timeLeftMs) {
  const out = git(cwd, ['diff', '--name-only', '--no-renames', '-z', ...args], 15000, timeLeftMs);
  return out === null ? null : new Set(out.split('\0').filter(Boolean));
}

function contentLanded(cwd, trunk, ref = 'HEAD', timeLeftMs = () => Infinity) {
  const base = (git(cwd, ['merge-base', trunk, ref], 5000, timeLeftMs) || '').trim();
  if (!base) return null;
  const changed = nameList(cwd, [base, ref], timeLeftMs);
  const differing = nameList(cwd, [trunk, ref], timeLeftMs);
  if (!changed || !differing) return null;
  for (const f of changed) if (differing.has(f)) return false;
  return true;
}

module.exports = { contentLanded };
