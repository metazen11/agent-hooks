# Hooks

Git hooks and agent hooks for development workflows.

## Installation

### On a new machine

```bash
git clone https://github.com/metazen11/agent-hooks.git ~/_CODING/hooks
cd ~/_CODING/hooks

# Install a Claude Code hook: each directory is self-contained.
node iron-rules/install.js          # engineering-rule reminders
node self-update/install.js         # notifies when this repo is behind

# See what a hook does / how to configure it first:
cat iron-rules/README.md
node iron-rules/install.js --help
```

Each installer symlinks the hook into `~/.claude/hooks/` and wires the entry in
`~/.claude/settings.json`. **Restart Claude Code afterwards** — hooks load at
session start. Pass `--no-wire` to symlink without touching settings, and
`--uninstall` to remove cleanly. Installers are idempotent: re-running one is
safe.

The strict-block gates `hf-launch-gate` and `dispatch-gate` default to
symlink-only and require an explicit `--wire`, because enabling something that
can refuse a tool call is an operator decision.

### Staying current

`self-update` checks (read-only) at session start and tells you when this repo
is behind, with the command to update. It never merges on its own. See
[self-update/README.md](self-update/README.md).

### Git hooks (separate)

Run from the repo that should get the `pre-commit` quality checks:

```bash
node ~/_CODING/hooks/pre-commit-hook/install.js --agent=git
~/_CODING/hooks/install.sh     # short form of the same command
```

Inside a clone of this repo the short form is `./install.sh`, which installs
into that clone. `install.sh` only delegates to the installer above and passes
extra arguments through (e.g. `--uninstall`).

This symlinks that repo's `.git/hooks/pre-commit` to the [`pre-commit`](pre-commit)
script here, first copying any existing hook to
`pre-commit.pre-commit-backup-<timestamp>`; `--uninstall --agent=git` removes
the symlink. It writes to `.git/hooks` only, so it has no effect in a repo
where `core.hooksPath` is set, or in a linked worktree, where `.git` is a file.
A fresh clone of this repo has no `core.hooksPath`; once the setup step in
[CONTRIBUTING.md](CONTRIBUTING.md) has pointed it at `.githooks`, git no longer
runs hooks from `.git/hooks` there.

## Branching contract

This repo is **single-trunk**: feature branch → squash PR → `main`, gated by
CI, independent code review and an auditor PASS. Direct pushes to `main` are
refused. A human approval gate is opt-in via GitHub branch protection.

**One-time setup, per machine** (not per clone):

```bash
~/_CODING/hooks/repo-contract/bootstrap.sh
```

After that, every future clone on this machine activates its own hooks
automatically. Working in a single repo, or prefer to do it by hand:

```bash
git config core.hooksPath .githooks
```

Without this step the local pre-push hook is inert — git will not let a clone
activate its own hooks, since that would run a stranger's code on clone.
Server-side branch protection still applies
regardless of local setup.

Full contract, including the emergency override: [CONTRIBUTING.md](CONTRIBUTING.md).

### After the squash merge: clean up

Landing is not finished until the branch and worktree are gone. After the squash merge of a PR, from the **primary** checkout:

```bash
node ~/_CODING/hooks/landing/post-merge-cleanup.js <pr-number|url> [--repo owner/name] [--dry-run]
```

It verifies the PR is `MERGED`, tags `backup/<branch>-final` at the branch head, removes the worktree (refuses and prints the files if it holds uncommitted/untracked work that is not tool scratch), deletes the local branch (only after the tag exists) and the remote branch if still present. It is an explicit step (no auto-trigger; nothing parses merge commands): run it right after the squash merge, from the primary checkout. `node landing/install.js` symlinks it into `~/.claude/hooks` and installs `landing-report.js`, a SessionStart report of `unlanded +N commits` / `prunable` worktrees. Both the report and the `worktree-cap` guard use `lib/squash-landed.js`: a branch whose changed files are all identical in trunk counts as landed, so squash-merged branches stop looking unlanded. Tool scratch (`.playwright-mcp/`, `.git-scratch-*`, `.remember/`, `.claude/`, runtime dirs; one list in `lib/tool-scratch.js`) is never auto-committed by git-session.

## Available Hooks

### pre-commit

Runs before each commit to ensure code quality. See [`pre-commit-hook/`](pre-commit-hook/) for the multi-agent installer.

1. **Simplicity Check** - Detects over-engineering patterns
2. **Security Check** - OWASP-style vulnerability scan (SQL injection, XSS, hardcoded secrets)
3. **Naming Conventions** - Python snake_case/PascalCase, JavaScript camelCase
4. **Test Verification** - Runs related tests for changed files
5. **Documentation** - Docstring coverage, TODO/FIXME flags, line length

