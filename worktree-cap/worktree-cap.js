#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { contentLanded } = require('../lib/squash-landed.js');

const CAP = 10;
/** A checkout touched this recently is someone's live work, not sprawl. */
const ACTIVE_MS = 2 * 60 * 60 * 1000;
/** A PreToolUse call must answer inside its installed 10 s timeout: a host may let a timed-out hook's call through. */
const ADMISSION_MS = 7500;
const GIT_TIMEOUT_MS = 5000;
let admissionDeadline = Infinity;
const timeLeftMs = () => admissionDeadline - Date.now();
const TOKEN_TTL_MS = 2 * 60 * 1000;
const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'worktree-cap');
const NATIVE_CREATE_TOOL = 'mcp__codex_app__create_worktree';
const NATIVE_STATUS_TOOL = 'mcp__codex_app__get_worktree_creation_status';
const NATIVE_OPERATIONS_DIR = path.join(STATE_DIR, 'native-operations');
const AUDIT_FILE = path.join(STATE_DIR, 'native-audit.jsonl');

function fail(message, code = 2) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function readInput() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { fail('cannot read hook input'); }
  const event = process.argv[2];
  if (!raw.trim() && ['codex', 'claude-pretool'].includes(event)) deny(event, 'missing hook payload; worktree creation is denied.');
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
    return value;
  } catch {
    if (['codex', 'claude-pretool'].includes(event)) deny(event, 'malformed hook payload; worktree creation is denied.');
    fail('malformed hook input');
  }
}

function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function runGit(args, cwd) {
  const output = runGitRaw(args, cwd);
  return output === null ? null : output.trim();
}

/** Git's stdout, or null when it failed, overflowed, or admission is out of time (callers treat null as unknown). */
function runGitRaw(args, cwd, input = undefined) {
  const timeout = Math.min(GIT_TIMEOUT_MS, timeLeftMs());
  if (timeout <= 0) return null;
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input, timeout, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

function commonDir(cwd, gitDir = null) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const args = gitDir
    ? ['--git-dir', path.resolve(cwd, gitDir), 'rev-parse', '--git-common-dir']
    : ['-C', cwd, 'rev-parse', '--git-common-dir'];
  const value = runGit(args, cwd);
  if (!value) return null;
  const resolved = path.resolve(cwd, value);
  try { return fs.realpathSync(resolved); } catch { return null; }
}

function repositoryRoot(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  return runGit(['-C', cwd, 'rev-parse', '--show-toplevel'], cwd);
}

function worktreeEntries(common) {
  const output = runGit(['--git-dir', common, 'worktree', 'list', '--porcelain'], common);
  if (typeof output !== 'string') return null;
  if (!output.trim()) return [];
  if (!output.startsWith('worktree ')) return null;
  const entries = output.split(/\n\n+/).filter(Boolean);
  const records = [];
  for (const entry of entries) {
    const lines = entry.split('\n');
    const wt = lines.filter(line => line.startsWith('worktree '));
    const heads = lines.filter(line => line.startsWith('HEAD '));
    if (wt.length !== 1 || !path.isAbsolute(wt[0].slice(9)) || heads.length !== 1 || !/^[0-9a-f]{40,64}$/i.test(heads[0].slice(5))) return null;
    if (lines.some(line => line && !/^(worktree |HEAD |branch |detached|bare|locked|prunable)/.test(line))) return null;
    records.push({ path: wt[0].slice(9), head: heads[0].slice(5), detached: lines.includes('detached') });
  }
  const paths = records.map(record => record.path);
  if (new Set(paths).size !== paths.length) return null;
  return records;
}

function worktreeCount(common) {
  const entries = worktreeEntries(common);
  return entries ? entries.length : null;
}

function verifiedOriginBranches(common) {
  const branches = ['main', 'master', 'dev', 'develop'];
  const remoteOutput = runGit(['--git-dir', common, 'ls-remote', 'origin', ...branches.map(name => `refs/heads/${name}`)], common);
  if (remoteOutput === null) return null;
  const remote = new Map();
  for (const line of remoteOutput.split('\n').filter(Boolean)) {
    const match = line.match(/^([0-9a-f]{40,64})\trefs\/heads\/(main|master|dev|develop)$/i);
    if (!match || remote.has(match[2])) return null;
    remote.set(match[2], match[1].toLowerCase());
  }
  const verified = new Set();
  for (const [branch, remoteSha] of remote) {
    const localSha = runGit(['--git-dir', common, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], common);
    if (localSha && /^[0-9a-f]{40,64}$/i.test(localSha) && localSha.toLowerCase() === remoteSha) verified.add(branch);
  }
  return verified;
}

