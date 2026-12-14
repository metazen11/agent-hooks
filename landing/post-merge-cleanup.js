#!/usr/bin/env node
/**
 * post-merge-cleanup - the explicit step to run right after the squash merge of a PR (no auto-trigger: nothing parses merge commands).
 *
 *   node post-merge-cleanup.js <pr-number|url> [--repo owner/name] [--dry-run]   (CLI; run from the PRIMARY checkout)
 *
 * Steps (each refuses rather than guesses):
 *   1. PR must be MERGED (queried from GitHub, not assumed).
 *   2. Refuse (printing the files) if the branch's worktree holds uncommitted/untracked work that is not tool scratch
 *      (lib/tool-scratch.js), or if run from inside that worktree.
 *   3. tag backup/<branch>-final at the local branch head (the reversibility gate accepts backup/* tags).
 *   4. git worktree remove; git branch -D (only once the tag exists); delete the remote branch if still present.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isToolScratch } = require('../lib/tool-scratch.js');
const { pruneStale } = require('../lib/prune-stale.js');

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60000 });
  return { ok: !r.error && r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function worktrees(cwd) {
  const r = run('git', ['worktree', 'list', '--porcelain'], cwd);
  if (!r.ok) return [];
  return r.out.split('\n\n').map(b => ({
    path: (b.match(/^worktree (.+)$/m) || [])[1],
    branch: (b.match(/^branch refs\/heads\/(.+)$/m) || [])[1],
  })).filter(w => w.path);
}

/** A status line the scratch list may excuse/delete: untracked or ignored, on the list, and NOT a nested repo/worktree (has .git). */
function excusable(wtPath, line) {
  if (!(line.startsWith('??') || line.startsWith('!!'))) return false;
  const rel = line.slice(3).replace(/^"|"$/g, '');
  return isToolScratch(rel) && !hasNestedGit(path.join(wtPath, rel));
}

/** True if a `.git` file/dir exists at or anywhere beneath `p` (nested worktree or clone). Stops at the first hit; symlinks are not followed. */
function hasNestedGit(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return false; }
  if (path.basename(p) === '.git') return true;
  if (!st.isDirectory()) return false;
  for (const e of fs.readdirSync(p)) if (hasNestedGit(path.join(p, e))) return true;
  return false;
}

/**
 * Porcelain lines that block removal. The scratch list excuses only UNTRACKED (`??`) or IGNORED (`!!`) paths; any tracked
 * change (even inside a scratch-named dir) and any ignored file outside the scratch list blocks. Throws if status is unreadable.
 */
function realWork(wtPath) {
  const r = run('git', ['status', '--porcelain', '--untracked-files=all', '--ignored'], wtPath);
  if (!r.ok) throw new Error(`cannot read status of ${wtPath}: ${r.err}`);
  return r.out.split('\n').filter(Boolean).filter(l => !excusable(wtPath, l));
}

// Same policy (env + default) as git-session's protectedBranches.
/** Delete ONLY untracked/ignored paths on the scratch list (never --force the worktree itself). */
function clearScratch(wtPath) {
  const r = run('git', ['status', '--porcelain', '--untracked-files=all', '--ignored'], wtPath);
  for (const l of r.out.split('\n')) {
    if (excusable(wtPath, l)) fs.rmSync(path.join(wtPath, l.slice(3).replace(/^"|"$/g, '')), { recursive: true, force: true });
  }
}

const TRUNKS = (process.env.GIT_HOOK_PROTECTED_BRANCHES || 'main,master,dev,develop,staging').split(',');

