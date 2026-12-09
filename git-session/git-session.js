#!/usr/bin/env node
/**
 * Git Session Hooks - User-Level Claude Code Integration
 *
 * Intelligent git workflow automation that works with ANY project.
 * Reads cwd from hook JSON input - fully dynamic.
 *
 * LOCATION: ~/.claude/hooks/git-session.js
 *
 * USAGE:
 *   node git-session.js --session-start   # Initialize git, create working branch
 *   node git-session.js --session-end     # Commit changes locally (never pushes)
 *   node git-session.js --pre-edit        # Checkpoint before Edit/Write tools
 *   node git-session.js --help            # Show help
 *
 * CONFIGURATION (environment variables):
 *   GIT_HOOK_PROTECTED_BRANCHES=main,master,dev,develop  # Auto-branch from these
 *   GIT_HOOK_BRANCH_PREFIX=claude                        # Prefix for auto-branches
 *   GIT_HOOK_INTEGRATION_BRANCH=dev                      # Optional detached recovery target
 *   GIT_HOOK_AUTO_PULL=true                              # Pull on session start
 *   GIT_HOOK_CHECKPOINT=true                             # Checkpoint before edits
 *   GIT_HOOK_VERBOSE=true                                # Debug logging
 *
 * HOOK INPUT (via stdin):
 *   {
 *     "session_id": "abc123",
 *     "cwd": "/path/to/project",
 *     "hook_event_name": "SessionStart|SessionEnd|PreToolUse",
 *     "tool_name": "Edit|Write",           // For PreToolUse
 *     "tool_input": { "file_path": "..." } // For PreToolUse
 *   }
 *
 * PRE-EDIT CHECKPOINT SKIP CONDITIONS:
 *   The pre-edit hook tries hard NOT to race the agent's own git operations.
 *   The checkpoint is suppressed when any of these is true:
 *     1. tool_name === "Bash" and tool_input.command matches the git workflow
 *        pattern (commit/push/pull/fetch/rebase/cherry-pick/reset/revert/
 *        checkout/stash/merge/tag/am/format-patch/rev-parse/switch). Also
 *        opens a 60s window so subsequent edits in the same workflow skip.
 *     2. We are within the 60s window opened by a prior git workflow call.
 *     3. .git/.claude-busy exists and mtime < 5 minutes (explicit opt-in for
 *        orchestrators that want to bracket a multi-step git workflow).
 *     4. Existing skips: in-progress rebase/merge/cherry-pick, detached HEAD,
 *        recent branch switch/reset/rebase (10s reflog window), 30s cooldown.
 *
 *   Run `git-session/test-pre-edit-skips.sh` to verify these paths.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Refuse to `git init` at or above $HOME. Mirrors git-init-guard.js so the
// two hooks agree. A .git in $HOME makes every project below it look
// untracked and risks sweeping in secrets (.ssh, .aws, .azure, ...).
function isAtOrAboveHome(absPath) {
    const home = os.homedir();
    if (!absPath || !home) return false;
    const norm = path.resolve(absPath);
    if (norm === home) return true;
    if (norm === path.sep) return true;
    if (home.startsWith(norm + path.sep)) return true;
    return false;
}

// =============================================================================
// Configuration
// =============================================================================

const CONFIG = {
    protectedBranches: (process.env.GIT_HOOK_PROTECTED_BRANCHES || 'main,master,dev,develop,staging').split(','),
    branchPrefix: process.env.GIT_HOOK_BRANCH_PREFIX || 'work',
    autoPull: process.env.GIT_HOOK_AUTO_PULL !== 'false',
    checkpoint: process.env.GIT_HOOK_CHECKPOINT !== 'false',
    verbose: process.env.GIT_HOOK_VERBOSE === 'true',
    integrationBranch: process.env.GIT_HOOK_INTEGRATION_BRANCH || ''
};

// Track checkpoints to avoid excessive commits
// Agent runtime state, never checkpointed (agent-memory #197). Top-anchored
// so it works from any subdirectory; used by hasChanges() and snapshot().
// Agent runtime state + tool scratch (.playwright-mcp screenshots/logs were once committed by the session-end
// commit). ONE list in lib/tool-scratch.js, shared with landing/post-merge-cleanup.
const { TOOL_SCRATCH } = require('../lib/tool-scratch.js');
const RUNTIME_PATHSPEC = [':/', ...TOOL_SCRATCH.map(p => `:(top,exclude,glob)${p}`)];

const CHECKPOINT_COOLDOWN_MS = 30000; // 30 seconds between checkpoints
let lastCheckpointTime = 0;

// Skip-checkpoint window set when the agent is mid-git-workflow (e.g. just
// called `git commit`, `git rebase`, etc.). Multi-step git workflows that span
// several Bash calls will all see the skip flag for this long after the most
// recent git workflow command.
const GIT_WORKFLOW_SKIP_WINDOW_MS = 60_000;
let gitWorkflowSkipUntil = 0;

// Lock-file mechanism for cross-process / explicit-opt-in skip. If a workflow
// orchestrator (or the agent itself) creates `.git/.claude-busy`, every
// checkpoint inside the same repo is suppressed until the file is removed or
// goes stale. Stale = mtime older than this many ms.
const CLAUDE_BUSY_LOCKFILE = '.claude-busy';
const CLAUDE_BUSY_STALE_MS = 5 * 60_000;

// Commands whose presence in a Bash tool_input means "the agent is running its
// own git workflow next — do not race it with a checkpoint, and keep the skip
// window open for the multi-step tail (e.g. checkout → cherry-pick → commit)."
// Anchored matching against the first word after optional leading whitespace
// so we don't accidentally match `git_commit_helper` or `mygit commit`.
const GIT_WORKFLOW_PATTERN = /^\s*git\s+(commit|push|pull|fetch|rebase|cherry-pick|reset|revert|checkout|stash|merge|tag|am|format-patch|rev-parse|switch)\b/;

// =============================================================================
// Utilities
// =============================================================================

function log(msg) {
    if (CONFIG.verbose) {
        console.error(`[git-session] ${msg}`);
    }
}

// argv array, no shell: no argument (branch, file name, message) is ever
// shell-parsed. A string here would be one argv entry, so refuse it loudly.
function git(args, cwd, options = {}) {
    if (!Array.isArray(args)) throw new TypeError('git() takes an argv array, not a shell string');
    try {
        const result = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
            input: options.input,
            env: options.env ? { ...process.env, ...options.env } : undefined,
            timeout: 10000 // 10 second timeout
        });
        return { success: true, output: result.trim() };
    } catch (e) {
        return { success: false, output: e.stderr?.trim() || e.message, status: e.status };
    }
}

function readHookInput() {
    try {
        const stdin = fs.readFileSync(0, 'utf8');
        if (stdin) {
            return JSON.parse(stdin);
        }
    } catch (e) {
        // No stdin or invalid JSON
    }
    return {};
}

function getWorkingDir(hookInput) {
    return hookInput.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

function isGitRepo(dir) {
    return git(['rev-parse', '--git-dir'], dir).success;
}

function getCurrentBranch(dir) {
    const result = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
    return result.success ? result.output : null;
}

function getRepoRoot(dir) {
    const result = git(['rev-parse', '--show-toplevel'], dir);
    return result.success ? result.output : null;
}

function resolveDetachedRecoveryTarget(dir) {
    const root = getRepoRoot(dir);
    if (!root) return { success: false, reason: 'repository root could not be resolved' };

    let targetRef;
    if (CONFIG.integrationBranch) {
        const configured = CONFIG.integrationBranch.replace(/^origin\//, '');
        if (configured.startsWith('refs/')) {
            if (!configured.startsWith('refs/remotes/origin/')) {
                return { success: false, reason: 'GIT_HOOK_INTEGRATION_BRANCH must name an origin tracking branch' };
            }
            targetRef = configured;
        } else {
            targetRef = `refs/remotes/origin/${configured}`;
        }
        if (!git(['check-ref-format', targetRef], root).success) {
            return { success: false, reason: 'GIT_HOOK_INTEGRATION_BRANCH is not a valid origin tracking ref' };
        }
    } else {
        const policyPath = path.join(root, '.reconcile-gate.json');
        let policy;
        try {
            policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
        } catch (e) {
            if (fs.existsSync(policyPath)) {
                return { success: false, reason: 'branching policy file is invalid; refusing to guess' };
            }
            policy = null;
        }

        if (policy && !['single-trunk', 'two-trunk'].includes(policy.model)) {
            return { success: false, reason: 'branching policy model is missing or unsupported; refusing to guess' };
        }
        if (policy && policy.model === 'single-trunk') {
            const head = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], root);
            if (!head.success) return { success: false, reason: 'single-trunk origin/HEAD is missing or ambiguous' };
            targetRef = head.output;
        } else {
            const legacyRefs = ['refs/remotes/origin/dev', 'refs/remotes/origin/develop']
                .filter((ref) => git(['show-ref', '--verify', '--quiet', ref], root).success);
            if (legacyRefs.length > 1) {
                return { success: false, reason: 'both origin/dev and origin/develop exist; set GIT_HOOK_INTEGRATION_BRANCH' };
            }
            if (legacyRefs.length === 1) {
                targetRef = legacyRefs[0];
            } else {
                const head = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], root);
                if (!head.success) return { success: false, reason: 'no legacy integration ref or unique origin/HEAD is available' };
                targetRef = head.output;
            }
        }
    }

    const targetSha = git(['rev-parse', '--verify', `${targetRef}^{commit}`], root);
    if (!targetSha.success) return { success: false, reason: `configured integration target '${targetRef}' is unavailable` };
    return { success: true, root, targetRef, targetSha: targetSha.output };
}

function recoverDetachedWorktree(dir, sessionId) {
    const head = git(['rev-parse', '--verify', 'HEAD^{commit}'], dir);
    if (!head.success) return { success: false, reason: 'current detached commit could not be resolved' };
    const status = git(['status', '--porcelain', '--untracked-files=all'], dir);
    if (!status.success) return { success: false, reason: 'full worktree status could not be read' };
    const target = resolveDetachedRecoveryTarget(dir);
    if (!target.success) return target;

    const dirty = status.output.length > 0;
    const ancestry = git(['merge-base', '--is-ancestor', head.output, target.targetSha], dir);
    if (!ancestry.success && ancestry.status !== 1) {
        return { success: false, reason: `could not compare current commit with integration target: ${ancestry.output}` };
    }
    const ancestor = ancestry.success;
    const baseSha = !dirty && ancestor ? target.targetSha : head.output;
    const branch = generateBranchName(sessionId, dir);
    const checkout = git(['checkout', '-b', branch, baseSha], dir);
    if (!checkout.success) {
        return { success: false, reason: `could not create '${branch}' at ${baseSha.slice(0, 12)}: ${checkout.output}` };
    }
    const mode = dirty ? 'preserved dirty state at current commit' : (ancestor ? `attached clean worktree to ${target.targetRef}` : 'preserved unique commit at current SHA');
    return { success: true, branch, baseSha, mode, targetRef: target.targetRef };
}

function hasChanges(dir) {
    const status = git(['status', '--porcelain', '--', ...RUNTIME_PATHSPEC], dir);
    return status.success && status.output.length > 0;
}

// A branch that exists on origin may be a PR head (possibly already audited).
// ponytail: "published" stands in for "has an open PR" (local, no gh call,
// errs toward the side ref); query gh only if side refs ever get in the way.
function isPublished(dir, branch) {
    return git(['rev-parse', '--verify', '-q', '@{upstream}'], dir).success
        || git(['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`], dir).success;
}

/**
 * The ONLY place git-session records work. Hooks never push (#33).
 *   - unpublished branch: a normal local commit on the branch.
 *   - published branch:   the branch and index are left untouched; the tree is
 *     snapshotted to refs/checkpoints/<branch> (reflog keeps the history).
 * The side ref holds the whole working tree (like `git stash create`); the
 * real index keeps the user's staged/unstaged split.
 * Runtime dirs (RUNTIME_PATHSPEC) are excluded either way.
 */
