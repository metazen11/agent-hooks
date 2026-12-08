'use strict';
/** ONE list of agent runtime / tool scratch paths (git pathspec globs, repo-root relative). Never auto-committed (git-session) and
 *  never counted as "real work" blocking worktree removal (landing/post-merge-cleanup). */
const TOOL_SCRATCH = ['.agent-memory-codex', '.anvil', '.playwright-mcp', '.git-scratch-*', '.remember', '.claude/worktrees'];

const re = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '(/|$)');
const MATCHERS = TOOL_SCRATCH.map(re);
/** True when a repo-relative path is tool scratch. */
const isToolScratch = p => MATCHERS.some(m => m.test(p));

module.exports = { TOOL_SCRATCH, isToolScratch };