### pre-commit-hook (multi-agent installer)

Interactive wizard that installs the pre-commit hook across multiple AI coding agents:

Run from the project being installed into (or pass `--project=/path/to/repo`);
the installer refuses to run from inside its own directory:

```bash
node ~/_CODING/hooks/pre-commit-hook/install.js              # Interactive wizard
node ~/_CODING/hooks/pre-commit-hook/install.js --all        # All detected agents
node ~/_CODING/hooks/pre-commit-hook/install.js --uninstall  # Remove all
```

Supports: **Git** (native hook), **Claude Code** (PreToolUse), **Codex** (AGENTS.md instruction), **Gemini CLI** (GEMINI.md instruction), **Anvil** (.anvil instruction).

Also distributable via: `npx skills add metazen11/hooks@pre-commit-hook`

See [`pre-commit-hook/README.md`](pre-commit-hook/README.md) for full documentation.

## Bypassing Hooks

In emergencies, bypass with:

```bash
git commit --no-verify
```

**Not recommended** - fix the issues instead.

## Agent Hooks

### contracts

Cross-agent engineering contract enforcer. Installs a canonical, numbered rulebook (`engineering-contract.md`) and its mechanical checks so Claude Code, Anvil, Codex, and Gemini all obey the same rules. The PreToolUse hook blocks Write/Edit/Bash violations of §1 (hardcoding), §3 (symptom suppression), §6 (AI attribution), and §7 (destructive operations). Judgment sections (§2, §4, §5, §8) are enforced in code review. Every rule is citable as `CONTRACT §N`.

Run from the project being installed into (or pass `--project=/path/to/repo`);
the installer refuses to run from inside its own directory:

```bash
node ~/_CODING/hooks/contracts/install.js              # Interactive wizard
node ~/_CODING/hooks/contracts/install.js --all        # All detected agents
node ~/_CODING/hooks/contracts/install.js --uninstall  # Remove all
```

Supports: **Claude Code** (PreToolUse hook, deterministic), **Anvil** (CONTRACTS.md instruction), **Codex** (AGENTS.md instruction), **Gemini** (GEMINI.md instruction).

See [`contracts/README.md`](contracts/README.md) for full documentation.

### quality-gate

Three-layer engineering quality gate: JSON Schema contract, validators (Python + Node.js), git pre-commit hook, and GitHub Action CI. Validates agent-produced plans before commit and merge.

```bash
cd quality-gate
node install.js --project=/path/to/repo --all     # Install into target project
node install.js --project=/path/to/repo --uninstall
```

Targets: **git** (schema + validator + hook), **github** (CI workflow), **claude** (CLAUDE.md), **codex** (AGENTS.md), **gemini** (GEMINI.md).

See [`quality-gate/README.md`](quality-gate/README.md) for full documentation.

### plan-refiner

Deterministic plan quality gate. Blocks ExitPlanMode (Claude Code) and plan submission (Anvil) until the plan is refined through a senior engineering checklist. Uses a one-shot `refined_once: true` frontmatter stamp to prevent infinite loops.

Run from the project being installed into (or pass `--project=/path/to/repo`);
the installer refuses to run from inside its own directory:

```bash
node ~/_CODING/hooks/plan-refiner/install.js              # Interactive wizard
node ~/_CODING/hooks/plan-refiner/install.js --all        # All detected agents
node ~/_CODING/hooks/plan-refiner/install.js --uninstall  # Remove all
```

Supports: **Claude Code** (PreToolUse hook, deterministic), **Anvil** (middleware, deterministic), **Codex** (AGENTS.md instruction), **Gemini** (GEMINI.md instruction).

See [`plan-refiner/README.md`](plan-refiner/README.md) for full documentation.

### env-guard

Prevents agents from surfacing `.env` secrets in conversations. Blocks Read/Edit on secret files, returns masked variable names.