function snapshot(dir, branch, message) {
    if (!branch || branch === 'HEAD') return { success: false, output: 'detached HEAD: not checkpointed' };
    if (!isPublished(dir, branch)) {
        git(['add', '-A', '--', ...RUNTIME_PATHSPEC], dir);
        return git(['commit', '-F', '-'], dir, { input: message });
    }
    const gitPath = (p) => path.resolve(dir, git(['rev-parse', '--git-path', p], dir).output);
    const tmpIndex = gitPath(`checkpoint-index-${process.pid}`);
    try {
        try { fs.copyFileSync(gitPath('index'), tmpIndex); } catch (e) { /* fresh repo: empty index */ }
        const env = { GIT_INDEX_FILE: tmpIndex };
        const add = git(['add', '-A', '--', ...RUNTIME_PATHSPEC], dir, { env });
        const tree = add.success && git(['write-tree'], dir, { env });
        const commit = tree && tree.success && git(['commit-tree', tree.output, '-p', 'HEAD', '-F', '-'], dir, { input: message });
        if (!commit || !commit.success) return { success: false, output: 'side-ref snapshot failed' };
        return git(['update-ref', '--create-reflog', '-m', 'checkpoint', `refs/checkpoints/${branch}`, commit.output], dir);
    } finally {
        try { fs.unlinkSync(tmpIndex); } catch (e) { /* best-effort */ }
    }
}

