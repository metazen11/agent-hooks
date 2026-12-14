#!/usr/bin/env node
/**
 * reconcile-gate — strict-block hook for the branching contract.
 *
 * LOCATION: ~/.claude/hooks/reconcile-gate.js (symlinked by install.js)
 *
 * The branching contract (see global CLAUDE.md → "Branching & Integration
 * Process"):
 *
 *   - Production trunk = main (or master)
 *   - Global default: feature branch → squash PR → main, gated by CI,
 *     independent code review and auditor PASS. A human approval gate is opt-in
 *     per repo via GitHub branch protection.
 *   - This hook enforces that only where a repo has opted in (marker on main);
 *     otherwise it keeps the two-trunk rule: PRs ONLY for
 *     `integration-trunk → production-trunk`.
 *
 * A `gh pr create` invocation is refused unless:
 *
 *   1. --base is the production trunk (main or master), AND
 *   2. --head is the integration trunk (dev or develop), UNLESS the repo
 *      opted into single-trunk with `{"model":"single-trunk"}` in
 *      .reconcile-gate.json on the SHA-verified origin/main (any head allowed)
 *
 * Config is trusted only when origin names the repo gh targets. Every segment of a
 * chained command (`;`, `&&`, `||`, `|`, newline) is inspected.
 * Also always denied: `gh pr merge --admin[=..]`, `git push` to main/master
 * (refspec, bare/current-branch, --all/--mirror).
 * NOT covered: MCP tools (e.g. anvil create_pr / git_push) bypass this hook.
 *
 * A repo may add allowed (base, head) pairs via `.reconcile-gate.json`
 * committed on its production trunk (see README → Per-project override);
 * a broken config fails closed.
 *
 * Bypass requires `--force-anyway` anywhere in the command. The bypass is
 * intentionally ugly so it shows up in transcripts and audits.
 *
 * HOOK INPUT (stdin):
 *   {
 *     "hook_event_name": "PreToolUse",
 *     "tool_name": "Bash",
 *     "tool_input": { "command": "gh pr create --base main --head dev" }
 *   }
 *
 * Decision output (stdout):
 *   Allow:
 *     {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *      "permissionDecision":"allow"}}
 *   Deny:
 *     {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *      "permissionDecision":"deny",
 *      "permissionDecisionReason":"<explanation>"}}
 *
 * The hook inspects only `gh pr create`, `gh pr merge --admin` and `git push`
 * segments (programs must be exactly `gh`/`git`, so `mygh pr create` or text
 * in comments/quotes is not matched). Everything else passes through.
 *
 * Known limits (accidental-misuse threat model): not a shell parser. Not
 * understood: `bash -c "..."`, `$(...)`, backticks, wrappers (`env`, `sudo`),
 * aliases. `cd X &&` IS followed for `gh pr create` (marker/origin read from
 * X); push checks still use the hook's cwd (or an absolute `-C`).
 */

// Claude Code treats a hook exit code of 1 (an uncaught crash) as NON-blocking, i.e. fail OPEN.
// Any crash, even at module load, must print the deny JSON and exit 2.
function failClosed(e) {
    try {
        console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: `reconcile-gate internal error, failing closed: ${e && e.message}` } }));
    } finally { process.exit(2); }
}
process.on('uncaughtException', failClosed);
process.on('unhandledRejection', failClosed);
if (process.env.RECONCILE_GATE_TEST_THROW === 'load') throw new Error('forced load exception');

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Constants ────────────────────────────────────────────────

const PROD_TRUNKS = new Set(['main', 'master']);
const INTEGRATION_TRUNKS = new Set(['dev', 'develop']);

const BYPASS_FLAG = '--force-anyway';

// Per-project override: `.reconcile-gate.json` at the repo root, read ONLY
// from the committed production-trunk ref (never the working tree) so that
// widening the gate requires a human-reviewed merge to the production trunk.
// Project rules take precedence over the global default (CLAUDE.md carve-out),
// e.g. a repo whose own contract requires feature-branch → dev PRs.
const PROJECT_CONFIG = '.reconcile-gate.json';
// Remote-tracking refs only: local branches are agent-writable.
const TRUNK_REFS = ['origin/main', 'origin/master'];
const ANY = '*';
const SINGLE_TRUNK = 'single-trunk';
const GH_TIMEOUT_MS = 1500;

// ── Helpers ──────────────────────────────────────────────────

function readHookInput() {
    try {
        const stdin = fs.readFileSync(0, 'utf8');
        if (stdin) return JSON.parse(stdin);
    } catch (e) {
        // No stdin or invalid JSON
    }
    return {};
}

function allow() {
    console.log(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
        },
    }));
    process.exit(0);
}

function deny(reason) {
    console.log(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
        },
    }));
    process.exit(0);
}

/**
 * Split a shell command into segments (on `;`, `&&`, `||`, `|`, `&`, newline;
 * quote-aware) and tokenize each, respecting single and double quotes. Not a
 * full shell parser: backslash escapes, `$(...)`, backticks, `bash -c "..."`,
 * wrappers (`env`, `sudo`) and aliases are NOT understood. The threat model is
 * accidental misuse, not an adversary (who can always use --force-anyway).
 */
function splitSegments(cmd, nested) {
    cmd = stripNonExecutableHereDocs(cmd, nested);
    const segs = [];
    let tokens = [], cur = '', has = false, quote = null;
    const endTok = () => { if (cur !== '' || has) tokens.push(cur); cur = ''; has = false; };
    const endSeg = () => { endTok(); if (tokens.length) segs.push(tokens); tokens = []; };
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (ch === quote) quote = null; else cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch; has = true;
        } else if (ch === ';' || ch === '\n') {
            endSeg();
        } else if (ch === '&' || ch === '|') {
            if (cmd[i + 1] === ch) i++;
            endSeg();
        } else if (/\s/.test(ch)) {
            endTok();
        } else {
            cur += ch;
        }
    }
    endSeg();
    for (const body of commandSubstitutions(cmd)) {
        segs.push(...splitSegments(body, true));
    }
    return segs;
}