```bash
cd env-guard
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

See [`env-guard/README.md`](env-guard/README.md) for full documentation.

### git-session

Automated git workflow for Claude Code sessions. Handles branch management, checkpoints, and session cleanup.

- **SessionStart**: Pull latest, create working branch if on protected branch; recover detached checkouts onto a named branch before work continues
- **PreToolUse**: Checkpoint commit before destructive operations (Edit, Write, rm, etc.)
- **SessionEnd**: Commit all changes locally. Never pushes. On a branch that exists on origin (a possible PR head) the branch is left untouched and the work is snapshotted to `refs/checkpoints/<branch>`; the same applies to pre-edit checkpoints. `.agent-memory-codex/` and `.anvil/` are never checkpointed

Detached checkouts are not created by this hook. At SessionStart, it captures the
current commit and full status, then creates a unique `work/session-*` branch.
The base is selected from `GIT_HOOK_INTEGRATION_BRANCH` (`dev`, `origin/dev`,
or `refs/remotes/origin/dev`) when configured; otherwise a repo declaring
`{"model":"single-trunk"}` uses its unique `origin/HEAD`, while a legacy
two-trunk repo uses the unique `origin/dev` or `origin/develop` ref. If both
legacy refs exist, no target exists, or the repo policy is invalid or
unsupported, the hook leaves repository state unchanged and reports the issue. A
clean checkout that is an ancestor of the target attaches at its tip; dirty
checkouts and unique commits branch from their current SHA. Recovery uses only
`git checkout -b`; it does not pull, reset, rebase, cherry-pick, push, merge,
or delete. If SessionEnd is still detached, it reports that nothing was
committed and gives the named-branch recovery requirement; SessionEnd cannot
block session termination.

Run `git-session/test-detached-recovery.sh` for scratch-repository integration
and regression coverage.

```bash
cd git-session
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

Configure via environment variables: `GIT_HOOK_PROTECTED_BRANCHES`, `GIT_HOOK_AUTO_PULL`, `GIT_HOOK_CHECKPOINT`, `GIT_HOOK_VERBOSE`.

**Checkpoint skip conditions** — to prevent racing the agent's own git operations, the pre-edit checkpoint is suppressed when any of these are true:

| Condition | Source |
|---|---|
| Next Bash tool call starts with `git commit\|push\|pull\|fetch\|rebase\|cherry-pick\|reset\|revert\|checkout\|stash\|merge\|tag\|am\|format-patch\|rev-parse\|switch` | `tool_input.command` inspection — automatic |
| Within 60s of the most recent git workflow Bash call | In-process skip window |
| `.git/.claude-busy` lock file exists with mtime < 5 minutes | Explicit opt-in for orchestrators |
| In-progress rebase / merge / cherry-pick / bisect / revert | `.git/` marker files |
| Detached HEAD or branch switch / reset / rebase within last 10 s | git reflog |
| 30 s cooldown since last checkpoint | In-process timer |

Stale lock files (mtime > 5 min) are ignored — a forgotten `.git/.claude-busy` does not silently disable checkpoints for the rest of the session.

Run `git-session/test-pre-edit-skips.sh` to verify these skip paths end-to-end.

### reconcile-gate

Strict-block PreToolUse hook for the branching contract. Global model: single-trunk (feature branch → squash PR → `main`). The gate allows feature → `main` PRs only where the repo opted in with `{"model":"single-trunk"}` in `.reconcile-gate.json` on the SHA-verified `origin/main` (and origin is the repo gh targets); otherwise it fails closed to two-trunk (`--base` `main`/`master`, `--head` `dev`/`develop`). Always denies `gh pr merge --admin`, `git push` to `main`/`master` (including bare pushes from `main`, `--all`, `--mirror`) in every chained command segment. Bypass with `--force-anyway`.

```bash
cd reconcile-gate
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

See [`reconcile-gate/README.md`](reconcile-gate/README.md) for the full decision matrix. Run `reconcile-gate/test-reconcile-gate.sh` for the 17-case self-test.

### context-primer

Keeps the project + autonomous-agents instruction files in context so the agent starts (and stays) primed on the governing contracts. Time-based, not per-edit:

- **SessionStart**: injects the required instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `coding_requirements.md`, `CONTRIBUTING.md`, `docs/coding-standards.md`, `.autonomous.json` discovered at the repo root/cwd, plus the global `~/.claude/CLAUDE.md`).
- **UserPromptSubmit**: re-injects them every 50 user turns (drift guard); no-op otherwise.
- **PreToolUse** (`Edit|Write|NotebookEdit|Bash`): one-time safety net that fires only if a work session never got the SessionStart injection — silent once primed. Read-only tools are never gated.

```bash
cd context-primer
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

Fails open (never wedges a session). Cadence knob: `REPRIME_EVERY` at the top of `context-primer.js`. See [`context-primer/README.md`](context-primer/README.md) for full documentation.

### output-redact

PostToolUse(Bash) hook that redacts secrets from Bash tool output before the agent sees the raw value. A mechanical filter at the harness layer — because behavioral "never echo secrets" lessons have failed repeatedly (the per-case rationalization step is the leak).