function hasStagedChanges(dir) {
    const result = git(['diff', '--cached', '--quiet'], dir);
    return !result.success; // Returns non-zero if there are staged changes
}

function hasRemote(dir) {
    const result = git(['remote'], dir);
    return result.success && result.output.includes('origin');
}

// Path to the busy-lock inside the repo's .git dir. Returns null if the dir
// is not a git repo or .git is unreadable (corrupted submodule, etc.).
function busyLockPath(dir) {
    const gitDir = git(['rev-parse', '--git-dir'], dir);
    if (!gitDir.success) return null;
    const resolved = path.isAbsolute(gitDir.output)
        ? gitDir.output
        : path.join(dir, gitDir.output);
    return path.join(resolved, CLAUDE_BUSY_LOCKFILE);
}

// Returns true if .git/.claude-busy exists and was touched within the stale
// window. The 5-minute window means a forgotten lock file does not silently
// disable checkpoints for the rest of the session.
function isClaudeBusy(dir) {
    const p = busyLockPath(dir);
    if (!p) return false;
    try {
        const stat = fs.statSync(p);
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > CLAUDE_BUSY_STALE_MS) {
            log(`Lock file ${p} is stale (${Math.round(ageMs / 1000)}s old) — ignoring`);
            return false;
        }
        log(`Lock file ${p} present (${Math.round(ageMs / 1000)}s old) — skipping checkpoint`);
        return true;
    } catch (e) {
        return false;
    }
}

// Returns true when the next Bash tool call IS itself a git workflow command.
// We use this both to (a) skip the checkpoint that would race the git call and
// (b) refresh the skip window so subsequent edits in the same workflow are
// also covered.
function isGitWorkflowCommand(toolName, toolInput) {
    if (toolName !== 'Bash') return false;
    const cmd = (toolInput && toolInput.command) || '';
    return GIT_WORKFLOW_PATTERN.test(cmd);
}

function isInGitWorkflowWindow() {
    return Date.now() < gitWorkflowSkipUntil;
}

function openGitWorkflowWindow() {
    gitWorkflowSkipUntil = Date.now() + GIT_WORKFLOW_SKIP_WINDOW_MS;
}

function generateBranchName(sessionId, cwd) {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const baseName = `${CONFIG.branchPrefix}/session-${date}`;

    // Check if base branch exists, if so add a suffix
    const baseExists = git(['rev-parse', '--verify', baseName], cwd).success;
    if (!baseExists) {
        return baseName;
    }

    // Find next available suffix (a, b, c, ...)
    for (let i = 0; i < 26; i++) {
        const suffix = String.fromCharCode(97 + i); // a, b, c, ...
        const branchName = `${baseName}-${suffix}`;
        const exists = git(['rev-parse', '--verify', branchName], cwd).success;
        if (!exists) {
            return branchName;
        }
    }

    // Fallback to random suffix if somehow 26 sessions in one day
    return `${baseName}-${Math.random().toString(36).slice(2, 6)}`;
}

function formatChangeSummary(dir) {
    const status = git(['status', '--porcelain', '--', ...RUNTIME_PATHSPEC], dir);
    if (!status.success) return 'Changes';

    const lines = status.output.split('\n').filter(Boolean);
    const stats = { modified: 0, added: 0, deleted: 0, untracked: 0 };

    for (const line of lines) {
        const code = line.slice(0, 2);
        if (code.includes('M')) stats.modified++;
        else if (code.includes('A')) stats.added++;
        else if (code.includes('D')) stats.deleted++;
        else if (code.includes('?')) stats.untracked++;
    }

    const parts = [];
    if (stats.modified) parts.push(`${stats.modified} modified`);
    if (stats.added) parts.push(`${stats.added} added`);
    if (stats.deleted) parts.push(`${stats.deleted} deleted`);
    if (stats.untracked) parts.push(`${stats.untracked} new`);

    return parts.join(', ') || 'Changes';
}

