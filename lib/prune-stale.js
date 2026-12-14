'use strict';
/**
 * pruneStale(root, {dryRun}) -> {pruned, kept}: drop worktree registrations whose directory is gone (`git worktree prune` semantics:
 * locked entries are kept). pruned = paths stale (dryRun) or actually removed (verified by re-listing). A stale DETACHED
 * worktree's registration may be the only reference to its commits, so if any exists NOTHING is pruned and those are
 * returned in kept together with every other stale path (report them; the operator rescues the commits first).
 * Shared by landing-report (before reporting) and post-merge-cleanup (before cleanup): a registration for a missing
 * dir otherwise reads as "unlanded +?" forever and makes `git worktree remove` fail.
 */
const { spawnSync } = require('node:child_process');

function listPrunable(root) {
  const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 8000 });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n\n').filter(b => /^prunable/m.test(b) && !/^locked/m.test(b))
    .map(b => ({ path: (b.match(/^worktree (.+)$/m) || [])[1], detached: /^detached$/m.test(b) })).filter(w => w.path);
}

function pruneStale(root, { dryRun = false } = {}) {
  const found = listPrunable(root) || [];
  const stale = found.map(w => w.path);
  if (found.some(w => w.detached)) return { pruned: [], kept: stale }; // blocked: report EVERY stale path, not only the detached one
  if (!stale.length || dryRun) return { pruned: stale, kept: [] };
  const r = spawnSync('git', ['-C', root, 'worktree', 'prune'], { encoding: 'utf8', timeout: 8000 });
  if (r.error || r.status !== 0) throw new Error(`git worktree prune failed in ${root}: ${(r.stderr || '').trim()}`);
  const left = new Set((listPrunable(root) || found).map(w => w.path));
  return { pruned: stale.filter(p => !left.has(p)), kept: stale.filter(p => left.has(p)) };
}

module.exports = { pruneStale };