function integrationRef(common) {
  const verified = verifiedOriginBranches(common);
  if (!verified) return null;
  let production = ['main', 'master'].filter(branch => verified.has(branch));
  if (production.length > 1) {
    const defaultRef = runGit(['--git-dir', common, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], common);
    production = production.filter(branch => defaultRef === `origin/${branch}`);
  }
  if (production.length !== 1) return null;
  const prod = production[0];
  const marker = runGit(['--git-dir', common, 'show', `refs/remotes/origin/${prod}:.reconcile-gate.json`], common);
  if (marker !== null) {
    let config;
    try { config = JSON.parse(marker); } catch { return null; }
    if (config?.model === 'single-trunk') return `refs/remotes/origin/${prod}`;
    if (config?.model !== undefined) return null;
  }
  const integration = ['dev', 'develop'].filter(branch => verified.has(branch));
  return integration.length === 1 ? `refs/remotes/origin/${integration[0]}` : null;
}

function patchIds(patch, cwd) {
  const output = runGitRaw(['patch-id', '--verbatim'], cwd, patch);
  if (output === null) return null;
  return output.split('\n').filter(Boolean).map(line => line.split(/\s+/, 1)[0]);
}

/**
 * Patch ids of the trunk commits that could be this branch's squash merge: those touching exactly the same files. Reading
 * every trunk patch instead overflowed the output buffer on a busy trunk (92 MB over 307 commits) and lost the answer.
 */
function trunkPatchIds(pathname, range, branchFiles) {
  const log = runGitRaw(['-C', pathname, 'log', '--first-parent', '--no-renames', '--no-show-signature', '--name-only', '--pretty=format:%x00%H', range], pathname);
  if (log === null) return null;
  const ids = [];
  for (const block of log.split('\0').filter(Boolean)) {
    const [commit, ...files] = block.split('\n').filter(Boolean);
    if (files.join('\n') !== branchFiles) continue;
    const patch = runGitRaw(['-C', pathname, 'diff', '--no-ext-diff', '--binary', `${commit}^`, commit], pathname);
    const patchId = patch === null ? null : patchIds(patch, pathname);
    if (!patchId) return null;
    ids.push(...patchId);
  }
  return ids;
}

function landedOnIntegration(pathname, target, aheadCount) {
  if (aheadCount === 0) return true;
  const cherry = runGit(['-C', pathname, 'cherry', target, 'HEAD'], pathname);
  if (cherry === null) return null;
  const cherryRows = cherry.split('\n').filter(Boolean);
  const mergeCount = runGit(['-C', pathname, 'rev-list', '--count', '--merges', `${target}..HEAD`], pathname);
  if (!/^\d+$/.test(mergeCount || '')) return null;
  if (cherryRows.length > 0 && Number(mergeCount) === 0 && cherryRows.every(row => row.startsWith('- '))) return true;
  const base = runGit(['-C', pathname, 'merge-base', target, 'HEAD'], pathname);
  if (!base || !/^[0-9a-f]{40,64}$/i.test(base)) return null;
  const branchPatch = runGitRaw(['-C', pathname, 'diff', '--no-ext-diff', '--binary', base, 'HEAD'], pathname);
  if (branchPatch === null) return null;
  if (!branchPatch.trim()) return false;
  const branchIds = patchIds(branchPatch, pathname);
  if (!branchIds || branchIds.length !== 1) return null;
  const branchFiles = runGit(['-C', pathname, 'diff', '--no-renames', '--name-only', base, 'HEAD'], pathname);
  const trunkIds = branchFiles === null ? null : trunkPatchIds(pathname, `${base}..${target}`, branchFiles);
  if (trunkIds === null) return null;
  if (trunkIds.includes(branchIds[0])) return true;
  // Squash/rebase merges that patch-id cannot match: landed when every file the branch changed is identical in trunk.
  return contentLanded(pathname, target, 'HEAD', timeLeftMs);
}