/**
 * Write a session-handoff marker so the next session-start (any agent) can
 * surface a protected-branch redirect that happened at the prior session's
 * end. The marker lives at `plans/session-handoff/<timestamp>.json` (created
 * on demand) and is agent-agnostic — any tool can read or write here.
 *
 * Schema (intentionally minimal):
 *   {
 *     "schema_version": "1",
 *     "kind": "protected_branch_redirect",
 *     "timestamp": "2026-05-21 08:13:44",
 *     "original_branch": "develop",
 *     "redirected_branch": "claude/session-20260521",
 *     "commit_sha": "9844791...",
 *     "summary": "1 new"
 *   }
 *
 * Bail silently on any I/O error — the commit already landed, the marker
 * is best-effort signal. We never want hook plumbing to fail a session.
 */
function writeHandoffMarker(cwd, marker) {
    try {
        const dir = path.join(cwd, 'plans', 'session-handoff');
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const slug = marker.timestamp.replace(/[: ]/g, '-');
        const filePath = path.join(dir, `${slug}.json`);
        const payload = {
            schema_version: '1',
            kind: 'protected_branch_redirect',
            timestamp: marker.timestamp,
            original_branch: marker.originalBranch,
            redirected_branch: marker.redirectedBranch,
            commit_sha: marker.commitSha,
            summary: marker.summary,
        };
        fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n');
        log(`Handoff marker written: ${filePath}`);
    } catch (err) {
        log(`Failed to write handoff marker (non-fatal): ${err.message}`);
    }
}

/**
 * Read every unprocessed marker in `plans/session-handoff/` and return
 * one short message per marker for the session-start system message.
 *
 * "Unprocessed" = lives at the top level of plans/session-handoff/.
 * Processed markers are moved by the agent to plans/session-handoff/processed/.
 * The hook never deletes markers — that's the agent's responsibility after
 * acting on them, per the AGENTS.md contract.
 *
 * Bail silently on any I/O error.
 */
function readUnprocessedHandoffMarkers(cwd) {
    try {
        const dir = path.join(cwd, 'plans', 'session-handoff');
        if (!fs.existsSync(dir)) return [];
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const messages = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            try {
                const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
                const m = JSON.parse(raw);
                if (m.kind === 'protected_branch_redirect') {
                    messages.push(
                        `Session-handoff marker: prior session redirected commit ${(m.commit_sha || '').slice(0, 7)} ` +
                        `from '${m.original_branch}' to '${m.redirected_branch}' (${m.summary || 'changes'}). ` +
                        `Review plans/session-handoff/${entry.name}, decide if it lands via /reconcile, ` +
                        `then move the marker to plans/session-handoff/processed/.`
                    );
                }
            } catch (err) {
                log(`Skipping malformed handoff marker ${entry.name}: ${err.message}`);
            }
        }
        return messages;
    } catch (err) {
        log(`Failed to read handoff markers (non-fatal): ${err.message}`);
        return [];
    }
}

// Build the correct output JSON for Claude Code hooks
function outputResult(eventName, result) {
    // For PreToolUse: use permissionDecision allow/deny
    if (eventName === 'PreToolUse') {
        const out = {
            hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow'
            }
        };
        if (result.systemMessage) {
            out.hookSpecificOutput.additionalContext = result.systemMessage;
        }
        console.log(JSON.stringify(out));
        process.exit(0);
    }

    // For SessionStart: hookSpecificOutput with additionalContext
    if (eventName === 'SessionStart') {
        const out = {};
        if (result.systemMessage) {
            out.systemMessage = result.systemMessage;
        }
        console.log(JSON.stringify(out));
        process.exit(0);
    }

    // For SessionEnd: no hookSpecificOutput, just top-level fields
    // SessionEnd cannot block termination, only perform cleanup
    if (result.systemMessage) {
        console.log(JSON.stringify({ systemMessage: result.systemMessage }));
    } else {
        console.log(JSON.stringify({}));
    }
    process.exit(0);
}

// =============================================================================
// Session Start Handler
// =============================================================================

