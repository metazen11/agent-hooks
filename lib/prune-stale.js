'use strict';
/**
 * pruneStale(root, {dryRun}) - drop worktree registrations whose directory is gone (`git worktree prune` semantics:
 * locked entries are kept). Returns the paths that were stale (dryRun) or actually removed (verified by re-listing).
 * Shared by landing-report (before reporting) and post-merge-cleanup (before cleanup): a registration for a missing
 * dir otherwise reads as "unlanded +?" forever and makes `git worktree remove` fail.
 */
const { spawnSync } = require('node:child_process');

function listPrunable(root) {
  const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 8000 });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n\n').filter(b => /^prunable/m.test(b) && !/^locked/m.test(b))
    .map(b => (b.match(/^worktree (.+)$/m) || [])[1]).filter(Boolean);
}

function pruneStale(root, { dryRun = false } = {}) {
  const stale = listPrunable(root);
  if (!stale || !stale.length || dryRun) return stale || [];
  const r = spawnSync('git', ['-C', root, 'worktree', 'prune'], { encoding: 'utf8', timeout: 8000 });
  if (r.error || r.status !== 0) throw new Error(`git worktree prune failed in ${root}: ${(r.stderr || '').trim()}`);
  const left = new Set(listPrunable(root) || stale);
  return stale.filter(p => !left.has(p));
}

module.exports = { pruneStale };