function landingGuidance(target) {
  const branch = target.replace(/^refs\/remotes\/origin\//, '');
  if (branch === 'main' || branch === 'master') {
    return `For this single-trunk repository, land clean work through a feature-branch squash PR to ${branch}; do not reconcile to a dev branch.`;
  }
  return `For this legacy two-trunk repository, after the checkout is clean, run /reconcile to ${branch}.`;
}

/** Null when the checkout's HEAD is provably on the trunk; else a reason string. Unprovable => unresolved (fail closed). */
function unlandedReason(entry, target) {
  const ahead = runGit(['-C', entry.path, 'rev-list', '--count', `${target}..HEAD`], entry.path);
  if (!/^\d+$/.test(ahead || '')) return `${entry.path} (unlanded status unavailable)`;
  if (Number(ahead) === 0) return null;
  const landed = landedOnIntegration(entry.path, target, Number(ahead));
  if (landed === null) return `${entry.path} (landing status unavailable)`;
  return landed ? null : `${entry.path} (${ahead} commit(s) not verified on ${target})`;
}

/**
 * NUL-separated porcelain status, or null when unreadable. Takes no optional locks: a plain `git status` may rewrite the
 * index, and the index mtime is the activity evidence recentlyActive() reads.
 */
function checkoutStatus(pathname) {
  return runGitRaw(['--no-optional-locks', '-C', pathname, 'status', '--porcelain', '--untracked-files=all', '--no-renames', '-z'], pathname);
}

/**
 * 'held' when the checkout is deliberately parked: a .landing-hold naming a reason and a date. Anything else there is
 * 'invalid': only a regular file counts, and it is opened without following a link or waiting on a pipe.
 */
function landingHold(pathname) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const buffer = Buffer.alloc(2000);
  let fd;
  let text;
  try {
    fd = fs.openSync(path.join(pathname, '.landing-hold'), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return 'invalid';
    text = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
  } catch (error) {
    return error.code === 'ENOENT' ? 'none' : 'invalid';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const date = /\d{4}-\d{2}-\d{2}/g;
  const reason = text.replace(date, '').replace(/#\d+/g, '');
  return text.search(date) >= 0 && /\p{L}/u.test(reason) ? 'held' : 'invalid';
}

/** True when HEAD moved, the index was written, or an uncommitted file changed within ACTIVE_MS. A future timestamp proves nothing. */
function recentlyActive(pathname, status) {
  const gitDir = runGit(['-C', pathname, 'rev-parse', '--absolute-git-dir'], pathname);
  const evidence = status.split('\0').filter(Boolean).map(row => path.join(pathname, row.slice(3)));
  if (gitDir) evidence.push(path.join(gitDir, 'logs', 'HEAD'), path.join(gitDir, 'index'));
  const now = Date.now();
  return evidence.some(file => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat !== undefined && stat.mtimeMs <= now + 60 * 1000 && now - stat.mtimeMs < ACTIVE_MS;
  });
}

/** SHAs of every branch on origin right now, read from the remote and not from tracking refs. Unreadable => none. */
function originBranchTips(common) {
  const output = runGit(['--git-dir', common, 'ls-remote', '--heads', 'origin'], common);
  return new Set((output || '').split('\n').filter(Boolean).map(line => line.split('\t')[0]));
}

/** True when origin holds this commit: it is a current branch tip there, or is contained in one that is fetched here. */
function pushedToOrigin(common, head, tips) {
  if (tips.has(head)) return true;
  const containing = runGit(['--git-dir', common, 'for-each-ref', `--contains=${head}`, '--format=%(objectname)', 'refs/remotes/origin/'], common);
  return (containing || '').split('\n').some(tip => tips.has(tip));
}

/**
 * The merge queue's two permanent checkouts are infrastructure, not work. Exempt ONLY by what git can prove, never by a
 * marker the checkout's owner could write: realpath is exactly <repo>/.claude/worktrees/{merge-queue,queue-runner} (so a
 * symlink to it does not qualify), HEAD is detached, HEAD is landed on the trunk, and the checkout is clean (nothing to lose).
 */
function isExemptQueueCheckout(primary, entry, target) {
  if (!entry.detached) return false;
  try {
    const base = path.join(fs.realpathSync(primary), '.claude', 'worktrees');
    const real = fs.realpathSync(entry.path);
    if (real !== path.join(base, 'merge-queue') && real !== path.join(base, 'queue-runner')) return false;
  } catch { return false; }
  // Uncommitted/untracked work would be hidden from the cap; an unreadable status is NOT clean (fail closed).
  if (checkoutStatus(entry.path) !== '') return false;
  return unlandedReason(entry, target) === null;
}

/**
 * Why this checkout blocks a new one, or null. Only stale work that could be lost or forgotten blocks: parked, active,
 * pushed and landed checkouts do not. Signals run cheapest first. An unreadable status blocks unless the checkout is parked.
 */
function blockingReason(entry, common, target, tips) {
  const hold = landingHold(entry.path);
  if (hold === 'held') return null;
  const holdNote = hold === 'invalid' ? '; its .landing-hold needs a reason and a YYYY-MM-DD date' : '';
  const status = checkoutStatus(entry.path);
  if (status === null) return `${entry.path} (status unavailable${holdNote})`;
  if (recentlyActive(entry.path, status)) return null;
  const unlanded = pushedToOrigin(common, entry.head, tips()) ? null : unlandedReason(entry, target);
  if (status) return `${entry.path} (uncommitted changes, idle over 2 hours${holdNote})${unlanded ? ` and ${unlanded}` : ''}`;
  return unlanded && `${unlanded}${holdNote}`;
}

/** Null when a new worktree may be created; else the refusal. Bounded in time; whatever is unread by then blocks. */
function worktreeAdmission(common) {
  const callerDeadline = admissionDeadline;
  admissionDeadline = Math.min(callerDeadline, Date.now() + ADMISSION_MS);
  try { return admissionRefusal(common); } finally { admissionDeadline = callerDeadline; }
}

function admissionRefusal(common) {
  const entries = worktreeEntries(common);
  if (!entries) return 'Cannot reliably inspect linked worktrees; creation is denied.';
  const target = integrationRef(common);
  const exempt = new Set(target ? entries.slice(1).filter(entry => isExemptQueueCheckout(entries[0].path, entry, target)) : []);
  const counted = entries.length - exempt.size;
  if (counted >= CAP) return `Worktree cap reached (${counted}/${CAP}) for this repository.`;
  if (!target) return 'Cannot verify this repository’s authorized integration trunk from current origin refs and policy; inspect origin and the committed policy read-only, then retry only after they are unambiguous.';
  const nonPrimary = entries.slice(1).filter(entry => !exempt.has(entry));
  if (!nonPrimary.length) return null;
  let cachedTips = null;
  const tips = () => (cachedTips ??= originBranchTips(common));
  const unresolved = nonPrimary.map(entry => blockingReason(entry, common, target, tips)).filter(Boolean);
  return unresolved.length
    ? `Stale worktrees block creation: ${unresolved.join('; ')}. For each, do one of: commit and push its branch to origin (a clean, pushed checkout does not block); land it (${landingGuidance(target)}); or park it on purpose with a .landing-hold file holding a reason and a YYYY-MM-DD date. Inspect an unavailable status read-only. Never discard work to clear this; remove only a verified merged, clean, inactive checkout.`
    : null;
}

function ownerIntent(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 100000) return false;
  const text = prompt.toLowerCase();
  const subject = /\b(i|i'm|i am|we|owner|mauricio)\b/.test(text) || /^\s*(please\s+)?(authori[sz]e|approve|allow|create|use|open|start)\b/.test(text);
  const action = /\b(authori[sz]e|approve|allow|create|use|open|start|need)\b/.test(text);
  const target = /\b(work ?trees?|isolat(ed|ion)|separate checkout)\b/.test(text);
  const negated = /\b(don't|do not|never|stop|no)\b.{0,50}\b(work ?trees?|isolat(ed|ion))\b/.test(text);
  return subject && action && target && !negated && !/^\s*(should|could|would|can)\b/.test(text);
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_DIR, 0o700);
}

function stateIdentity(input, common, platform) {
  if (typeof input.session_id !== 'string' || input.session_id.length < 8) return null;
  const codex = platform === 'codex';
  if (codex && (typeof input.turn_id !== 'string' || !input.turn_id)) return null;
  return sha(`${common}\0${input.session_id}\0${codex ? input.turn_id : 'claude-session'}`);
}

function tokenPath(input, common, platform) {
  const identity = stateIdentity(input, common, platform);
  return identity ? path.join(STATE_DIR, `auth-${identity}.json`) : null;
}

function atomicJson(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

function exclusiveJson(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  try { fs.linkSync(tmp, file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

function issueToken(input, platform) {
  if (!ownerIntent(input.prompt)) return;
  const common = commonDir(input.cwd);
  const file = common && tokenPath(input, common, platform);
  if (!file) return;
  ensureStateDir();
  const now = Date.now();
  atomicJson(file, { common_hash: sha(common), created: now, expires: now + TOKEN_TTL_MS, used: false, turn_id: platform === 'codex' ? input.turn_id : null });
}

function consumeToken(input, common, platform) {
  const file = tokenPath(input, common, platform);
  if (!file) return false;
  ensureStateDir();
  let token;
  try { token = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  if (!token || token.common_hash !== sha(common) || token.used || !Number.isFinite(token.expires) || token.expires < Date.now()) return false;
  if (platform === 'codex' && token.turn_id !== input.turn_id) return false;
  token.used = true;
  try { atomicJson(file, token); return true; } catch { return false; }
}

function lockPath(common) { return path.join(common, 'worktree-cap.lock'); }
function lockOwnerFile(lock) { return path.join(lock, 'owner.json'); }

function acquireLock(common, input) {
  const lock = lockPath(common);
  const record = { created: Date.now(), session: sha(String(input.session_id || '')), tool_use_id: input.tool_use_id || null };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let created = false;
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      created = true;
      fs.writeFileSync(lockOwnerFile(lock), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      return record;
    } catch (error) {
      if (created) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} return null; }
      if (error.code === 'ENOENT') return null;
      if (!['EEXIST', 'ENOTDIR'].includes(error.code)) return null;
      // Age alone cannot distinguish a hung command from an abandoned lock.
      // Keep the lock until PostToolUse/native completion releases it.
      return null;
    }
  }
  return null;
}

function readLockOwner(common) {
  try {
    const value = JSON.parse(fs.readFileSync(lockOwnerFile(lockPath(common)), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function updateLockOwner(common, expected, update) {
  const current = readLockOwner(common);
  if (!current || current.session !== expected.session || current.tool_use_id !== expected.tool_use_id) return false;
  atomicJson(lockOwnerFile(lockPath(common)), { ...current, ...update });
  return true;
}

function operationRecordPath(operationHash) {
  return path.join(NATIVE_OPERATIONS_DIR, `operation-${operationHash}.json`);
}

function appendNativeAudit(record) {
  ensureStateDir();
  fs.appendFileSync(AUDIT_FILE, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.chmodSync(AUDIT_FILE, 0o600);
}

function toolInput(input) {
  return input.tool_input && typeof input.tool_input === 'object' && !Array.isArray(input.tool_input)
    ? input.tool_input
    : input.input && typeof input.input === 'object' && !Array.isArray(input.input) ? input.input : {};
}

function toolName(input) { return input.tool_name || input.toolName || ''; }

function nativeCommonDir(input) {
  const args = toolInput(input);
  let root = args.sourceRoot;
  if (root === undefined || root === null || root === '') root = input.cwd;
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  let canonical;
  try {
    canonical = fs.realpathSync(root);
    if (!fs.statSync(canonical).isDirectory()) return null;
  } catch { return null; }
  return repositoryRoot(canonical) ? commonDir(canonical) : null;
}

function responseObject(input) {
  let value = input.tool_response ?? input.tool_result ?? null;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item.text === 'string') {
        try { return JSON.parse(item.text); } catch { /* Continue to other content blocks. */ }
      }
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      if (item && typeof item.text === 'string') {
        try { return JSON.parse(item.text); } catch { /* Continue to structured content. */ }
      }
    }
  }
  return value;
}

function findOperationId(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const key of ['operationId', 'operation_id']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key];
  }
  for (const key of ['structuredContent', 'result', 'data']) {
    const nested = findOperationId(value[key]);
    if (nested) return nested;
  }
  return null;
}

function findTerminalStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.status === 'completed' || value.status === 'failed') return value.status;
  for (const key of ['structuredContent', 'result', 'data']) {
    const nested = findTerminalStatus(value[key]);
    if (nested) return nested;
  }
  return null;
}

function findWorktreePaths(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const paths = [];
  for (const key of ['path', 'worktreePath', 'workspaceDirectory']) {
    if (typeof value[key] === 'string' && path.isAbsolute(value[key])) paths.push(path.normalize(value[key]));
  }
  for (const key of ['paths', 'worktrees']) {
    if (Array.isArray(value[key])) {
      for (const item of value[key]) {
        if (typeof item === 'string' && path.isAbsolute(item)) paths.push(path.normalize(item));
        else if (item && typeof item === 'object') paths.push(...findWorktreePaths(item));
      }
    }
  }
  for (const key of ['structuredContent', 'result', 'data']) paths.push(...findWorktreePaths(value[key]));
  return [...new Set(paths)];
}

function nativeCreatePreflight(input) {
  if (input.agent_id) deny('codex', 'Delegated agents cannot authorize worktree creation.');
  const common = nativeCommonDir(input);
  if (typeof input.tool_use_id !== 'string' || !input.tool_use_id || !common || !stateIdentity(input, common, 'codex')) {
    deny('codex', 'Native worktree request is missing a bound tool, session, turn, or repository identity.');
  }
  if (!acquireLock(common, input)) deny('codex', 'Another worktree request is active for this repository, or its reservation needs recovery.');
  let keepLock = false;
  try {
    const entries = worktreeEntries(common);
    const count = entries ? entries.length : null;
    const admission = worktreeAdmission(common);
    if (admission) deny('codex', admission);
    if (count === null || count >= CAP) deny('codex', 'Cannot verify capacity below the worktree cap.');
    if (!consumeToken(input, common, 'codex')) deny('codex', 'No unexpired owner-intent request is available for this repository and turn.');
    const owner = readLockOwner(common);
    if (!owner || !updateLockOwner(common, owner, {
      native_create: true,
      native_tool_use_hash: sha(input.tool_use_id),
      common_hash: sha(common),
      worktree_count_before: count,
      worktree_paths_before: entries.map(entry => path.normalize(entry.path)),
      operation_hash: null,
    })) deny('codex', 'Could not persist the native worktree reservation.');
    keepLock = true;
  } finally {
    if (!keepLock) releaseLock(common, input);
  }
}

function nativeCreatePost(input) {
  const common = nativeCommonDir(input);
  if (!common) return;
  const owner = readLockOwner(common);
  if (!owner || !owner.native_create || owner.tool_use_id !== (input.tool_use_id || null) || owner.session !== sha(String(input.session_id || ''))) return;
  const result = responseObject(input);
  if (!result) return;
  const operationId = findOperationId(result);
  const status = findTerminalStatus(result);
  const operationHash = operationId ? sha(operationId) : null;
  if (operationHash && status !== 'completed' && status !== 'failed') {
    try {
      fs.mkdirSync(NATIVE_OPERATIONS_DIR, { recursive: true, mode: 0o700 });
      fs.chmodSync(NATIVE_OPERATIONS_DIR, 0o700);
      exclusiveJson(operationRecordPath(operationHash), {
        common_dir: common,
        common_hash: sha(common),
        operation_hash: operationHash,
        tool_use_hash: owner.native_tool_use_hash,
        session_hash: owner.session,
        worktree_count_before: owner.worktree_count_before,
      });
      if (!updateLockOwner(common, owner, { operation_hash: operationHash })) {
        fs.unlinkSync(operationRecordPath(operationHash));
        return;
      }
    } catch { /* Keep the repository lock if operation mapping cannot be persisted. */ }
    return;
  }
  if (operationHash && !updateLockOwner(common, owner, { operation_hash: operationHash })) return;
  const paths = findWorktreePaths(result);
  const visible = nativeWorktreeVisible(common, owner, paths);
  if (status === 'failed' || (status === 'completed' && visible) || (!operationHash && visible)) {
    finishNativeReservation(common, owner, operationHash, status || 'completed', 'post_tool_terminal_readback');
  }
}

function nativeWorktreeVisible(common, owner, returnedPaths = []) {
  const entries = worktreeEntries(common);
  if (!entries) return false;
  const current = entries.map(entry => path.normalize(entry.path));
  const before = Array.isArray(owner.worktree_paths_before) ? owner.worktree_paths_before.map(path.normalize) : [];
  if (returnedPaths.some(candidate => current.includes(path.normalize(candidate)) && !before.includes(path.normalize(candidate)))) return true;
  const added = current.filter(candidate => !before.includes(candidate));
  return added.length === 1;
}

function finishNativeReservation(common, owner, operationHash, status, reason) {
  const current = readLockOwner(common);
  if (!current || !current.native_create || current.native_tool_use_hash !== owner.native_tool_use_hash || current.tool_use_id !== owner.tool_use_id) return false;
  if (operationHash && current.operation_hash !== operationHash) return false;
  appendNativeAudit({ at: new Date().toISOString(), common_hash: sha(common), operation_hash: operationHash || null, tool_use_hash: current.native_tool_use_hash, status, reason });
  fs.rmSync(lockPath(common), { recursive: true });
  if (operationHash) { try { fs.unlinkSync(operationRecordPath(operationHash)); } catch {} }
  return true;
}

function nativeStatusPost(input) {
  const args = toolInput(input);
  const response = responseObject(input);
  const requestedId = args.operationId || args.operation_id;
  const returnedId = response && findOperationId(response);
  const status = response && findTerminalStatus(response);
  if (typeof requestedId !== 'string' || !requestedId || requestedId !== returnedId || !status) return;
  const operationHash = sha(requestedId);
  let record;
  try { record = JSON.parse(fs.readFileSync(operationRecordPath(operationHash), 'utf8')); } catch { return; }
  if (!record || record.operation_hash !== operationHash || record.common_hash !== sha(record.common_dir) || record.session_hash !== sha(String(input.session_id || ''))) return;
  let common;
  try { common = fs.realpathSync(record.common_dir); } catch { return; }
  if (common !== record.common_dir || commonDir(path.dirname(common)) !== common) return;
  const owner = readLockOwner(common);
  if (!owner || owner.operation_hash !== operationHash || owner.native_tool_use_hash !== record.tool_use_hash) return;
  if (status === 'completed') {
    const paths = findWorktreePaths(response);
    if (!nativeWorktreeVisible(common, owner, paths)) return;
  }
  finishNativeReservation(common, owner, operationHash, status, 'matching_status_readback');
}

function recoverNativeReservation(input) {
  const operationId = input.operationId;
  const saved = responseObject({ tool_response: input.savedStatusResponse });
  if (typeof operationId !== 'string' || !operationId || input.reason !== 'operator_verified_terminal_status') fail('recovery requires the exact operationId and reason operator_verified_terminal_status');
  const statusId = saved && findOperationId(saved);
  const status = saved && findTerminalStatus(saved);
  if (statusId !== operationId || !status) fail('saved status response must match the operationId and report completed or failed');
  if (typeof input.sourceRoot !== 'string' || !path.isAbsolute(input.sourceRoot) || typeof input.createToolUseId !== 'string' || !input.createToolUseId) {
    fail('recovery requires the exact sourceRoot and createToolUseId from the native create callback');
  }
  const common = nativeCommonDir({ cwd: input.sourceRoot, tool_input: { sourceRoot: input.sourceRoot } });
  if (!common) fail('recovery sourceRoot does not resolve to a Git repository');
  const operationHash = sha(operationId);
  let record = null;
  try { record = JSON.parse(fs.readFileSync(operationRecordPath(operationHash), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') fail('native operation reservation is malformed'); }
  if (record) {
    if (record.operation_hash !== operationHash || record.common_hash !== sha(record.common_dir)) fail('native operation reservation is malformed');
    let recordedCommon;
    try { recordedCommon = fs.realpathSync(record.common_dir); } catch { fail('reserved repository is unavailable'); }
    if (recordedCommon !== record.common_dir || common !== recordedCommon || commonDir(path.dirname(common)) !== common) fail('reserved repository identity no longer matches');
  }
  const owner = readLockOwner(common);
  if (!owner || !owner.native_create || owner.common_hash !== sha(common)) fail('matching native reservation is unavailable');
  if (owner.native_tool_use_hash !== sha(input.createToolUseId) || owner.tool_use_id !== input.createToolUseId) fail('create tool invocation ID does not match the native reservation');
  if (record && (record.tool_use_hash !== owner.native_tool_use_hash || record.session_hash !== owner.session)) fail('operation record does not match the native create invocation');
  if (owner.operation_hash && owner.operation_hash !== operationHash) fail('native reservation is bound to a different operation');
  if (!owner.operation_hash && !updateLockOwner(common, owner, { operation_hash: operationHash })) fail('could not bind terminal evidence to the native reservation');
  if (status === 'completed' && !nativeWorktreeVisible(common, owner, findWorktreePaths(saved))) fail('completed worktree is not visible in git worktree list');
  if (!finishNativeReservation(common, owner, operationHash, status, 'operator_verified_terminal_status')) fail('native reservation could not be released safely');
}

function releaseLock(common, input) {
  const lock = lockPath(common);
  try {
    const prior = JSON.parse(fs.readFileSync(lockOwnerFile(lock), 'utf8'));
    if (prior.session === sha(String(input.session_id || '')) && prior.tool_use_id === (input.tool_use_id || null)) fs.rmSync(lock, { recursive: true });
  } catch { /* already absent or malformed; stale handling is bounded */ }
}

function deny(event, message) {
  const payload = event === 'claude-pretool' || event === 'codex' ? {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: message },
  } : { decision: 'block', reason: message };
  process.stdout.write(JSON.stringify(payload));
  const error = new Error('hook denied');
  error.denied = true;
  throw error;
}

function shellTokens(command) {
  const tokens = [];
  let token = '';
  let quote = null;
  let escaped = false;
  const push = () => { if (token) tokens.push(token); token = ''; };
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) { token += character; escaped = false; continue; }
    if (quote) {
      if (character === '\\' && quote === '"') { escaped = true; continue; }
      if (character === quote) { quote = null; continue; }
      token += character;
      continue;
    }
    if (character === '\\') { escaped = true; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === '\n' || character === '\r') { push(); tokens.push(';'); continue; }
    if (/\s/.test(character)) { push(); continue; }
    const operator = command.slice(index).match(/^(?:&&|\|\||[;|&])/);
    if (operator) { push(); tokens.push(operator[0]); index += operator[0].length - 1; continue; }
    token += character;
  }
  if (escaped || quote) return null;
  push();
  return tokens;
}

function gitWorktreeAdds(command) {
  if (typeof command !== 'string') return [];
  const tokens = shellTokens(command);
  if (!tokens) return /\bgit\b[^;&|\n]*\bworktree\s+add\b/i.test(command) ? [{ unsupported: true }] : [];
  const operators = new Set(['&&', '||', ';', '|', '&']);
  const containsWorktreeAdd = (start, end) => {
    for (let index = start; index + 1 < end; index += 1) {
      if (tokens[index] === 'worktree' && tokens[index + 1] === 'add') return true;
    }
    return false;
  };
  const hasGitDirectoryOverride = gitIndex => {
    const prefix = tokens.slice(0, gitIndex);
    let start = gitIndex - 1;
    while (start >= 0 && !operators.has(tokens[start])) start -= 1;
    const invocation = tokens.slice(start + 1, gitIndex);
    return prefix.some(token => /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)=/.test(token)) ||
      (invocation.includes('env') && invocation.some(token => /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)=/.test(token)));
  };
  const additions = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const executable = path.basename(tokens[index]).toLowerCase();
    if (executable !== 'git' && executable !== 'git.exe') continue;
    let cursor = index + 1;
    const checkouts = [];
    let gitDir = null;
    let hasCheckoutOption = false;
    let hasGitDirOption = false;
    const environmentTarget = hasGitDirectoryOverride(index);
    while (cursor < tokens.length && !operators.has(tokens[cursor])) {
      const argument = tokens[cursor];
      if (argument === 'worktree' && tokens[cursor + 1] === 'add') {
        additions.push({ checkouts, gitDir, unsupported: environmentTarget || (hasCheckoutOption && hasGitDirOption) });
        break;
      }
      if (argument === '-C' || argument === '--git-dir') {
        const value = tokens[cursor + 1];
        if (!value || operators.has(value)) {
          const end = tokens.findIndex((item, offset) => offset > cursor && operators.has(item));
          const stop = end < 0 ? tokens.length : end;
          if (containsWorktreeAdd(cursor + 1, stop)) additions.push({ unsupported: true });
          break;
        }
        if (argument === '-C') { checkouts.push(value); hasCheckoutOption = true; }
        else { gitDir = value; hasGitDirOption = true; }
        cursor += 2;
        continue;
      }
      if (argument.startsWith('--git-dir=')) {
        gitDir = argument.slice('--git-dir='.length);
        hasGitDirOption = true;
        if (!gitDir) additions.push({ unsupported: true });
        cursor += 1;
        continue;
      }
      if (argument.startsWith('-')) {
        const end = tokens.findIndex((item, offset) => offset > cursor && operators.has(item));
        const stop = end < 0 ? tokens.length : end;
        if (containsWorktreeAdd(cursor + 1, stop)) additions.push({ unsupported: true });
        break;
      }
      break;
    }
  }
  return additions;
}