function handleSessionStart(hookInput) {
    const cwd = getWorkingDir(hookInput);
    const sessionId = hookInput.session_id || '';

    log(`Session start in: ${cwd}`);

    // Skip on 'clear' reason
    if (hookInput.reason === 'clear') {
        log('Skipping - context clear');
        return outputResult('SessionStart', {});
    }

    // Check if directory exists
    if (!fs.existsSync(cwd)) {
        log(`Directory doesn't exist: ${cwd}`);
        return outputResult('SessionStart', {});
    }

    // Initialize git if not a repo
    if (!isGitRepo(cwd)) {
        if (isAtOrAboveHome(cwd)) {
            log(`Refusing to init git at or above $HOME: ${cwd}`);
            return outputResult('SessionStart', {});
        }
        log('Not a git repo - initializing');
        git(['init'], cwd);
        git(['config', 'user.email', 'claude@session.local'], cwd);
        git(['config', 'user.name', 'Claude Code'], cwd);

        if (hasChanges(cwd)) {
            git(['add', '-A', '--', ...RUNTIME_PATHSPEC], cwd);
            git(['commit', '-m', 'Initial commit'], cwd);
        }

        return outputResult('SessionStart', {
            systemMessage: `Initialized git repository in ${cwd}`
        });
    }

    // Get current branch
    let currentBranch = getCurrentBranch(cwd);
    log(`Current branch: ${currentBranch}`);

    // Collect messages for combined output
    const messages = [];

    // Step 0: Surface unprocessed handoff markers from prior sessions.
    //         These are written by handleSessionEnd when a protected-branch
    //         redirect happened. Agent-agnostic signal: any tool can read
    //         this directory.
    const handoffMessages = readUnprocessedHandoffMarkers(cwd);
    if (handoffMessages.length > 0) {
        messages.push(...handoffMessages);
    }

    // Runtime-created detached checkouts bypass the protected-branch path.
    // Attach them before edits, preserving any unique commit or dirty state.
    let recoveredDetached = false;
    if (currentBranch === 'HEAD') {
        const recovery = recoverDetachedWorktree(cwd, sessionId);
        if (!recovery.success) {
            const message = `Detached worktree recovery did not change repository state (${recovery.reason}). Create a named branch only after verifying the intended base.`;
            console.error(`[git-session] ${message}`);
            return outputResult('SessionStart', { systemMessage: message });
        }
        currentBranch = recovery.branch;
        recoveredDetached = true;
        messages.push(`Recovered detached checkout as '${recovery.branch}' (${recovery.mode}; base ${recovery.baseSha.slice(0, 12)}).`);
    }

    // Step 1: Check for uncommitted changes on protected branch
    if (CONFIG.protectedBranches.includes(currentBranch) && hasChanges(cwd)) {
        log('Uncommitted changes on protected branch');
        messages.push(`Warning: Uncommitted changes on '${currentBranch}'. Consider committing before making changes.`);
        // Don't pull or branch if there are uncommitted changes
        return outputResult('SessionStart', {
            systemMessage: messages.join(' ')
        });
    }

    // Step 2: Pull latest if remote exists and no local changes
    if (!recoveredDetached && CONFIG.autoPull && hasRemote(cwd) && !hasChanges(cwd)) {
        log(`Pulling latest from origin/${currentBranch}`);
        const pullResult = git(['pull', '--ff-only', 'origin', currentBranch], cwd);
        if (pullResult.success && pullResult.output && !pullResult.output.includes('Already up to date')) {
            const firstLine = pullResult.output.split('\n')[0];
            log(`Pulled updates: ${firstLine}`);
            messages.push(`Pulled latest from '${currentBranch}'.`);
        } else if (!pullResult.success) {
            log(`Pull failed (may need manual merge): ${pullResult.output}`);
            messages.push(`Pull failed (may need manual merge).`);
        }
    }

    // Step 3: Create working branch if on protected branch
    if (CONFIG.protectedBranches.includes(currentBranch)) {
        const newBranch = generateBranchName(sessionId, cwd);
        log(`On protected branch - creating '${newBranch}'`);

        const createResult = git(['checkout', '-b', newBranch], cwd);
        if (createResult.success) {
            messages.push(`Created working branch '${newBranch}' from '${currentBranch}'.`);
        } else {
            log(`Could not create branch: ${createResult.output}`);
        }
    }

    // Step 4: Add branch + recent git log context with changed files
    const activeBranch = getCurrentBranch(cwd) || currentBranch;
    const recentLog = git(['log', '--oneline', '--name-only', '-3'], cwd);
    const statusSummary = hasChanges(cwd) ? ' (uncommitted changes)' : '';

    let gitContext = `Branch: ${activeBranch}${statusSummary}`;
    if (recentLog.success && recentLog.output) {
        gitContext += `\nRecent commits:\n${recentLog.output}`;
    }
    messages.push(gitContext);

    // Also write to stderr so it's visible in verbose mode (Ctrl+O)
    const fullContext = messages.join('\n');
    console.error(`[git-session] ${fullContext.replace(/\n/g, '\n[git-session] ')}`);

    return outputResult('SessionStart', {
        systemMessage: fullContext
    });
}

// =============================================================================
// Checkpoint Squash (session-end)
// =============================================================================

const CHECKPOINT_SUBJECT_RE = /^Checkpoint before editing /;

/**
 * Squash contiguous unpushed "Checkpoint before editing X" commits at HEAD
 * into a single commit. Safe by construction:
 *   - never touches protected branches
 *   - only squashes commits whose subject matches CHECKPOINT_SUBJECT_RE
 *   - stops at the first non-checkpoint commit (no interleave)
 *   - refuses if any candidate is already on the remote
 *   - writes refs/checkpoint-recovery/<timestamp> before rewriting history
 *   - bails on any error and leaves the branch untouched
 *
 * Returns { squashed: int, recoveryRef: string|null, message: string }
 */