/** "owner/repo" from a github remote or PR URL (https or ssh), lowercased; null if not parseable. */
function repoFromUrl(u) {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/pull\/\d+)?\/?$/i.exec((u || '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** @returns {{ok: boolean, steps: string[], error?: string}} */
function cleanup({ pr, repo, cwd = process.cwd(), dryRun = false }) {
  const steps = [];
  const fail = error => ({ ok: false, steps, error });
  const view = run('gh', ['pr', 'view', String(pr), ...(repo ? ['-R', repo] : []), '--json',
    'state,headRefName,headRefOid,isCrossRepository,baseRefName,url'], cwd);
  if (!view.ok) return fail(`cannot read PR ${pr}: ${view.err}`);
  let info;
  try { info = JSON.parse(view.out); } catch { return fail('unparseable PR response'); }
  const { state, headRefName: branch, headRefOid: oid, baseRefName: base } = info;
  if (state !== 'MERGED') return fail(`PR ${pr} is ${state}, not MERGED; nothing removed`);
  // The branch name comes from the PR (untrusted): bind it to THIS repo, a same-repo head, and the exact merged commit.
  if (info.isCrossRepository) return fail('PR head is in a fork (cross-repository); refusing to touch local branches');
  const first = worktrees(cwd);
  if (!first.length) return fail('not inside a git repository');
  const primary = first[0].path;
  let all = first;
  const originRepo = repoFromUrl(run('git', ['config', '--get', 'remote.origin.url'], primary).out);
  const prRepo = repoFromUrl(info.url);
  if (!originRepo || !prRepo || originRepo !== prRepo) return fail(`PR repository (${prRepo}) does not match origin (${originRepo}); refusing`);
  if (repo && repo.toLowerCase() !== originRepo) return fail(`--repo ${repo} does not match origin (${originRepo}); refusing`);
  const originHead = run('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], primary).out.replace(/^origin\//, '');
  if ([...TRUNKS, base, originHead].includes(branch)) return fail(`PR head '${branch}' is a trunk/default branch; refusing to delete it`);
  if (!/^[0-9a-f]{40,64}$/i.test(oid || '')) return fail('PR head commit unknown');
  const tip = ref => { const r = run('git', ['rev-parse', '--verify', '-q', ref], primary); return r.ok ? r.out : null; };
  const localTip = tip(`refs/heads/${branch}`);
  if (localTip && localTip !== oid) return fail(`local ${branch} (${localTip.slice(0, 8)}) is not the merged head (${oid.slice(0, 8)}); refusing`);
  const ls = run('git', ['ls-remote', '--heads', 'origin', branch], primary);
  if (!ls.ok) return fail(`cannot verify origin/${branch} (ls-remote failed: ${ls.err}); retry`);
  const remoteTip = ls.out ? ls.out.split(/\s+/)[0] : null;
  if (remoteTip && remoteTip !== oid) return fail(`origin/${branch} (${remoteTip.slice(0, 8)}) is not the merged head (${oid.slice(0, 8)}); refusing`);
  const holders = all.filter(w => w.branch === branch && !(dryRun && !fs.existsSync(w.path)));
  if (holders.length > 1) return fail(`branch ${branch} is checked out in more than one worktree (${holders.map(w => w.path).join(', ')}); remove all but one by hand, then retry`);
  let wt = holders[0];
  const real = f => { try { return fs.realpathSync(f); } catch { return null; } }; // missing dir = stale registration, not a crash
  if (wt && real(wt.path) && real(wt.path) === real(run('git', ['rev-parse', '--show-toplevel'], cwd).out)) {
    return fail(`run from the primary checkout (${primary}), not from the worktree being removed (${wt.path})`);
  }
  if (wt) {
    let dirty = [];
    try { dirty = real(wt.path) ? realWork(wt.path) : []; } catch (e) { return fail(e.message); }
    if (dirty.length) return fail(`worktree ${wt.path} has uncommitted/untracked work; not removing:\n${dirty.join('\n')}`);
  }
  const tag = `backup/${branch}-final`;
  const tagTip = () => tip(`refs/tags/${tag}^{commit}`);
  if (localTip || remoteTip) {
    if (tagTip() && tagTip() !== oid) return fail(`${tag} already exists at a different commit; refusing (move it aside first)`);
    if (!dryRun && !tagTip()) {
      if (!localTip && !run('git', ['fetch', '-q', 'origin', `refs/heads/${branch}`], primary).ok) return fail(`cannot fetch origin/${branch} to back it up`);
      const t = run('git', ['tag', tag, oid], primary);
      if (!t.ok) return fail(`cannot tag ${tag}: ${t.err}`);
    }
    steps.push(`tag ${tag}`);
  }
  // Only after EVERY refusal check (repo, trunk, tips, duplicates, dirty, backup tag) has passed, right before mutating: prune registrations whose directory is gone (a detached one is kept, reported).
  try {
    const { pruned, kept } = pruneStale(primary, { dryRun });
    for (const p of pruned) steps.push(`prune stale worktree registration ${p}`);
    for (const p of kept) steps.push(`kept stale detached worktree registration ${p} (may be the only ref to its commits)`);
    if (wt && pruned.includes(wt.path)) wt = undefined; // its registration is already gone: nothing to remove
  } catch (e) { return fail(e.message); }
  if (wt) {
    if (!dryRun) {
      if (real(wt.path)) clearScratch(wt.path);
      const r = run('git', ['worktree', 'remove', wt.path], primary); // plain remove: git itself refuses any remaining modified/untracked/nested content
      if (!r.ok) return fail(`worktree remove failed: ${r.err}`);
    }
    steps.push(`remove worktree ${wt.path}`);
  }
  if (localTip) {
    if (!dryRun) {
      if (tagTip() !== oid) return fail(`backup tag ${tag} missing; branch kept`);
      const r = run('git', ['update-ref', '-d', `refs/heads/${branch}`, oid], primary); // fails if the tip moved since verification
      if (!r.ok) return fail(`branch delete failed: ${r.err}`);
    }
    steps.push(`delete local branch ${branch}`);
  }
  if (remoteTip) {
    if (!dryRun) {
      if (tagTip() !== oid) return fail(`backup tag ${tag} missing; remote branch kept`);
      // lease on the verified tip: a concurrent push makes this fail instead of losing the newer commit
      const r = run('git', ['push', `--force-with-lease=refs/heads/${branch}:${remoteTip}`, 'origin', '--delete', branch], primary);
      if (!r.ok) return fail(`remote delete failed: ${r.err}`);
    }
    steps.push(`delete remote branch origin/${branch}`);
  }
  return { ok: true, steps };
}

const PR_ARG = /^(\d+|https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\d*\/?\d*)$/;

/** Strict: exactly one positional <number|url> plus --dry-run and --repo <owner/name>; anything else is a usage error. */
function parseArgs(argv) {
  const out = { dryRun: false, repo: undefined, pr: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--repo') { out.repo = argv[++i]; if (!/^[^/\s]+\/[^/\s]+$/.test(out.repo || '')) return null; }
    else if (a.startsWith('-') || out.pr !== undefined || !PR_ARG.test(a)) return null;
    else out.pr = a;
  }
  return out.pr === undefined ? null : out;
}

function cliMain(argv) {
  const args = parseArgs(argv);
  if (!args) { console.error('usage: post-merge-cleanup.js <pr-number|url> [--repo owner/name] [--dry-run]'); process.exit(2); }
  const res = cleanup(args);
  for (const s of res.steps) console.log(`${args.dryRun ? 'would ' : ''}${s}`);
  if (!res.ok) { console.error(res.error); process.exit(1); }
}

if (require.main === module) cliMain(process.argv.slice(2));
module.exports = { cleanup, realWork, repoFromUrl, parseArgs };