function commandSubstitutions(cmd) {
    const bodies = [];
    let quote = null;
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (ch === quote && cmd[i - 1] !== '\\') quote = null;
            continue;
        }
        if (ch === "'") { quote = ch; continue; }
        if (ch === '`') {
            const end = cmd.indexOf('`', i + 1);
            if (end !== -1) { bodies.push(cmd.slice(i + 1, end)); i = end; }
            continue;
        }
        if (cmd.startsWith('$(', i) && cmd[i - 1] !== '\\') {
            let depth = 1, end = i + 2, innerQuote = null;
            for (; end < cmd.length && depth; end++) {
                const c = cmd[end];
                if (innerQuote) { if (c === innerQuote && cmd[end - 1] !== '\\') innerQuote = null; continue; }
                if (c === "'" || c === '"') { innerQuote = c; continue; }
                if (c === '(') depth++;
                else if (c === ')') depth--;
            }
            if (!depth) { bodies.push(cmd.slice(i + 2, end - 1)); i = end - 1; }
        }
    }
    return bodies;
}

// A quoted note passed to `cat <<EOF` is data, not a second shell program.
// Keep executable heredocs (bash/sh/zsh/node) visible to the normal parser.
// The lines kept below are the ones this function has always kept. A quoted body
// is still dropped, but only when the heredoc is also provably inert
// (inertHereDoc, on a line that starts with nothing open). A body that would
// have been dropped and cannot be vouched for is shown instead: defanged and put
// in front, where it is read on its own and cannot change how any other line is
// read. `nested` marks a command-substitution body: the outer command may run
// its output (`eval "$(cat <<'EOF' ..)"`), so no body in it is vouched for.
function stripNonExecutableHereDocs(cmd, nested) {
    const lines = String(cmd || '').split('\n');
    const out = [];
    const shown = [];
    let delimiter = null;
    let delimiterQuoted = false;
    let inert = null;
    let state = NOTHING_OPEN; // what earlier lines left open or unknowable
    for (const line of lines) {
        if (delimiter) {
            if (line.trim() === delimiter) {
                // The shell ends the body at the delimiter exactly (`<<-` strips
                // leading tabs). If it would not end here, the lines that follow
                // are still body text for the shell: vouch for nothing after it.
                if (inert && (inert.tabs ? line.replace(/^\t+/, '') : line) !== delimiter) state = UNKNOWN;
                delimiter = null; delimiterQuoted = false;
            }
            else if (!delimiterQuoted) out.push(line);
            else if (!inert) shown.push(defanged(line));
            continue;
        }
        const marker = hereDocMarker(line);
        inert = null;
        if (marker) {
            const before = line.slice(0, marker.index).trim();
            const first = before.split(/\s+/)[0];
            const executablePipeline = /\|\s*(?:env\s+)?(?:[\w.-]+\/|\/[^\s|;&]+\/|\/)?(?:bash|sh|zsh|node)\b/.test(line);
            if (['cat', 'echo', 'printf', 'tee'].includes(first) && !executablePipeline) {
                delimiter = marker.delimiter;
                delimiterQuoted = marker.quoted;
                if (marker.quoted && !nested && state === NOTHING_OPEN) inert = inertHereDoc(line, marker.index);
            }
        }
        if (!inert) state = line.includes('<<') ? UNKNOWN : shellState(line + '\n', state);
        out.push(line);
    }
    return shown.concat(out).join('\n');
}

function hereDocMarker(line) {
    let quote = null;
    for (let i = 0; i < line.length - 1; i++) {
        const ch = line[i];
        if (quote) { if (ch === quote && line[i - 1] !== '\\') quote = null; continue; }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch !== '<' || line[i + 1] !== '<') continue;
        let j = i + 2;
        if (line[j] === '-') j++;
        while (/\s/.test(line[j] || '')) j++;
        const q = line[j] === "'" || line[j] === '"' ? line[j++] : null;
        const start = j;
        if (q) {
            while (j < line.length && line[j] !== q) j++;
            if (line[j] !== q) return null;
        } else {
            while (/[A-Za-z0-9_.-]/.test(line[j] || '')) j++;
        }
        if (j === start) return null;
        return { index: i, delimiter: line.slice(start, j), quoted: !!q };
    }
    return null;
}