function squashCheckpoints(cwd, branch) {
    // Never rewrite protected branches.
    if (CONFIG.protectedBranches.includes(branch)) {
        return { squashed: 0, recoveryRef: null, message: `protected branch ${branch}` };
    }

    // Working tree must be clean — otherwise reset --soft would clobber.
    if (hasChanges(cwd)) {
        return { squashed: 0, recoveryRef: null, message: 'working tree dirty' };
    }

    // Determine the boundary of "unpushed": @{upstream} if it exists, else
    // fall back to the merge-base with the first protected branch we find.
    let boundary = null;
    const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd);
    if (upstream.success && upstream.output && upstream.output !== '@{upstream}') {
        boundary = upstream.output;
    } else {
        for (const p of CONFIG.protectedBranches) {
            const mb = git(['merge-base', 'HEAD', p], cwd);
            if (mb.success && mb.output) {
                boundary = mb.output;
                break;
            }
        }
    }
    if (!boundary) {
        return { squashed: 0, recoveryRef: null, message: 'no upstream or protected-branch boundary' };
    }

    // List candidate commits from HEAD back to the boundary (exclusive).
    const range = git(['log', `${boundary}..HEAD`, '--pretty=format:%H%x09%s'], cwd);
    if (!range.success || !range.output) {
        return { squashed: 0, recoveryRef: null, message: 'no unpushed commits' };
    }

    // Walk from HEAD downward; collect contiguous checkpoints.
    const lines = range.output.split('\n');
    const checkpointShas = [];
    let stoppedAtNonCheckpoint = false;
    for (const line of lines) {
        const [sha, ...rest] = line.split('\t');
        const subject = rest.join('\t');
        if (CHECKPOINT_SUBJECT_RE.test(subject)) {
            checkpointShas.push(sha);
        } else {
            stoppedAtNonCheckpoint = true;
            break;
        }
    }

    // Nothing to do.
    if (checkpointShas.length < 2) {
        return { squashed: 0, recoveryRef: null, message: `only ${checkpointShas.length} contiguous checkpoint(s) at HEAD` };
    }

    // Refuse to rewrite anything that's already on the remote. The boundary
    // we used (upstream OR protected merge-base) only proves the candidates
    // are not behind a known stable point — it does NOT prove they're absent
    // from the remote. Be explicit: check each candidate against the actual
    // remote ref for this branch.
    if (hasRemote(cwd)) {
        const remoteRef = git(['rev-parse', `refs/remotes/origin/${branch}`], cwd);
        if (remoteRef.success && remoteRef.output) {
            for (const sha of checkpointShas) {
                const onRemote = git(['merge-base', '--is-ancestor', sha, remoteRef.output], cwd);
                if (onRemote.success) {
                    return {
                        squashed: 0,
                        recoveryRef: null,
                        message: `checkpoint ${sha.slice(0, 12)} is already on origin/${branch}; refusing to rewrite published history`,
                    };
                }
            }
        }
    }

    // The squash target is the parent of the OLDEST checkpoint in our run.
    const oldestCheckpoint = checkpointShas[checkpointShas.length - 1];
    const parentLookup = git(['rev-parse', `${oldestCheckpoint}^`], cwd);
    if (!parentLookup.success) {
        return { squashed: 0, recoveryRef: null, message: `cannot resolve parent of ${oldestCheckpoint}` };
    }
    const squashTarget = parentLookup.output;

    // Safety: make sure HEAD's tree is identical to whatever we'd reach by
    // resetting to squashTarget and re-applying everything. (It is, by
    // definition — all the commits are ancestors of HEAD.) We just sanity
    // check that squashTarget is reachable.
    const reachable = git(['merge-base', '--is-ancestor', squashTarget, 'HEAD'], cwd);
    if (!reachable.success) {
        return { squashed: 0, recoveryRef: null, message: `${squashTarget} is not an ancestor of HEAD` };
    }

    // Write a recovery ref pointing at the current HEAD before we rewrite.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const recoveryRef = `refs/checkpoint-recovery/${branch}-${stamp}`;
    const headSha = git(['rev-parse', 'HEAD'], cwd);
    if (!headSha.success) {
        return { squashed: 0, recoveryRef: null, message: 'cannot resolve HEAD' };
    }
    const refUpdate = git(['update-ref', recoveryRef, headSha.output], cwd);
    if (!refUpdate.success) {
        return { squashed: 0, recoveryRef: null, message: `cannot write recovery ref: ${refUpdate.output}` };
    }

    // Derive a commit message. Cap file list at 10 entries.
    const filesChanged = git(['diff', '--name-only', `${squashTarget}..HEAD`], cwd);
    const fileList = filesChanged.success
        ? filesChanged.output.split('\n').filter(Boolean)
        : [];
    const fileSummary = fileList.length === 0
        ? 'no files'
        : (fileList.length <= 10
            ? fileList.join(', ')
            : `${fileList.slice(0, 10).join(', ')} and ${fileList.length - 10} more`);
    const msgSubject = `chore(checkpoint): squash ${checkpointShas.length} auto-checkpoints`;
    const msgBody = [
        `Squashed ${checkpointShas.length} auto-checkpoint commits from session.`,
        '',
        `Files changed: ${fileSummary}`,
        '',
        `Recovery: pre-squash state at ${recoveryRef} (= ${headSha.output.slice(0, 12)}).`,
        `Restore with: git update-ref refs/heads/${branch} ${recoveryRef}`,
    ].join('\n');
    const fullMsg = `${msgSubject}\n\n${msgBody}`;

    // Soft-reset to the squash target, then commit.
    const reset = git(['reset', '--soft', squashTarget], cwd);
    if (!reset.success) {
        // Roll back the recovery ref since we didn't actually rewrite.
        git(['update-ref', '-d', recoveryRef], cwd);
        return { squashed: 0, recoveryRef: null, message: `reset failed: ${reset.output}` };
    }
    // Write the message to a tempfile and use -F so newlines are preserved
    // verbatim (JSON.stringify shell-escapes them as \n literals — wrong).
    const msgFile = path.join(cwd, '.git', `.checkpoint-squash-msg-${Date.now()}`);
    fs.writeFileSync(msgFile, fullMsg);
    const commit = git(['commit', '--no-verify', '-F', msgFile], cwd);
    try { fs.unlinkSync(msgFile); } catch (e) { /* best-effort */ }
    if (!commit.success) {
        // Best-effort restore.
        git(['reset', '--hard', recoveryRef], cwd);
        return { squashed: 0, recoveryRef: null, message: `commit failed: ${commit.output}` };
    }

    return {
        squashed: checkpointShas.length,
        recoveryRef,
        message: stoppedAtNonCheckpoint
            ? `squashed ${checkpointShas.length} (stopped at non-checkpoint commit)`
            : `squashed ${checkpointShas.length}`,
    };
}

// =============================================================================
// Session End Handler
// =============================================================================

