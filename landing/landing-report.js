#!/usr/bin/env node
/**
 * landing-report - SessionStart hook. Lists agent worktrees (per repo at cwd and one level below) that are
 * `unlanded +N commits` or `prunable`. "Landed" uses lib/squash-landed.js, the same check worktree-cap uses, so a
 * squash-merged branch is prunable, not unlanded forever. Advisory only; bypass: WORKTREE_CAP_DISABLE=true.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { contentLanded } = require('../lib/squash-landed.js');
const { pruneStale } = require('../lib/prune-stale.js');

const PRUNABLE_DAYS = 7;
const WORKTREE_DIRS = ['/.worktrees/', '/.claude/worktrees/'];
const TRUNKS = ['main', 'master', 'dev', 'develop'];

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 8000 });
  return r.error || r.status !== 0 ? null : r.stdout.trim();
}

/** Two-trunk repo (origin/dev|develop exists, no single-trunk marker on origin/main|master): that integration trunk; else origin/HEAD, else main/master. */
function trunkRef(root) {
  const has = r => git(root, ['rev-parse', '--verify', '-q', `${r}^{commit}`]) !== null;
  const prod = ['main', 'master'].find(b => has(`origin/${b}`));
  const marker = prod && git(root, ['show', `origin/${prod}:.reconcile-gate.json`]);
  if (!(marker && /"model"\s*:\s*"single-trunk"/.test(marker))) {
    const integ = ['dev', 'develop'].find(b => has(`origin/${b}`));
    if (integ) return `origin/${integ}`;
  }
  const head = git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  return TRUNKS.map(t => `origin/${t}`).find(r => git(root, ['rev-parse', '--verify', '-q', `${r}^{commit}`]) !== null) || null;
}

/** @returns {{root, trunk, unlanded: object[], prunable: object[], pruned: string[], stale: string[]}} pruned = stale registrations removed first */
function scan(root, now = Math.floor(Date.now() / 1000)) {
  const trunk = trunkRef(root);
  const { pruned, kept } = pruneStale(root);
  const out = { root, trunk, unlanded: [], prunable: [], pruned, stale: kept };
  const list = git(root, ['worktree', 'list', '--porcelain']) || '';
  for (const block of list.split('\n\n')) {
    const p = (block.match(/^worktree (.+)$/m) || [])[1];
    if (!p || p === root || kept.includes(p) || !WORKTREE_DIRS.some(d => (p + '/').includes(d))) continue;
    const branch = (block.match(/^branch refs\/heads\/(.+)$/m) || [])[1] || '(detached)';
    const age = now - Number(git(p, ['log', '-1', '--format=%ct']) || NaN);
    const ahead = trunk ? git(p, ['rev-list', '--count', `${trunk}..HEAD`]) : null;
    const wt = { path: p, branch, age, ahead: /^\d+$/.test(ahead || '') ? Number(ahead) : NaN };
    // Unknown (no trunk / git failed) => unlanded: fail closed.
    const squashed = Number.isFinite(wt.ahead) && wt.ahead > 0 && contentLanded(p, trunk) === true;
    if (wt.ahead === 0 || squashed) {
      if (squashed || age >= PRUNABLE_DAYS * 86400) out.prunable.push({ ...wt, squashed });
    } else out.unlanded.push(wt);
  }
  return out;
}

const safe = s => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

function format(s) {
  if (!s.unlanded.length && !s.prunable.length && !s.pruned.length && !s.stale.length) return '';
  const lines = [`${safe(s.root)}  (trunk: ${safe(s.trunk || 'NONE FOUND')})`];
  for (const w of s.unlanded) lines.push(`  unlanded ${safe(w.path)}  branch=${safe(w.branch)}  ${Number.isNaN(w.ahead) ? '+?' : `+${w.ahead}`} commits`);
  for (const p of s.pruned) lines.push(`  pruned stale worktree registration ${safe(p)} (directory was gone)`);
  for (const p of s.stale) lines.push(`  stale detached worktree registration ${safe(p)} NOT pruned (it may be the only ref to its commits: git -C <it> is gone; rescue with a branch, then git worktree prune)`);
  for (const w of s.prunable) lines.push(`  prunable ${safe(w.path)}  branch=${safe(w.branch)}${w.squashed ? '  (squash-landed)' : ''}`);
  if (s.prunable.length) lines.push('  prunable: run landing/post-merge-cleanup.js <pr> from the primary checkout, or git worktree remove <path>');
  return lines.join('\n');
}

function reposUnder(cwd) {
  const roots = new Set();
  const own = (git(cwd, ['worktree', 'list', '--porcelain']) || '').match(/^worktree (.+)$/m);
  if (own) roots.add(own[1]);
  let entries = [];
  try { entries = fs.readdirSync(cwd, { withFileTypes: true }); } catch { /* unreadable */ }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
    const child = path.join(cwd, e.name);
    if (!fs.existsSync(path.join(child, '.git'))) continue;
    const m = (git(child, ['worktree', 'list', '--porcelain']) || '').match(/^worktree (.+)$/m);
    if (m) roots.add(m[1]);
  }
  return [...roots];
}

function report(cwd) {
  return reposUnder(cwd).map(r => format(scan(r))).filter(Boolean).join('\n\n');
}

function main() {
  if (process.env.WORKTREE_CAP_DISABLE === 'true') return;
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* run on cwd */ }
  let text = '';
  try { text = report(input.cwd || process.cwd()); } catch (e) { process.stderr.write(`[landing-report] ${e.message}\n`); }
  if (text) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart',
      additionalContext: `Unlanded agent worktrees (land or delete before opening more):\n${text}` } }));
  }
}

if (require.main === module) main();
module.exports = { scan, format, report, trunkRef };