// Body text shown for inspection only. Without quotes, backticks and parentheses
// it cannot open or close a string or a substitution, so the lines after it are
// read as if it were not there; without `cd` it cannot move the directory that
// worktree-write-guard follows.
function defanged(line) {
    return line.replace(/['"`()]/g, '').replace(/\bcd\b/g, 'cd-');
}

// Extra conditions for dropping a quoted body, on top of the first-word and
// shell-pipe checks above. The line must read
//   <plain text> <<[-] '<delimiter>' [> or >> plain file] [# plain comment]
// - Plain text has no quote, backslash, backtick, parenthesis, brace, `#`, `;`,
//   `&` or `|`. With no separator in it the first word is the only command on
//   the line, so the heredoc feeds that command and nothing else.
// - The delimiter is a plain quoted word that ends where the shell ends it.
// - Nothing after it on that line can hand the body on: no pipe, no further
//   command, no process substitution, no descriptor (`>&3`, /dev/fd/3) that an
//   earlier line may have attached to a shell. A LATER line that runs the file
//   the body was written to is not seen here: no file's contents are inspected.
// Returns { tabs } (`<<-` form) or null.
const INERT_REST = /^(?:[ \t]|>>?[ \t]*(?!\/(?:dev|proc)\/)[\w.\/$~+@%,:=-]+(?=[ \t]|$))*(?:#[\w \t.\/$~+@%,:=-]*)?$/;
function inertHereDoc(line, index) {
    const prefix = line.slice(0, index);
    const m = /^<<(-?)[ \t]*(?:'[\w.-]+'|"[\w.-]+")(?=[ \t>]|$)/.exec(line.slice(index));
    if (!m || /['"\\`(){}#;&|]|\/(?:dev|proc)\//.test(prefix) || !INERT_REST.test(line.slice(index + m[0].length))) return null;
    return { tabs: m[1] === '-' };
}

// Shell state after `text` (whole lines without `<<`, each ending in \n) when it
// starts in `state`: NOTHING_OPEN, or an object while a quote or a line
// continuation (trailing backslash, `|`, `&&` or `||`) is open, or UNKNOWN for
// good. '..' and ".." are read exactly as the shell reads them. Everything else
// is an allowlist:
// each command word must be one of HARMLESS (commands that cannot rebind a name
// or attach a later command's output to a shell) or an assignment to a variable
// the shell gives no meaning to. Any other command word, and anything that
// cannot be read exactly (a backtick, $'..', `$(` inside double quotes, a
// parenthesis or brace outside `${NAME}`, a `#` comment containing a quote,
// backslash, backtick, parenthesis or brace), is UNKNOWN.
const NOTHING_OPEN = null;
const UNKNOWN = false;
const HARMLESS = new Set(['cd', 'true', ':', 'mkdir', 'echo', 'printf', 'pwd', 'cat', 'tee', 'touch', 'ls', 'git', 'gh']);
const SPECIAL_NAME = /path|ifs|env|opt|ld_|dyld|ps\d|prompt|home|dotdir|functions|aliases/i;
const WORD = /[^\s;&|<>()]+/y;
function shellState(text, state) {
    if (state === UNKNOWN) return UNKNOWN;
    // dangling: the last thing read is `|`, `&&` or `||`, so the command goes on
    let { quote, command, dangling } = state || { quote: null, command: true, dangling: false };
    let continues = false;
    let assigning = false; // inside NAME=value: the word after it is a command word again
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") { if (ch === "'") quote = null; continue; }
        if (!quote) {
            if (ch === ' ' || ch === '\t') { command = command || assigning; assigning = false; continue; }
            // `;` `&` `|` end a command, unless glued to a redirect (`>&`, `<&`, `>|`).
            // After `|`, `&&` or `||` the command goes on, also across the end of the line.
            if (ch === '\n' || (/[;&|]/.test(ch) && !/[<>]/.test(text[i - 1] || ''))) {
                if (ch === '\n') continues = dangling;
                else dangling = ch === '|' || (ch === '&' && /[&|]/.test(text[i - 1]));
                command = true; assigning = false; continue;
            }
            if (command && ch !== '#') {
                WORD.lastIndex = i;
                const word = WORD.test(text) ? text.slice(i, WORD.lastIndex) : '';
                const name = /^([A-Za-z_]\w*)\+?=/.exec(word);
                if (name ? SPECIAL_NAME.test(name[1]) : !HARMLESS.has(word)) return UNKNOWN;
                command = dangling = false;
                assigning = !!name;
                i += (name ? name[0] : word).length - 1; // the value, if any, is read below
                continue;
            }
        }
        if (ch === '\\') { continues = ++i === text.length - 1; continue; }
        if (ch === '`' || (ch === '$' && text[i + 1] === "'")) return UNKNOWN;
        if (ch === '$' && text[i + 1] === '{') {
            const close = text.indexOf('}', i);
            if (close === -1 || !/^\w+$/.test(text.slice(i + 2, close))) return UNKNOWN;
            i = close;
        } else if (quote) {
            if (ch === '"') quote = null;
            else if (ch === '$' && text[i + 1] === '(') return UNKNOWN;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
        } else if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
            return UNKNOWN;
        } else if (ch === '#' && (i === 0 || /[\s;&|<>]/.test(text[i - 1]))) {
            // A comment (the hook's shells are not interactive): skip to the end
            // of the line unless it holds a character that could leave something open.
            let end = text.indexOf('\n', i);
            if (end === -1) end = text.length;
            if (/['"\\`(){}]/.test(text.slice(i, end))) return UNKNOWN;
            i = end - 1;
        }
    }
    return quote === null && !continues ? NOTHING_OPEN : { quote, command, dangling };
}

/**
 * Reduce one segment to { prog, args, repo, dir }: strip leading VAR=val
 * assignments and git/gh global options (`git -C <dir> -c k=v`, `gh -R <repo>`
 * / `--repo <repo>`). Returns null unless the program is git or gh.
 */
function normalize(tokens) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    const prog = tokens[i];
    if (prog !== 'git' && prog !== 'gh') return null;
    i++;
    let repo, dir; const repos = [];
    while (i < tokens.length) {
        const t = tokens[i];
        if (prog === 'git') {
            if (t === '-C') { dir = tokens[i + 1]; i += 2; continue; }
            if (t === '-c' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') { i += 2; continue; }
            if (t.startsWith('-')) { i++; continue; }
        } else {
            if (t === '-R' || t === '--repo') { repo = tokens[i + 1]; repos.push(repo); i += 2; continue; }
            if (t.startsWith('--repo=')) { repo = t.slice('--repo='.length); repos.push(repo); i++; continue; }
            if (/^-R./.test(t)) { repo = t.slice(2); repos.push(repo); i++; continue; }
        }
        break;
    }
    return { prog, args: tokens.slice(i), repo, repos, dir, assigns: tokens.slice(0, tokens.indexOf(prog)) };
}

/**
 * Extract `--base` and `--head` from tokenized argv. Supports both
 * `--base main` (two tokens) and `--base=main` (one token) forms.
 * Returns { base, head, bypass, repo } — any of which may be undefined / false.
 */
function parseArgs(tokens) {
    let base, head, bypass = false, repo; const repos = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === BYPASS_FLAG) bypass = true;
        else if (t === '-R' || t === '--repo') { repo = tokens[i + 1]; repos.push(repo); }
        else if (t.startsWith('--repo=')) { repo = t.slice('--repo='.length); repos.push(repo); }
        else if (/^-R./.test(t)) { repo = t.slice(2); repos.push(repo); }
        else if (t === '-B' || t === '--base') base = tokens[i + 1];
        else if (t === '-H' || t === '--head') head = tokens[i + 1];
        else if (/^-B./.test(t)) base = t.slice(2);
        else if (/^-H./.test(t)) head = t.slice(2);
        else if (t.startsWith('--base=')) base = t.slice('--base='.length);
        else if (t.startsWith('--head=')) head = t.slice('--head='.length);
    }
    return { base, head, bypass, repo, repos };
}

// The host kills this hook at 5s; keep total git work well under that.
// One total budget for the whole hook: the host kills it at 5s, and every
// segment may shell out. Exhausted => child calls throw => unverifiable => deny.
const DEADLINE = Date.now() + Math.min(4000, Number(process.env.RECONCILE_GATE_DEADLINE_MS) || 4000);
const left = (ms) => { const r = Math.min(ms, DEADLINE - Date.now()); if (r <= 0) throw Object.assign(new Error('reconcile-gate deadline'), { deadline: true }); return r; };
// gh must talk to github.com and to the -R target only, never an env-chosen host/repo.
const CLEAN_ENV = () => { const e = { ...process.env }; for (const k of ['GH_REPO', 'GH_CONFIG_DIR', 'GIT_DIR', 'GIT_WORK_TREE']) delete e[k]; return e; };
const GH_ENV = () => ({ ...CLEAN_ENV(), GH_HOST: 'github.com' });
const GIT_TIMEOUT_MS = 500;
const LS_REMOTE_TIMEOUT_MS = 1200;

function git(cwd, ...args) {
    const last = args[args.length - 1];
    const timeout = typeof last === 'number' ? args.pop() : GIT_TIMEOUT_MS;
    return execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left(timeout), env: CLEAN_ENV(),
    });
}

// owner/repo (lowercased) from a GitHub URL, `HOST/OWNER/REPO` or `OWNER/REPO`.
function ownerRepo(str) {
    const parts = String(str || '').trim().replace(/\.git\/?$/, '').replace(/\/+$/, '').split(/[/:]+/);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase() : null;
}

/**
 * True only when origin's URL names the same GitHub owner/repo gh will target
 * (the -R/--repo value, else `gh repo view`). Any failure, timeout or
 * mismatch is false => two-trunk (fail closed).
 */
function originIsGhTarget(root, repoFlag) {
    try {
        const url = git(root, 'config', '--get', 'remote.origin.url').trim();
        if (!/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]/i.test(url)) return false;
        let target = repoFlag;
        if (!target) {
            target = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
                { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left(GH_TIMEOUT_MS), env: GH_ENV() });
        }
        const a = ownerRepo(url), b = ownerRepo(target);
        return !!a && a === b;
    } catch (e) { return false; }
}