function handleSessionEnd(hookInput) {
    const cwd = getWorkingDir(hookInput);
    const sessionId = hookInput.session_id || '';

    log(`Session end in: ${cwd}`);

    // Skip on 'clear' reason
    if (hookInput.reason === 'clear') {
        log('Skipping - context clear');
        return outputResult('SessionEnd', {});
    }

    // Skip if not a git repo
    if (!isGitRepo(cwd)) {
        log('Not a git repo - skipping');
        return outputResult('SessionEnd', {});
    }

    const startingBranch = getCurrentBranch(cwd);
    let currentBranch = startingBranch;
    const messages = [];
    let handoffMarker = null;  // populated if we redirect off a protected branch

    if (startingBranch === 'HEAD') {
        const hasUncommittedWork = hasChanges(cwd);
        const message = hasUncommittedWork
            ? 'Session ended while detached; nothing was committed. Create a named recovery branch from the current SHA before continuing.'
            : 'Session ended while detached. No changes were committed; create a named branch before continuing work.';
        console.error(`[git-session] ${message}`);
        return outputResult('SessionEnd', { systemMessage: message });
    }

    // 1) If there are uncommitted changes, make a final session-end commit.
    //    SAFETY: if we're on a protected branch (e.g. develop), redirect the
    //    commit to a working branch. The push gate below already refuses to
    //    push protected branches, so a direct commit here would otherwise
    //    leave an orphaned local-only commit on the integration trunk —
    //    invisible to any future session that doesn't manually inspect
    //    `git log origin/develop..develop`. Redirecting preserves the work
    //    AND drops a handoff marker that the next session-start can find.
    if (hasChanges(cwd)) {
        const changeSummary = formatChangeSummary(cwd);

        if (CONFIG.protectedBranches.includes(currentBranch)) {
            const redirectBranch = generateBranchName(sessionId, cwd);
            log(`On protected branch '${currentBranch}' with uncommitted changes — redirecting to '${redirectBranch}'`);
            const checkoutResult = git(['checkout', '-b', redirectBranch], cwd);
            if (!checkoutResult.success) {
                log(`Could not create redirect branch: ${checkoutResult.output}`);
                // Bail loudly rather than commit to the protected branch.
                messages.push(`session-end: could not redirect off '${currentBranch}' — leaving dirty tree intact for human resolution`);
                console.error(`[git-session] ${messages.join(' | ')}`);
                return outputResult('SessionEnd', { systemMessage: messages.join(' ') });
            }
            messages.push(`Redirected session-end commit from '${currentBranch}' to '${redirectBranch}' (protected-branch safety)`);
            currentBranch = redirectBranch;
            handoffMarker = {
                originalBranch: startingBranch,
                redirectedBranch: redirectBranch,
                summary: changeSummary,
            };
        }

        const timestamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
        const commitMsg = `Claude session end: ${changeSummary}\n\nAuto-committed at ${timestamp}`;
        const commitResult = snapshot(cwd, currentBranch, commitMsg);
        if (!commitResult.success) {
            log(`Final commit failed: ${commitResult.output}`);
            // Don't squash if we couldn't commit — state is suspect.
            return outputResult('SessionEnd', {});
        }
        log(`Committed final session-end snapshot: ${changeSummary}`);
        messages.push(`Final session commit: ${changeSummary}`);

        // If we redirected, capture the SHA + write a handoff marker file
        // so the next session-start can surface it (any agent, any tool).
        if (handoffMarker) {
            const shaResult = git(['rev-parse', 'HEAD'], cwd);
            handoffMarker.commitSha = shaResult.success ? shaResult.output.trim() : 'unknown';
            handoffMarker.timestamp = timestamp;
            writeHandoffMarker(cwd, handoffMarker);
            messages.push(`Wrote handoff marker: plans/session-handoff/<timestamp>.json`);
        }
    } else {
        log('No uncommitted changes at session end');
    }

    // 2) Squash any contiguous auto-checkpoints below HEAD into one commit.
    //    Controlled by GIT_HOOK_SQUASH_CHECKPOINTS (default: true).
    const squashEnabled = process.env.GIT_HOOK_SQUASH_CHECKPOINTS !== 'false';
    // Never rewrite a published branch (possible PR head) either.
    if (squashEnabled && !isPublished(cwd, currentBranch)) {
        const squashResult = squashCheckpoints(cwd, currentBranch);
        if (squashResult.squashed > 0) {
            log(`Squashed ${squashResult.squashed} checkpoint commits (recovery: ${squashResult.recoveryRef})`);
            messages.push(`Squashed ${squashResult.squashed} auto-checkpoints. Recovery ref: ${squashResult.recoveryRef}`);
        } else {
            log(`Squash skipped: ${squashResult.message}`);
        }
    }

    // No push, ever (#33): pushing is the agent's explicit `git push`.

    if (messages.length > 0) {
        console.error(`[git-session] ${messages.join(' | ')}`);
    }
    return outputResult('SessionEnd', {});
}

// =============================================================================
// Pre-Edit Checkpoint Handler
// =============================================================================