```bash
cd output-redact
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

See [`output-redact/README.md`](output-redact/README.md). Complements `env-guard` (which blocks reads of secret files up front).

### worktree-write-guard

PreToolUse(`Edit|Write|NotebookEdit|Bash`) hook that blocks a worktree-dispatched sub-agent from writing to the main worktree (or running destructive Bash outside its own worktree). Prevents the runaway-subagent incident (`reports/2026-05-24-runaway-subagent-postmortem.md`).

```bash
cd worktree-write-guard
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

See [`worktree-write-guard/README.md`](worktree-write-guard/README.md).

### dispatch-gate

PreToolUse(`Task`) hook that refuses an orchestrator sub-agent dispatch when a branch (`fix/<N>-*`, `feat/<N>-*`, `work/<N>-*`) or worktree for the target GitHub issue already exists — preventing two agents from racing the same files (issue #710).

**Available but not wired by default** — wiring a strict-block gate is an operator decision.

```bash
cd dispatch-gate
node install.js            # symlink only (available, INACTIVE)
node install.js --wire     # also add the PreToolUse(Task) settings entry
node install.js --uninstall
```

See [`dispatch-gate/README.md`](dispatch-gate/README.md).

### hf-launch-gate

PreToolUse(`Bash`) hook that **refuses a paid Hugging Face Jobs launch** (`hf jobs run`, `hf jobs uv run`, or a launcher script invoked WITH `--launch`) unless process preconditions are met: an approved originating GitHub issue with acceptance criteria + a recorded auditor PASS. Enforces AC6 on [metazen11/agent-memory#55](https://github.com/metazen11/agent-memory/issues/55) — an agent nearly launched a paid GPU job with no issue and no audit, on self-certification. Dry-runs (launcher without `--launch`) and read-only subcommands (`hf jobs logs|inspect|ls|ps|cancel`) are NOT blocked. **Fails SAFE** (blocks on error/undeterminable state — a paid job is the blast radius). Override with `--force-anyway` or `HF_LAUNCH_APPROVED=<issue#>` (both logged).

**Available but not wired by default** — wiring a strict-block gate is an operator decision (and avoids changing hook behavior mid-session).

```bash
cd hf-launch-gate
node install.js            # symlink only (available, INACTIVE)
node install.js --wire     # also add the PreToolUse(Bash) settings entry
node install.js --uninstall
```

See [`hf-launch-gate/README.md`](hf-launch-gate/README.md) for the full decision matrix. Run `hf-launch-gate/test-hf-launch-gate.sh` for the 25-case self-test.

### lib/ — shared transcript reader

`lib/transcript.js` counts real user turns for the hooks that throttle by turn
(`iron-rules`, `context-primer`).

It exists because the logic was duplicated and a bug fixed in one copy did not
reach the other: `iron-rules` stopped counting tool results as user turns on
2026-09-19; `context-primer` kept counting them for another week. Claude Code
writes every TOOL RESULT as a `"type":"user"` line, so a naive count overruns
real prompts ~9x and non-uniformly.

It also streams the file in 1 MiB chunks and caches the count by
(inode, size, prefix-fingerprint), instead of reading the whole transcript on
every turn:

| | time | RSS |
|---|---|---|
| old full read | 130 ms | 275 MB |
| new, cold | 124 ms | 109 MB |
| **new, live session (append)** | **0.6 ms** | **42 MB** |

Measured on a 51 MB transcript; all three agree on the same count.

Hooks degrade to silence if `lib/` is absent — they never crash — but the
per-turn throttle stops working, so keep `lib/` alongside the hook directory.
The installers check for it and warn.

Tests: `./lib/test-transcript.sh` (16 cases).

### iron-rules

Injects the canonical non-negotiable engineering rules from
[`iron-rules/IRON-RULES.md`](iron-rules/IRON-RULES.md) into context at session
start and every Nth user turn. The hook parses that file's `## Digest` section;
this README documents the integration and cadence, but does not copy the rules.

- Events: `SessionStart`, `UserPromptSubmit`
- Cadence: `IRON_RULES_EVERY` (default 10)
- Install: `node iron-rules/install.js [--every N]`
- Tests: `./iron-rules/test-iron-rules.sh` (12 cases)

Never blocks; always exits 0; degrades to silence on any failure.

### self-update

Tells you when watched repos have new commits upstream. **Notify-only** — it
fetches read-only and prints the exact `git merge --ff-only` command; it does
not merge on its own. A checkout that lacks commits from `origin/<branch>` is
reported whatever branch it is on (`git-session` parks it on `work/session-*`)
and with a dirty tree; there it gets the count and the reason, not a command.

Even with an explicit `--apply` it is fast-forward only, and refuses on a
dirty tree, wrong branch, missing upstream, diverged history, or an
in-progress rebase/merge/bisect.

- Event: `SessionStart`
- Watched repos: `self-update/repos.json`
- Throttle: `SELF_UPDATE_EVERY_HOURS` (default 24; `0` = always check)
- Install: `node self-update/install.js [--hours N]`
- Manual: `node self-update/self-update.js --check | --apply --now`
- Tests: `./self-update/test-self-update.sh` (35 cases)

### memory-context (legacy)

Injects recent claude-mem observations into session context on startup. Queries the local SQLite database for the 3 most recent memories matching the current project.

```bash
cd memory-context
node install.js            # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

Requires claude-mem plugin with SQLite database at `~/.claude-mem/claude-mem.db`.

> **Note**: Superseded by `agent-memory` (below) which uses Postgres + pgvector for better search and includes its own context injection.

---

### agent-memory

**Moved to standalone repo:** [metazen11/agent-memory](https://github.com/metazen11/agent-memory)

Persistent cross-session memory for AI coding agents. Built as a replacement for [claude-mem](https://github.com/thedotmack/claude-mem) which suffers from PostToolUse hook hangs (120s timeout, fires on every tool call), zombie worker-service processes (50-80+ per session), and ChromaDB segfaults on Apple Silicon. See the [full comparison](https://github.com/metazen11/agent-memory#why-replace-claude-mem) for details.

One command installs everything: Docker, Python venv, model downloads, hooks, MCP server, and skills.

```bash
git clone https://github.com/metazen11/agent-memory.git
cd agent-memory
node install.js
```

See the [agent-memory README](https://github.com/metazen11/agent-memory) for full documentation.

---

## Utilities

### fix-claude-mem.sh (legacy)

Fixes the claude-mem plugin's PostToolUse hook that causes multi-second hangs after every tool call. Removes the problematic hook, kills zombie processes, and optionally cleans up the ChromaDB vector database.

```bash
./fix-claude-mem.sh              # full fix
./fix-claude-mem.sh --status     # check current state
./fix-claude-mem.sh --dry-run    # preview changes
```

Re-run after claude-mem plugin updates. See [`MEMORY.md`](MEMORY.md) for full background.

### `bin/local-gate` — hard local gate for merges to main

Stdlib Python 3 + `gh`. Runs the repo's committed `.local-gate.json` steps on HEAD, writes
`.local-gate/<sha12>.md` evidence (gitignore `.local-gate/`), and posts the `local-gate` commit status on that
exact SHA. Branch protection on `main` requires the `local-gate` context, so every new push needs a fresh run.

```
ln -sf ~/_CODING/hooks/bin/local-gate ~/.local/bin/local-gate   # once per machine
local-gate run            # commit + push first; then run the gate on the pushed HEAD
local-gate post           # re-post HEAD's evidence (e.g. the run finished before the push)
local-gate carry <src> <dst>   # same-tree promotion commit inherits <src>'s success
```

Success only for a full (not `--fast`) run on a clean tree where every step exited 0, every `junit: true`
step wrote junit with > 0 tests and none red, and HEAD/tree did not change during the run. Dirty or partial
runs post nothing; red runs post `failure`. Config format and exit codes: `local-gate --help`.
This repo's own gate: `.local-gate.json` (the same steps as `.github/workflows/test.yml`).
Tests: `bash bin/test-local-gate.sh`.

### `bin/asana` — shared Asana REST CLI

Stdlib-only Python 3, one file. Reads the Asana PAT from the macOS login Keychain
(service `asana-pat`, override with `ASANA_KEYCHAIN_SERVICE`); falls back to `$ASANA_PAT`
(CI/Linux). The token is never printed or placed in argv.

Install (once per machine):

```
ln -sf ~/_CODING/hooks/bin/asana ~/.local/bin/asana   # any dir on PATH
security add-generic-password -U -a "$USER" -s asana-pat -w   # prompts for the PAT
```

Rotation = update that one Keychain item (re-run the `add-generic-password -U` line); no repo or `.env` changes.

Usage: `asana me | get <gid> | comment <gid> (<text>|-|--file F) | create --project <gid> --name <n> [--notes-file F] [--assignee me] | search --workspace <gid> --text <q> | complete <gid>`.
Comments are plain `text` (never `html_text`). Non-2xx prints the Asana error to stderr and exits 1.
Tests: `bash bin/test-asana.sh`.