// Parse a trusted config blob into { pairs, singleTrunk } or { error } (fail closed).
function applyConfig(raw, where, pairs) {
    let singleTrunk = false;
    let cfg;
    try { cfg = JSON.parse(raw); } catch (e) { return { error: `${where} is not valid JSON (${e.message})` }; }
    if (!cfg || typeof cfg !== 'object') return { error: `${where} must be a JSON object` };
    const hasModel = cfg.model !== undefined;
    if (hasModel && cfg.model !== SINGLE_TRUNK) {
        return { error: `${where}: "model" must be "${SINGLE_TRUNK}" (got ${JSON.stringify(cfg.model)})` };
    }
    const allowed = cfg.allowed === undefined && hasModel ? [] : cfg.allowed;
    const ok = Array.isArray(allowed) && allowed.every(
        (p) => p && typeof p.base === 'string' && p.base && typeof p.head === 'string' && p.head && p.base !== ANY);
    if (!ok) return { error: `${where}: "allowed" must be an array of {base, head} non-empty strings (base may not be "*")` };
    if (hasModel) for (const b of PROD_TRUNKS) pairs.push({ base: b, head: ANY });
    pairs.push(...allowed);
    singleTrunk = hasModel || allowed.some((p) => PROD_TRUNKS.has(p.base) && p.head === ANY);
    return { pairs, singleTrunk };
}

/**
 * The allowed (base, head) pairs. The default is ALWAYS two-trunk (production
 * trunks × integration trunks). Single-trunk is a POSITIVE opt-in: the
 * project config declares `{"model":"single-trunk"}` (or the equivalent
 * `allowed: [{base:"main", head:"*"}]`). Absence of a dev branch never implies
 * it: offline, shallow clones and forged refs all look like "no dev".
 * A project config (`allowed: [{base, head}]`, head "*" = any) ADDS
 * pairs — it never widens bases and heads independently, so allowing
 * feature → dev does not also allow feature → main.
 *
 * The config is trusted only when committed on the production trunk, found
 * via the git toplevel of cwd, and the command does not target another repo
 * (`--repo`). Fails closed: a config that exists but is unparsable or
 * mistyped returns { error } rather than reverting to the defaults.
 */
function remoteRules(repoFlag, pairs) {
    const m = /^(?:https?:\/\/github\.com\/|github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(String(repoFlag).trim());
    if (!m || m[1].split('/').some((x) => x === '.' || x === '..')) return { pairs, singleTrunk: false };
    let raw;
    try {
        raw = execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw',
            `repos/${m[1]}/contents/${PROJECT_CONFIG}?ref=main`],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left(GH_TIMEOUT_MS), env: GH_ENV() });
    } catch (e) { return { pairs, singleTrunk: false }; } // no marker / unreachable: two-trunk
    return applyConfig(raw, `${PROJECT_CONFIG} @ ${m[1]}:main`, pairs);
}