function isWorktreeRequest(input) {
  const value = input.tool_input || input.input || {};
  const serialized = JSON.stringify(value);
  return /"(?:isolation|isolation_mode)"\s*:\s*"worktree"/i.test(serialized) ||
    /\b(?:--worktree|-w)(?:\s|$)/i.test(value.command || '') ||
    gitWorktreeAdds(value.command).length > 0;
}

function isDirectGitWorktreeAdd(input) {
  return gitWorktreeAdds((input.tool_input || input.input || {}).command).length > 0;
}

function hasMultipleDirectAdds(input) {
  return gitWorktreeAdds((input.tool_input || input.input || {}).command).length > 1;
}

function targetRepository(input) {
  const command = (input.tool_input || input.input || {}).command || '';
  const addition = gitWorktreeAdds(command)[0];
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : null;
  if (!addition) return { cwd, gitDir: null };
  if (addition.unsupported || !cwd) return { unsupported: true };
  const selectedCwd = (addition.checkouts || []).reduce((current, checkout) => path.resolve(current, checkout), cwd);
  const gitDir = addition.gitDir ? path.resolve(selectedCwd, addition.gitDir) : null;
  return { cwd: selectedCwd, gitDir };
}

function preflight(input, event, platform) {
  if (input.agent_id) deny(event, 'Delegated agents cannot authorize worktree creation.');
  if (hasMultipleDirectAdds(input)) deny(event, 'Multiple worktree additions in one shell command are not supported by the worktree cap guard.');
  const target = targetRepository(input);
  if (target.unsupported || !target.cwd) deny(event, 'Cannot safely parse the target repository options; worktree creation is denied.');
  const common = commonDir(target.cwd, target.gitDir);
  if (!common) deny(event, 'Cannot determine the target repository; worktree creation is denied.');
  if (!acquireLock(common, input)) deny(event, 'Another worktree request is being checked for this repository, or its lock needs recovery.');
  let keepLock = false;
  try {
    const admission = worktreeAdmission(common);
    if (admission) deny(event, admission);
    if (!consumeToken(input, common, platform)) deny(event, 'No unexpired owner-intent request is available for this repository and turn.');
    keepLock = true;
  } finally {
    if (!keepLock) releaseLock(common, input);
  }
}

