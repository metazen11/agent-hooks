#!/usr/bin/env node
/**
 * post-merge-cleanup - run AFTER a squash merge of a PR.
 *
 *   node post-merge-cleanup.js <pr-number|url> [--repo owner/name] [--dry-run]   (CLI; run from the PRIMARY checkout)
 *   PostToolUse(Bash) hook mode (no args, JSON on stdin): fires after a `gh pr merge <pr>` command.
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
const { spawnSync } = require('node:child_process');
const { isToolScratch } = require('../lib/tool-scratch.js');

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

/** Non-scratch uncommitted/untracked porcelain lines of a checkout. Throws if status is unreadable. */
function realWork(wtPath) {
  const r = run('git', ['status', '--porcelain', '--untracked-files=all'], wtPath);
  if (!r.ok) throw new Error(`cannot read status of ${wtPath}: ${r.err}`);
  return r.out.split('\n').filter(Boolean).filter(l => !isToolScratch(l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()));
}

/** @returns {{ok: boolean, steps: string[], error?: string}} */
function cleanup({ pr, repo, cwd = process.cwd(), dryRun = false }) {
  const steps = [];
  const fail = error => ({ ok: false, steps, error });
  const view = run('gh', ['pr', 'view', String(pr), ...(repo ? ['-R', repo] : []), '--json', 'state,headRefName'], cwd);
  if (!view.ok) return fail(`cannot read PR ${pr}: ${view.err}`);
  const { state, headRefName: branch } = JSON.parse(view.out);
  if (state !== 'MERGED') return fail(`PR ${pr} is ${state}, not MERGED; nothing removed`);
  const all = worktrees(cwd);
  if (!all.length) return fail('not inside a git repository');
  const primary = all[0].path;
  const wt = all.find(w => w.branch === branch);
  if (wt && fs.realpathSync(wt.path) === fs.realpathSync(run('git', ['rev-parse', '--show-toplevel'], cwd).out)) {
    return fail(`run from the primary checkout (${primary}), not from the worktree being removed (${wt.path})`);
  }
  if (wt) {
    let dirty;
    try { dirty = realWork(wt.path); } catch (e) { return fail(e.message); }
    if (dirty.length) return fail(`worktree ${wt.path} has uncommitted/untracked work; not removing:\n${dirty.join('\n')}`);
  }
  const hasLocal = run('git', ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], primary).ok;
  const tag = `backup/${branch}-final`;
  const tagExists = () => run('git', ['rev-parse', '--verify', '-q', `refs/tags/${tag}`], primary).ok;
  if (hasLocal) {
    if (!dryRun && !tagExists()) {
      const t = run('git', ['tag', tag, `refs/heads/${branch}`], primary);
      if (!t.ok) return fail(`cannot tag ${tag}: ${t.err}`);
    }
    steps.push(`tag ${tag}`);
  }
  if (wt) {
    if (!dryRun) {
      const r = run('git', ['worktree', 'remove', '--force', wt.path], primary); // --force: only tool scratch remains (checked above)
      if (!r.ok) return fail(`worktree remove failed: ${r.err}`);
    }
    steps.push(`remove worktree ${wt.path}`);
  }
  if (hasLocal) {
    if (!dryRun) {
      if (!tagExists()) return fail(`backup tag ${tag} missing; branch kept`);
      const r = run('git', ['branch', '-D', branch], primary);
      if (!r.ok) return fail(`branch delete failed: ${r.err}`);
    }
    steps.push(`delete local branch ${branch}`);
  }
  if (run('git', ['ls-remote', '--exit-code', '--heads', 'origin', branch], primary).ok) {
    if (!dryRun) {
      const r = run('git', ['push', 'origin', '--delete', branch], primary);
      if (!r.ok) return fail(`remote delete failed: ${r.err}`);
    }
    steps.push(`delete remote branch origin/${branch}`);
  }
  return { ok: true, steps };
}

/** PR argument of a `gh pr merge` command, or null (a bare merge targets the current branch: not parsed, no cleanup). */
function prFromCommand(cmd) {
  const m = /(?:^|[\s;&|])gh\s+(?:-R\s+(\S+)\s+)?pr\s+merge\s+(?:[^\n;&|]*?\s)?(\d+|https?:\/\/\S+)/.exec(cmd || '');
  return m ? { repo: m[1], pr: m[2] } : null;
}

function hookMain() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const target = prFromCommand(input.tool_input && input.tool_input.command);
  if (!target) return;
  const res = cleanup({ ...target, cwd: input.cwd || process.cwd() });
  const msg = res.ok
    ? `post-merge-cleanup: ${res.steps.join('; ') || 'nothing to clean'}`
    : `post-merge-cleanup skipped: ${res.error}. Run it from the primary checkout: node <hooks>/landing/post-merge-cleanup.js ${target.pr}`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } }));
}

function cliMain(argv) {
  const dryRun = argv.includes('--dry-run');
  const ri = argv.indexOf('--repo');
  const repo = ri >= 0 ? argv[ri + 1] : undefined;
  const pr = argv.find((a, i) => !a.startsWith('--') && i !== ri + 1);
  if (!pr) { console.error('usage: post-merge-cleanup.js <pr-number|url> [--repo owner/name] [--dry-run]'); process.exit(2); }
  const res = cleanup({ pr, repo, dryRun });
  for (const s of res.steps) console.log(`${dryRun ? 'would ' : ''}${s}`);
  if (!res.ok) { console.error(res.error); process.exit(1); }
}

if (require.main === module) process.argv.length > 2 ? cliMain(process.argv.slice(2)) : hookMain();
module.exports = { cleanup, prFromCommand, realWork };