function resolveRules(cwd, repoFlag) {
    const pairs = [];
    let singleTrunk = false;
    for (const b of PROD_TRUNKS) for (const h of INTEGRATION_TRUNKS) pairs.push({ base: b, head: h });
    let root = null;
    if (cwd) { try { root = git(cwd, 'rev-parse', '--show-toplevel').trim(); } catch (e) { /* not a git dir */ } }
    // -R/--repo names the target. When it is not this checkout's origin (or there
    // is no checkout) the marker is read from the target's origin/main on GitHub.
    if (repoFlag && !(root && originIsGhTarget(root, repoFlag))) return remoteRules(repoFlag, pairs);
    if (!root) return { pairs, singleTrunk };

    // Per candidate trunk: resolve the fully-qualified tracking ref to a sha
    // ONCE, confirm it equals what the real remote holds (refs/remotes/* is
    // locally writable), then read the blob BY THAT SHA so nothing can change
    // between check and read. Untrusted/unreachable candidates are skipped;
    // with none trusted the stricter defaults apply.
    let raw = null, ref = null;
    for (const r of TRUNK_REFS) {
        let sha;
        const branch = r.slice('origin/'.length);
        try { sha = git(root, 'rev-parse', '--verify', '--quiet', `refs/remotes/${r}^{commit}`).trim(); }
        catch (e) { continue; } // this trunk ref does not exist: try the next
        // First EXISTING trunk ref is authoritative: a stale origin/master must
        // never be consulted when origin/main exists but is unverifiable.
        try {
            const remote = git(root, 'ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`, LS_REMOTE_TIMEOUT_MS)
                .split(/\s/)[0];
            if (sha && sha === remote) {
                raw = git(root, 'show', `${sha}:${PROJECT_CONFIG}`);
                ref = r;
            }
        } catch (e) { /* no config / untrusted / offline: two-trunk defaults */ }
        break;
    }
    if (raw === null) return { pairs, singleTrunk };
    // origin could have been repointed (`git remote set-url`) at a repo the
    // agent controls; only trust config when origin names the repo gh targets.
    if (!originIsGhTarget(root, repoFlag)) return { pairs, singleTrunk };

    return applyConfig(raw, `${PROJECT_CONFIG} @ ${ref}`, pairs);
}

// Why a `git push` must be denied, or null. `rest` = args after `push`.
// Denies --all/--mirror outright; any refspec whose destination is main/master
// (`main`, `HEAD:main`, `+x:refs/heads/master`, `:refs/heads/main`), regardless
// of remote name; and pushes that land on the CURRENT branch when it is (or its
// push target is) main/master: bare push, `git push origin`, `... HEAD`,
// `--tags`. Branch/upstream resolution failure (detached HEAD, no upstream) is
// fail-closed. Flags that take a value (`-o x`) may shift positional parsing,
// which errs toward inspecting more.
function pushDenyReason(rest, cwd) {
    if (rest.some((t) => t === '--all' || t === '--mirror')) {
        return 'git push --all/--mirror can update main/master and is never allowed.';
    }
    const pos = rest.filter((t) => !t.startsWith('-'));
    const remote = pos[0], specs = pos.slice(1);
    let usesCurrent = specs.length === 0;
    for (const spec of specs) {
        if (spec === 'HEAD' || spec === '+HEAD') { usesCurrent = true; continue; }
        const dst = spec.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '');
        if (PROD_TRUNKS.has(dst)) return 'direct git push to main/master is never allowed.';
    }
    if (!usesCurrent) return null;
    const fix = ' Push an explicit feature branch (git push -u origin HEAD:<branch>) and open a PR.';
    let branch;
    try { branch = git(cwd, 'symbolic-ref', '--short', 'HEAD').trim(); }
    catch (e) { return 'cannot resolve the current branch (detached HEAD or not a repo), failing closed.' + fix; }
    if (PROD_TRUNKS.has(branch)) return `the current branch is ${branch}; pushing it is never allowed.` + fix;
    if (specs.length === 0) {
        // No refspec: the push target comes from config (push.default=upstream
        // sends `git push origin` to the upstream branch). With no explicit
        // remote an unresolvable target fails closed; with one, only a
        // resolved main/master target denies.
        let up = null;
        try { up = git(cwd, 'rev-parse', '--abbrev-ref', '@{push}').trim(); }
        catch (e) {
            if (e.deadline || e.code === 'ETIMEDOUT') return 'time budget exhausted resolving the push target, failing closed.' + fix;
            if (!remote) return 'cannot resolve the push target of a bare git push, failing closed.' + fix;
        }
        if (up && PROD_TRUNKS.has(up.slice(up.indexOf('/') + 1))) return `the push target is ${up}; never allowed.` + fix;
    }
    return null;
}

const MERGE_ADMIN = 'reconcile-gate: gh pr merge --admin overrides branch protection and is never allowed. ' +
    'Merge only after required checks and reviews pass, without --admin.';

// Gate a `gh pr create` segment. Returns a deny reason or null.
const GH_TARGET_ENV = /GH_(REPO|HOST|ENTERPRISE_TOKEN|CONFIG_DIR)|GIT_(DIR|WORK_TREE)/;

function prCreateDenyReason(args, seg, cwd) {
    const { base, head, bypass, repo, repos } = parseArgs(args);
    // Explicit bypass is allowed but loud — the flag appears in transcripts.
    if (bypass) return null;
    // Anything that can change which repo/host gh targets, or where the
    // command runs, beyond what we resolved: refuse (fail closed).
    const allRepos = [...seg.repos, ...repos].map((r) => String(r).toLowerCase());
    if (new Set(allRepos).size > 1) return 'reconcile-gate: gh pr create names more than one -R/--repo target; give exactly one.';
    if (seg.cdBad) return 'reconcile-gate: cannot verify where this gh pr create runs: use exactly `cd <literal path> && gh pr create ...` ' +
        '(no subshell, braces, pipes, `||`, `&`, or a second cd), or pass -R owner/repo without cd.';
    if (seg.envBad) {
        return 'reconcile-gate: the command sets GH_REPO/GH_HOST/GH_ENTERPRISE_TOKEN/GH_CONFIG_DIR/GIT_DIR/GIT_WORK_TREE or uses ' +
            'export/declare/set -a/source/. , which can change the gh target; use -R owner/repo and run it directly.';
    }
    const eh = process.env.GH_HOST, er = process.env.GH_REPO;
    if ((eh && eh !== 'github.com') || (er && ownerRepo(er) !== ownerRepo(seg.repo || repo))) {
        return 'reconcile-gate: GH_HOST/GH_REPO set in the hook environment points gh away from github.com / the -R target; unset them.';
    }
    if (Date.now() > DEADLINE) return 'reconcile-gate: hook time budget exhausted before the target could be verified (fail closed).';
    // Both --base and --head are required for the gate to evaluate; without
    // them `gh pr create` would prompt interactively, which an agent cannot answer.
    if (!base || !head) {
        return 'reconcile-gate: gh pr create requires --base and --head explicitly ' +
            '(e.g. --base main --head <your-branch>). See global ' +
            'CLAUDE.md → "Branching & Integration Process".';
    }
    const rules = resolveRules(cwd, seg.repo || repo);
    if (rules.error) {
        return `reconcile-gate: invalid project override — ${rules.error}. ` +
            'Fix the file on the production trunk or remove it; the gate fails closed on a broken config.';
    }
    const matches = (p) => p.base === base && (p.head === ANY || p.head === head);
    if (rules.pairs.some(matches)) return null;
    const allowed = rules.pairs.map((p) => `${p.head}→${p.base}`).join(', ');
    return `reconcile-gate: PR ${head}→${base} is not an allowed pair. Allowed: ${allowed}. ` +
        (rules.singleTrunk
            ? 'This repo is single-trunk: PR from your feature branch to main/master, or an allowed pair. '
            : 'Two-trunk rule applies (no single-trunk marker verified on origin/main for the repo gh targets; ' +
              'offline, shallow, repointed-origin or unverifiable git also lands here, fail closed): PRs are ' +
              'allowed only integration-trunk → production-trunk. To opt in to single-trunk, merge ' +
              '{"model":"single-trunk"} as .reconcile-gate.json to main. ') +
        'Override with --force-anyway if intentional.';
}