function createClaudeWorktree(input) {
  const root = repositoryRoot(input.cwd);
  const common = commonDir(input.cwd);
  if (!root || !common) fail('cannot determine target repository');
  const record = acquireLock(common, input);
  if (!record) fail('another worktree request is active or the lock needs recovery');
  try {
    const admission = worktreeAdmission(common);
    if (admission) fail(admission);
    if (!consumeToken(input, common, 'claude')) fail('no unexpired owner-intent request is available for this repository');
    const name = typeof input.name === 'string' ? input.name : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name) || name === '.' || name === '..') fail('invalid Claude worktree name');
    const repoName = path.basename(root).replace(/[^A-Za-z0-9._-]/g, '_');
    const target = path.join(os.homedir(), '.claude', 'worktrees', repoName, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const result = spawnSync('git', ['-C', root, 'worktree', 'add', '-b', `codex/${name}-${crypto.randomBytes(4).toString('hex')}`, target], { encoding: 'utf8', timeout: 30000 });
    if (result.error || result.status !== 0) fail(`git worktree add failed${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
    process.stdout.write(`${target}\n`);
  } finally { releaseLock(common, input); }
}

function main() {
  const event = process.argv[2];
  // The clock starts here, not at admission: resolving the repository runs Git too.
  if (['codex', 'claude-pretool'].includes(event)) admissionDeadline = Date.now() + ADMISSION_MS;
  const input = readInput();
  if (event === 'codex-user-prompt') { issueToken(input, 'codex'); return; }
  if (event === 'claude-user-prompt') { issueToken(input, 'claude'); return; }
  if (event === 'claude-worktree-create') { createClaudeWorktree(input); return; }
  if (event === 'recover-native') { recoverNativeReservation(input); return; }
  if (event === 'post-tool' || event === 'claude-post-tool') {
    if (toolName(input) === NATIVE_CREATE_TOOL) { nativeCreatePost(input); return; }
    if (toolName(input) === NATIVE_STATUS_TOOL) { nativeStatusPost(input); return; }
    const target = targetRepository(input);
    const common = target.unsupported ? null : commonDir(target.cwd, target.gitDir);
    if (common) releaseLock(common, input);
    return;
  }
  if (event === 'codex' || event === 'claude-pretool') {
    if (event === 'codex' && toolName(input) === NATIVE_CREATE_TOOL) { nativeCreatePreflight(input); return; }
    const matched = event === 'codex' ? isWorktreeRequest(input) : isDirectGitWorktreeAdd(input);
    if (matched) preflight(input, event, event === 'codex' ? 'codex' : 'claude');
    return;
  }
  fail('unknown hook event');
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    if (error.denied) process.exitCode = 0;
    else {
      process.stderr.write(`worktree-cap: ${error.message}\n`);
      // Fail closed (agent-hooks#68): an internal error on a PreToolUse path must DENY, never fall through to allow.
      if (['codex', 'claude-pretool'].includes(process.argv[2])) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `worktree-cap internal error (${String(error.message).replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}); worktree creation is denied. Fix: inspect the hook's stderr and the state dir (XDG_STATE_HOME).` } }));
      }
      process.exitCode = error.exitCode || 2;
    }
  }
}

module.exports = { ownerIntent, worktreeCount, worktreeAdmission, targetRepository, isWorktreeRequest, commonDir, stateIdentity };