function handlePreEdit(hookInput) {
    if (!CONFIG.checkpoint) {
        return outputResult('PreToolUse', {});
    }

    const cwd = getWorkingDir(hookInput);
    const toolName = hookInput.tool_name;
    const toolInput = hookInput.tool_input || {};

    log(`Pre-edit checkpoint: ${toolName}`);

    // ─ Skip when the agent is about to run its own git workflow. ─
    // If the next Bash call IS a git workflow command, we must not race it
    // with a checkpoint commit. Open a 60s window so any edits the agent
    // makes between this step and the rest of the workflow (e.g. resolve a
    // merge conflict, then `git commit`) also skip.
    if (isGitWorkflowCommand(toolName, toolInput)) {
        const cmd = (toolInput.command || '').slice(0, 80);
        log(`Git workflow command detected (${cmd}) — opening 60s skip window`);
        openGitWorkflowWindow();
        return outputResult('PreToolUse', {});
    }

    // Already in a git workflow window opened by a recent git workflow call.
    if (isInGitWorkflowWindow()) {
        log('Within git workflow skip window — skipping checkpoint');
        return outputResult('PreToolUse', {});
    }

    // Lock-file skip — for cross-process orchestrators or explicit opt-in.
    // Honored before the file-type filter so a busy lock suppresses checkpoints
    // even on Edit/Write tools that would otherwise unconditionally trigger.
    if (isClaudeBusy(cwd)) {
        return outputResult('PreToolUse', {});
    }

    // Only for Edit, Write, and a narrow set of destructive Bash commands.
    // Git workflow commands are handled above and explicitly NOT in this
    // pattern list — they're skipped, not checkpointed.
    const destructiveTools = ['Edit', 'Write', 'NotebookEdit'];
    if (!destructiveTools.includes(toolName)) {
        if (toolName === 'Bash') {
            const cmd = toolInput.command || '';
            const destructivePatterns = [
                /\brm\s+(-rf?|--recursive)?\s/i,
                /\bmv\s+\S+\s+\S+/, // mv with two args, not `git mv` (handled by workflow skip)
                /^\s*>\s*\S/,        // shell redirect-overwrite at start of command
            ];
            const isDestructive = destructivePatterns.some(p => p.test(cmd));
            if (!isDestructive) {
                return outputResult('PreToolUse', {});
            }
            log(`Destructive bash command detected: ${cmd.slice(0, 50)}`);
        } else {
            return outputResult('PreToolUse', {});
        }
    }

    // Skip if not a git repo
    if (!isGitRepo(cwd)) {
        return outputResult('PreToolUse', {});
    }

    // Skip during rebase / merge / cherry-pick / detached HEAD — committing
    // here strands work on a non-branch ref and breaks history.
    const gitDir = git(['rev-parse', '--git-dir'], cwd).output.trim() || '.git';
    const inProgressMarkers = [
        'rebase-merge', 'rebase-apply',
        'MERGE_HEAD', 'CHERRY_PICK_HEAD',
        'BISECT_LOG', 'REVERT_HEAD',
    ];
    for (const marker of inProgressMarkers) {
        try {
            // path.resolve, not path.join: inside a linked worktree
            // `rev-parse --git-dir` returns an ABSOLUTE path, and join()
            // would concatenate it onto cwd, yielding a path that never
            // exists — the guard would fail open and checkpoint mid-merge.
            if (require('fs').existsSync(require('path').resolve(cwd, gitDir, marker))) {
                log(`Skipping checkpoint - git operation in progress (${marker})`);
                return outputResult('PreToolUse', {});
            }
        } catch (e) { /* best-effort */ }
    }
    const branchRef = git(['symbolic-ref', '-q', 'HEAD'], cwd);
    if (!branchRef.success || !branchRef.output.trim()) {
        log('Skipping checkpoint - detached HEAD');
        return outputResult('PreToolUse', {});
    }

    // Skip if a branch switch / reset / rebase happened in the last 10 seconds.
    // Checkpointing right after a switch can land work on the wrong branch
    // when the working tree carries unstaged changes across the switch.
    const reflog = git(['reflog', '--date=unix', 'HEAD', '-10'], cwd);
    if (reflog.success) {
        const nowSec = Math.floor(Date.now() / 1000);
        const lines = reflog.output.split('\n').slice(0, 10);
        for (const line of lines) {
            const m = line.match(/HEAD@\{(\d+)\}:\s+(checkout|reset|rebase)/);
            if (m) {
                const ts = parseInt(m[1], 10);
                if (nowSec - ts < 10) {
                    log(`Skipping checkpoint - recent ${m[2]} (${nowSec - ts}s ago)`);
                    return outputResult('PreToolUse', {});
                }
                break;
            }
        }
    }

    // Rate limit checkpoints
    const now = Date.now();
    if (now - lastCheckpointTime < CHECKPOINT_COOLDOWN_MS) {
        log('Checkpoint cooldown - skipping');
        return outputResult('PreToolUse', {});
    }

    // Skip if no changes
    if (!hasChanges(cwd)) {
        return outputResult('PreToolUse', {});
    }

    // Get the file being edited
    const targetFile = toolInput.file_path;
    const shortFile = targetFile ? path.basename(targetFile) : 'files';

    const timestamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const commitMsg = `Checkpoint before editing ${shortFile}\n\nAuto-checkpoint at ${timestamp}`;

    const commitResult = snapshot(cwd, getCurrentBranch(cwd), commitMsg);
    if (commitResult.success) {
        lastCheckpointTime = now;
        log(`Checkpoint created before editing ${shortFile}`);
    }

    return outputResult('PreToolUse', {});
}

// =============================================================================
// CLI
// =============================================================================

function showHelp() {
    console.log(`
Git Session Hooks - User-Level Claude Code Integration

LOCATION: ~/.claude/hooks/git-session.js

USAGE:
  node git-session.js [command]

COMMANDS:
  --session-start    Initialize git, create working branch if on main/dev
  --session-end      Commit all changes locally (never pushes)
  --pre-edit         Create checkpoint commit before destructive operations
  --help             Show this help

ENVIRONMENT VARIABLES:
  GIT_HOOK_PROTECTED_BRANCHES  Branches to auto-branch from (default: main,master,dev,develop)
  GIT_HOOK_BRANCH_PREFIX       Auto-branch prefix (default: claude)
  GIT_HOOK_AUTO_PULL           Pull on session start (default: true)
  GIT_HOOK_CHECKPOINT          Checkpoint before edits (default: true)
  GIT_HOOK_VERBOSE             Debug logging (default: false)

BEHAVIOR:
  Session Start:
    - Initialize git if not a repo
    - Pull latest from remote (if no local changes)
    - Create working branch if on protected branch

  Session End:
    - Commit all changes with summary
    - Never pushes; on a published branch (PR head) snapshots to refs/checkpoints/<branch> instead

  Pre-Edit:
    - Create checkpoint commit before destructive operations
    - Triggers on: Edit, Write, NotebookEdit, destructive Bash (rm, git reset, mv, >)
    - Rate-limited to avoid excessive commits (30s cooldown)

CONFIGURATION:
  Add to ~/.claude/settings.json:
  {
    "hooks": {
      "SessionStart": [{ "hooks": [{ "type": "command", "command": "node ~/.claude/hooks/git-session.js --session-start" }] }],
      "SessionEnd": [{ "hooks": [{ "type": "command", "command": "node ~/.claude/hooks/git-session.js --session-end" }] }],
      "PreToolUse": [{ "matcher": "Edit|Write|NotebookEdit|Bash", "hooks": [{ "type": "command", "command": "node ~/.claude/hooks/git-session.js --pre-edit" }] }]
    }
  }
`);
}

// Main
const args = process.argv.slice(2);
const hookInput = readHookInput();

if (args.includes('--help') || args.includes('-h')) {
    showHelp();
    process.exit(0);
}

if (args.includes('--session-start')) {
    handleSessionStart(hookInput);
} else if (args.includes('--session-end')) {
    handleSessionEnd(hookInput);
} else if (args.includes('--pre-edit')) {
    handlePreEdit(hookInput);
} else {
    console.error('Unknown command. Use --help for usage.');
    process.exit(1);
}