// ── Main ─────────────────────────────────────────────────────

const ABS_CD = /^\s*cd\s+(\/[^\s;&|(){}`$'"\\<>]*)\s*&&([\s\S]*)$/;
// Read-only/safe `gh pr` subcommands (merge --admin is hard-denied separately); create/new are gated.
const PR_SAFE = new Set(['view', 'list', 'checks', 'diff', 'status', 'comment', 'edit', 'ready', 'close', 'reopen',
    'review', 'checkout', 'merge']);
const PR_CREATE = new Set(['create', 'new']);
// gh built-ins cannot be shadowed by aliases, so only other first words need `gh alias list`.
const GH_BUILTINS = new Set(['pr', 'api', 'run', 'issue', 'repo', 'auth', 'workflow', 'release', 'search', 'status', 'gist', 'alias',
    'config', 'browse', 'cache', 'codespace', 'completion', 'extension', 'gpg-key', 'label', 'org', 'project', 'ruleset',
    'secret', 'variable', 'ssh-key', 'help', 'version', 'attestation', 'agent-task', 'copilot', 'preview']);
const DIRECT = (what) => `reconcile-gate: ${what}: run gh pr <cmd> directly (plain \`gh [-R x] pr <sub>\`, no wrapper, alias, or flags before the subcommand; text that mentions gh pr belongs in a file: use --body-file/-F).`;

// Deny reason for a configured alias word that could reach pr create, or for an unreadable alias list.
function aliasDenial(words) {
    let out;
    try {
        out = execFileSync('gh', ['alias', 'list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            timeout: left(GH_TIMEOUT_MS), env: GH_ENV() });
    } catch (e) { return DIRECT(`cannot read gh aliases to check '${words[0]}'`); }
    for (const line of out.split('\n')) {
        const m = /^([^:\s]+):\s*(.*)$/.exec(line);
        if (!m || !words.includes(m[1])) continue;
        const exp = m[2].trim().split(/\s+/);
        const ok = !m[2].trim().startsWith('!') && GH_BUILTINS.has(exp[0]) && (exp[0] !== 'pr' || (PR_SAFE.has(exp[1]) && exp[1] !== 'merge'));
        if (!ok) return DIRECT(`gh alias '${m[1]}' is a shell alias or can reach pr create`);
    }
    return null;
}

// True when text has an unquoted shell separator or expansion character (single quotes are literal;
// inside double quotes only `$` and backtick expand). A backslash makes the next char literal.
function hasUnquotedShellSyntax(text) {
    let q = null;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q === "'") { if (c === "'") q = null; continue; }
        if (c === '\\') { i++; continue; }
        if (q === '"') { if (c === '"') q = null; else if (c === '$' || c === '`') return true; continue; }
        if (c === "'" || c === '"') q = c;
        else if (';&|\n`$(){}*?[]~'.includes(c)) return true;
    }
    return false;
}

// Quote-aware words: [{ t: text after quote/backslash removal and continuation joining, glob, dollar, cont }]
// per segment (split on unquoted ; & | ( ) newline). No regex is built from the input.
function scanWords(text) {
    const segs = [];
    let words = [], cur = '', glob = false, dollar = false, cont = false, has = false, q = null;
    const endW = () => { if (has) words.push({ t: cur, glob, dollar, cont }); cur = ''; glob = dollar = cont = has = false; };
    const endS = () => { endW(); if (words.length) segs.push(words); words = []; };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
        if (c === '\\') {
            if (text[i + 1] === '\n') { cont = true; has = true; i++; continue; }
            cur += text[i + 1] === undefined ? '' : text[++i]; has = true; continue;
        }
        if (q === '"') { if (c === '"') q = null; else { if (c === '$' || c === '`') dollar = true; cur += c; } continue; }
        if (c === "'" || c === '"') { q = c; has = true; continue; }
        if (';&|()\n'.includes(c)) { endS(); continue; }
        if (/\s/.test(c)) { endW(); continue; }
        if ('*?[]'.includes(c)) glob = true;
        if (c === '$' || c === '`') dollar = true;
        cur += c; has = true;
    }
    endS();
    return segs;
}

// Deny reason for unquoted globs / expansions that can assemble `gh` or `pr` only inside the shell.
// Quoted-delimiter heredoc bodies (inert data, unless fed to a shell) are skipped so prose `?` is fine.
function globDenial(cmd) {
    const lines = [];
    let end = null, shellFed = false;
    for (const line of cmd.split('\n')) {
        if (end !== null) { if (line.trim() === end) { end = null; lines.push(line); } else if (shellFed) lines.push(line); continue; }
        lines.push(line);
        const m = /<<-?[ \t]*(['"])(\w+)\1/.exec(line);
        if (m) { end = m[2]; shellFed = /\b((ba|z|da|k)?sh|eval|source|xargs)\b/.test(line.slice(0, m.index)); }
    }
    const isGh = (t) => /^(\S*\/)?gh$/.test(t);
    const segs = scanWords(lines.join('\n'));
    // The command-word rule applies only when a command word has a DYNAMIC BASENAME (unquoted
    // glob/$/backtick/continuation after the last '/', e.g. `$(printf g)h` splits to `$`), since only
    // then can the shell assemble `gh`. `$J/venv/bin/python` has a literal basename: ordinary work.
    const dynBase = (w) => (w.glob || w.dollar || w.cont) && (w.cont || /[*?[\]$`]/.test(w.t.slice(w.t.lastIndexOf('/') + 1)));
    const cmdWord = (ws) => ws.find((w) => !/^[A-Za-z_]\w*=/.test(w.t));
    // Any unquoted glob anywhere (`env g* pr create`) also keeps the checks below active.
    if (!segs.some((ws) => { const c = cmdWord(ws); return (c && dynBase(c)) || ws.some((w) => w.glob); })) return null;
    for (const words of segs) {
        const ci = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w.t));
        const cw = ci >= 0 ? words[ci] : null;
        if (cw && (cw.glob || cw.dollar || cw.cont)) return 'the command word has an unquoted glob, expansion or line continuation';
        const gi = words.findIndex((w) => isGh(w.t));
        if (gi >= 0 && words.slice(gi + 1).some((w) => w.glob)) return 'an unquoted glob after gh could expand to a subcommand';
        if (words.some((w) => w.glob) && words.some((w) => ['pr', 'create', 'new', 'merge'].includes(w.t))) return 'an unquoted glob next to pr/create could assemble gh pr';
    }
    return null;
}

// ONE rule: if `gh` and `pr` both appear ANYWHERE in the raw command (heredoc bodies and message text
// included), it must be exactly one plain simple command `gh [-R x] pr <safe-sub|create|new>`
// (optionally behind a single absolute `cd /x &&`) with no unquoted shell syntax. Else deny.
function prAllowlistDenial(cmd) {
    const cd = ABS_CD.exec(cmd);
    const body = cd ? cd[2] : cmd;
    const segs = splitSegments(body).map((tk) => tk.map((t) => t.replace(/\\/g, '')));
    const isGh = (t) => /^(\S*\/)?gh$/.test(t);
    // A line continuation (backslash-newline) can assemble `gh`/`pr` only in the shell: refuse when it
    // is in a command that mentions gh once the continuations are joined.
    if (/\\\n/.test(cmd) && /(^|[^\w.-])(\S*\/)?gh(?![\w.-])/.test(cmd.replace(/\\\n/g, ''))) {
        return DIRECT("line continuations aren't allowed; put the command on one line");
    }
    let literalBad = false;
    const gd = globDenial(cmd);
    if (gd) return DIRECT(gd);
    for (const w of segs) {
        // the gh subcommand must be a literal word at EVERY gh token (denies `p?`, `[p]r`, `p*`, `$X`)
        w.forEach((t, i) => {
            if (!isGh(t)) return;
            const n = normalize(w.slice(i));
            const sub = n && n.args.find((x) => !x.startsWith('-'));
            if (sub !== undefined && !/^[a-z][a-z-]*$/.test(sub)) literalBad = true;
        });
    }
    if (literalBad) return DIRECT('the gh subcommand must be a literal word');
    const rawWords = cmd.replace(/[\\'"]/g, '').split(/[\s=!;&|()`{}<>$,:/]+/);
    let involved = rawWords.includes('gh') && rawWords.includes('pr');
    const words = [];
    for (const w of segs) {
        w.forEach((t, i) => {
            if (!isGh(t)) return;
            const a0 = (normalize(w.slice(i)) || { args: [] }).args[0];
            if (a0 && /[$`]/.test(a0)) involved = true; // `gh $SUB create`
            else if (a0 && !a0.startsWith('-') && !GH_BUILTINS.has(a0)) words.push(a0);
        });
    }
    if (involved) {
        if (hasUnquotedShellSyntax(body) || segs.length !== 1) return DIRECT('chained, substituted or expanded command');
        const w = segs[0];
        if (w[0] !== 'gh') return DIRECT('wrapper, assignment or non-gh command');
        const n = normalize(w); // only -R/--repo may sit between gh and pr
        if (!n || n.args[0] !== 'pr') return DIRECT('gh pr must follow gh [-R x] directly');
        const sub = n.args[1];
        if (!PR_SAFE.has(sub) && !PR_CREATE.has(sub)) return DIRECT(`gh pr ${sub || ''} is not an allowed form`);
    }
    return words.length ? aliasDenial(words) : null;
}

// Guardrail (not a boundary): curl/wget/`gh api` aimed at the PR REST endpoints or GraphQL can create, retarget or merge a
// PR without being a `gh pr` command. FAIL CLOSED: such a request is allowed only when it is plainly a read: method GET/HEAD
// (explicit, curl -G, or no method and no body), no file-fed body, no config indirection (-K/--config, wget -e/--config),
// no `--next` (per-URL option reset), and GraphQL only with an explicit GET/HEAD. A script (python requests, a URL in a
// shell variable) is invisible to an argv gate; branch protection plus agent-gate is the real boundary.
const PULLS_API = /(^|\/)repos\/[^/\s]+\/[^/\s]+\/pulls(\/|\?|#|$)/i;
const GRAPHQL_API = /(^|\/)graphql(\/|\?|#|$)/i;
// short options that consume a value (a value must never be parsed as a flag)
const SHORT_VAL = { curl: 'AbcCdDeEFHKmoPQrtTuUwxXyYz', wget: 'oaOietTwQPBDRAXIUl', gh: 'XfFHqtp' };
const BODY_SHORT = { curl: 'dFT', wget: '', gh: 'fF' };
const decoded = (t) => { try { return decodeURIComponent(t); } catch (e) { return t; } };
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'sudo', 'builtin', 'nice', 'timeout', 'xargs', 'stdbuf', 'caffeinate']);

function pullsApiWriteDenial(tokens) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    // Behind a wrapper (env -u X, nice -n 5, ...) its option values are unknowable: fail closed by taking the first client word after it.
    if (i < tokens.length && WRAPPERS.has(path.basename(tokens[i]))) {
        const j = tokens.findIndex((t, k) => k > i && ['curl', 'wget', 'gh'].includes(path.basename(t)));
        if (j < 0) return null;
        i = j;
    }
    const prog = path.basename(tokens[i] || '');
    if (!['curl', 'wget', 'gh'].includes(prog)) return null;
    const args = tokens.slice(i + 1);
    if (prog === 'gh' && args.find((t) => !t.startsWith('-')) !== 'api') return null;
    // parse flags, consuming option values so they are never read as flags; operands = the request destinations
    const operands = [];
    let method = null, body = false, file = false, at = false, get = false, indirect = false, next = false;
    const m = (name, full) => full.startsWith(name) || name.startsWith(full); // long options may be abbreviated: over-match
    const bodyVal = (v) => { body = true; if (/^@|=@/.test(v || '')) at = true; };
    for (let k = 0; k < args.length; k++) {
        const t = args[k];
        if (t === '--') { operands.push(...args.slice(k + 1)); break; }
        if (t.startsWith('--')) {
            const eq = t.indexOf('=');
            const name = (eq < 0 ? t.slice(2) : t.slice(2, eq)).toLowerCase();
            const inline = eq < 0 ? null : t.slice(eq + 1);
            const val = () => (inline !== null ? inline : args[++k] || '');
            if (!name) continue;
            if (name === 'url') operands.push(val());
            else if ((prog !== 'wget' && m(name, 'request')) || (prog !== 'curl' && m(name, 'method'))) method = val().toUpperCase();
            else if (name === 'get') get = true;
            else if (m(name, 'config') || (prog === 'wget' && m(name, 'execute'))) indirect = true;
            else if (m(name, 'next')) next = true;
            else if (m(name, 'input') || m(name, 'upload-file') || m(name, 'post-file') || m(name, 'body-file')) { file = true; body = true; }
            else if (m(name, 'data') || m(name, 'form') || m(name, 'json') || m(name, 'field') || m(name, 'raw-field') || m(name, 'post-data') || m(name, 'body-data')) bodyVal(val());
            continue;
        }
        if (!t.startsWith('-') || t.length === 1) { operands.push(t); continue; }
        {
            for (let c = 1; c < t.length; c++) {
                const ch = t[c];
                if (ch === 'G' && prog === 'curl') { get = true; continue; }
                if (!SHORT_VAL[prog].includes(ch)) continue;
                const rest = t.slice(c + 1);
                const v = rest || args[++k] || '';
                if (ch === 'X' && prog !== 'wget') method = v.toUpperCase();
                else if (ch === 'K' && prog === 'curl') indirect = true;
                else if (ch === 'e' && prog === 'wget') indirect = true;
                else if (ch === 'T' && prog === 'curl') { file = true; body = true; }
                else if (BODY_SHORT[prog].includes(ch)) bodyVal(v);
                break;
            }
        }
    }
    const strip = (t) => t.replace(/^[a-z]+:\/\/[^/]+\//i, '');
    const dest = operands.map(decoded);
    const graphql = dest.some((t) => GRAPHQL_API.test(strip(t)) || (prog === 'gh' && t.toLowerCase() === 'graphql'));
    if (!graphql && !dest.some((t) => PULLS_API.test(strip(t)))) return null;
    let read;
    if (method !== null) read = method === 'GET' || method === 'HEAD';
    else read = !graphql && (get || !body);
    if (read && !indirect && !next && !file && !at) return null;
    return `reconcile-gate: ${prog} request to a PR (/pulls) or GraphQL API endpoint is not provably a read (method=${method || (body && !get ? 'implied POST' : 'unset')}` +
        `${indirect ? ', config indirection' : ''}${next ? ', --next' : ''}${file || at ? ', file-fed body' : ''}): it could create, retarget or merge a PR outside the gate. ` +
        'Use the plain gh pr create/edit/merge command (text via --body-file); reads need an explicit GET. --force-anyway does not apply.';
}

function main() {
    if (process.env.RECONCILE_GATE_TEST_THROW === 'main') throw new Error('forced test exception');
    const input = readHookInput();
    const toolInput = input.tool_input || {};
    if (input.tool_name !== 'Bash') return allow();

    // Every segment of a chained command is inspected (`cd x && gh pr merge --admin`).
    // `cd` is followed ONLY as `cd <literal path> && ...` (one cd, top-level &&, no
    // subshell/braces/pipes/||/&/backticks). Any other cd => cdBad => gh pr create is refused.
    const cmd = toolInput.command || '';
    const plain = (t) => t.replace(/\\/g, '');
    const segTokens = splitSegments(cmd).map((tk) => tk.map(plain));
    // Count directory changes from raw text AND quote-stripped tokens; any disagreement
    // (`'cd'`, `c\d`) or anything but ONE absolute `cd <path> && ...` => cdBad.
    const rawDirs = (cmd.match(/(^|[^\w./-])(cd|pushd|popd|chdir)(\s|$)/g) || []).length;
    const tokDirs = segTokens.reduce((n, tk) => n + tk.filter((t) => /^(cd|pushd|popd|chdir)$/.test(plain(t))).length, 0);
    let cwd = input.cwd, cdBad = false;
    if (rawDirs || tokDirs) {
        const m = ABS_CD.exec(cmd);
        if (rawDirs === 1 && tokDirs === 1 && m && cwd && !/[(){}`|]|\$\(|(^|[^&])&([^&]|$)/.test(m[2])) cwd = path.resolve(cwd, m[1]);
        else cdBad = true;
    }
    // Env/target tricks in ANY token after quote removal, or env-persisting builtins.
    const envBad = GH_TARGET_ENV.test(cmd) || segTokens.some((tk) => tk.some((t) => GH_TARGET_ENV.test(plain(t)))
        || ['export', 'declare', 'typeset', 'source', '.'].includes(plain(tk[0]))
        || (plain(tk[0]) === 'set' && tk.some((t) => /^-\w*a/.test(t))));
    const segs = [];
    for (const tokens of segTokens) {
        const seg = normalize(tokens);
        if (seg) { seg.cwd = cwd; seg.cdBad = cdBad; seg.envBad = envBad; seg.cmd = cmd; segs.push(seg); }
    }
    const isPrCreate = (g) => g.prog === 'gh' && g.args[0] === 'pr' && (g.args[1] === 'create' || g.args[1] === 'new');
    // ALLOWLIST for anything involving `gh ... pr`: only plain `gh [-R x] pr <safe-sub>` or the one
    // gated create/new form. Wrappers, aliases, flags before the subcommand, unknown subcommands: deny.
    // --force-anyway is honoured only inside a plain `gh pr create` (prCreateDenyReason), never here.
    {
        const why = prAllowlistDenial(cmd);
        if (why) return deny(why);
    }

    // Hard denies first, even with --force-anyway: these bypass the review gate.
    for (const tk of segTokens) {
        const why = pullsApiWriteDenial(tk);
        if (why) return deny(why);
    }
    for (const seg of segs) {
        const [a0, a1] = seg.args;
        if (seg.prog === 'gh' && a0 === 'pr' && a1 === 'merge' &&
            seg.args.some((t) => t === '--admin' || t.startsWith('--admin='))) {
            return deny(MERGE_ADMIN);
        }
        if (seg.prog === 'git' && a0 === 'push') {
            let why;
            try { why = pushDenyReason(seg.args.slice(1), seg.dir || input.cwd); }
            catch (e) { why = `internal error (${e.message}), failing closed.`; }
            if (why) return deny(`reconcile-gate: ${why}`);
        }
    }
    for (const seg of segs) {
        if (isPrCreate(seg)) {
            const why = prCreateDenyReason(seg.args.slice(2), seg, seg.dir || seg.cwd);
            if (why) return deny(why);
        }
    }
    if (segs.length && Date.now() > DEADLINE) return deny('reconcile-gate: hook time budget exhausted before every check finished (fail closed).');
    return allow();
}

try { main(); } catch (e) { failClosed(e); }
