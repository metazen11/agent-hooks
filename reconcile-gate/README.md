# reconcile-gate

Strict-block PreToolUse hook that enforces the global branching contract. The global model is single-trunk (feature branch → squash PR → `main`); the hook enforces it only where a repo opts in with a marker on `main`, and otherwise keeps the two-trunk rule (PRs only `dev` → `main`).

## What it does

Every Bash tool call is inspected. If the command starts with `gh pr create`, the hook reads `--base` and `--head` (also `-B`/`-H` and `--base=…`/`--head=…` forms) and refuses the call unless `--base` is `main` or `master` (the production trunk) AND:

- **two-trunk (default, fail closed)**: `--head` must be `dev` or `develop`.
- **single-trunk (positive opt-in)**: `.reconcile-gate.json` declares `{"model":"single-trunk"}` (the legacy `{"allowed":[{"base":"main","head":"*"}]}` is equivalent) and is committed on the SHA-verified `origin/main`/`origin/master` (see below). Then any `--head` may target `main`/`master`.

Absence of a `dev`/`develop` branch does **not** imply single-trunk: offline, shallow clones (`actions/checkout`) and forged local refs all look like "no dev", so detection by absence would fail open. A missing, malformed, unverifiable (ls-remote failure/timeout), working-tree-only or feature-branch-only config keeps the two-trunk rule.

**Origin must be the repo gh targets.** Config is trusted only if `remote.origin.url` names the same GitHub `owner/repo` that gh will act on (`-R`/`--repo` if given, else `gh repo view`, 1500ms timeout). A repointed origin (`git remote set-url`), a gh failure/timeout, or a non-GitHub URL means two-trunk. Only the first existing trunk ref is consulted (`origin/main`; `origin/master` only when `origin/main` does not exist), so a stale `origin/master` marker is never used.

**Every segment is inspected.** The command is split on `;`, `&&`, `||`, `|`, `&` and newlines (quote-aware); per segment, leading `VAR=val` and git/gh global options (`git -C <dir> -c k=v`, `gh -R <repo>`) are stripped before matching, so `cd x && gh pr merge 5 --admin` and `FOO=1 git push origin main` are caught, and `cd x && gh pr create ...` is gated.

Always denied (even with `--force-anyway`):
- `gh pr merge --admin` / `--admin=true`;
- `git push` with a refspec targeting `main`/`master` (`main`, `HEAD:main`, `+x:refs/heads/master`, `:refs/heads/main`), **regardless of remote name** (conservative);
- `git push --all` / `--mirror`;
- a push that lands on the current branch (bare `git push`, `git push origin`, `... HEAD`, `--tags`) when that branch, or the bare push's `@{push}` target, is `main`/`master`. Detached HEAD or an unresolvable branch/upstream fails closed (use `git push -u origin HEAD:<branch>`).

**Residual risks:** the threat model is accidental misuse, not an adversary: an adversarial agent can still use `--force-anyway` or evade the splitter (`bash -c "..."`, `$(...)`, wrappers like `env`/`sudo`, aliases; `cd` targets and relative `-C` paths are not followed, so branch/upstream/origin checks use the hook's cwd (or an absolute `-C`)). Flags that take a value (`git push -o x`) can shift positional parsing. Non-JSON stdin falls through to the host default (pre-existing). MCP tools (e.g. anvil `create_pr` / `git_push`) are not Bash calls and bypass this hook entirely. Close that with GitHub branch protection (required reviews and checks, `enforce_admins`), which is server-side.

Human approval is opt-in per repo through GitHub branch protection (required approving reviews on `main`, optionally CODEOWNERS), not through this hook. Agents never approve or merge in a human-gated repo.

Bypass: append `--force-anyway` anywhere in the command. The flag is visible in transcripts and audits.

All other Bash calls and all non-Bash tool calls pass through unchanged.

### Writing prose that mentions a gated command

Text is not a command, but the hook only knows that in two cases:

- **Use a file-writing tool** (Write/Edit) for notes, issue bodies and commit messages, then pass the file (`gh issue create --body-file f`, `git commit -F f`). Nothing in a file is inspected.
- **Or use a plain quoted heredoc, first on its line:** `cat > notes.md <<'EOF'` … `EOF`, also `cat <<'EOF' > notes.md` and `tee notes.md <<'EOF'`. The body is treated as data only when all of this holds: `cat`/`echo`/`printf`/`tee` is the first and only command on the line; nothing before `<<` is quoted, escaped or grouped; the delimiter is a quoted plain word; only `> file` / `>> file` (not a descriptor such as `>&2`) or a plain comment follows it; the terminator is the delimiter exactly; and every earlier line of the command uses only `cd`, `true`, `:`, `mkdir`, `echo`, `printf`, `pwd`, `cat`, `tee`, `touch`, `ls`, `git`, `gh` and plain variable assignments.

Everything else is deliberately **not** recognised, because a shell may run the body: a **chained** heredoc (`cd repo && cat > f <<'EOF'`), a pipe or second command after it, a quoted file name before `<<`, a heredoc inside `$(...)`, or one that follows a loop, a function definition, `eval`, `source`, `export` and the like. Such a body is inspected with quotes, backticks and parentheses removed: a line (or a `;` / `&&` part of one) that starts with a gated command is denied, also when the command is wrapped in backticks, while a mention in the middle of a sentence is not. Put the heredoc on its own line, or write the file with a tool.

Not covered, here or anywhere in this hook: a later line that runs a file the heredoc wrote (`cat > x.sh <<'EOF'` … `EOF`, then `sh x.sh`). The contents of files are never inspected.

## Per-project override

A repo whose own contract defines an additional PR flow (e.g. feature branch → `dev`) can add allowed pairs in `.reconcile-gate.json` at its root:

```json
{ "allowed": [{ "base": "dev", "head": "*" }] }
```

- Pairs are **added** to the defaults; `head: "*"` = any head. `base` may not be `"*"`. Pairs are explicit, so in a two-trunk repo allowing feature → `dev` does not allow feature → `main`.
- Trusted only when **committed on the production trunk** (remote-tracking `origin/main` or `origin/master`; local branches are agent-writable and ignored; the tracking ref must also equal the real remote via `git ls-remote`, so offline or forged refs fall back to the stricter defaults) — the working tree is never read, so widening needs a human-reviewed merge.
- Ignored outside a git repo and when the command passes `--repo`/`-R`.
- Fails closed: invalid JSON or schema denies every `gh pr create` in that repo.
- `--force-anyway` remains the per-call escape.

## Why

See the global `CLAUDE.md` → **Branching & Integration Process (CONTRACT)** section. Short version:

- Single-trunk (opt-in marker): every change is a feature-branch PR to `main`, merged only after CI, independent code review and auditor PASS.
- Two-trunk (fail-closed default): routine agent work lands on `dev` via `/reconcile`, no PR; the only sanctioned PR is `dev → main`.
- Either way, opening the wrong kind of PR becomes an explicit, audited decision.

## Install

```bash
cd reconcile-gate
node install.js          # symlinks into ~/.claude/hooks/ + patches settings
node install.js --uninstall
```

After install, restart Claude Code to activate.

## Self-test

```bash
./reconcile-gate/test-reconcile-gate.sh
```

Runs 309 cases covering allow/deny paths, the per-project override, the single-trunk opt-in (shallow clone, ls-remote failure, forged ref, repointed origin, gh failure, stale master marker, working-tree/feature-branch-only and malformed config all deny), command prefixes/chains, and the always-deny rules. The suite stubs `gh` on PATH and gives fixture repos a GitHub-style origin URL routed by `url.<bare>.insteadOf`.

## Decision matrix

| Command | Decision |
|---|---|
| `gh pr create --base main --head dev …` | allow |
| `gh pr create --base master --head develop …` | allow |
| `gh pr create --base=main --head=dev …` | allow |
| `gh pr create -B main -H dev …` | allow |
| `gh pr create --base main --head feat/x --force-anyway …` | allow (bypass) |
| `gh pr create --base main --head feat/x …` | allow only with the single-trunk marker on verified `origin/main` of the target (`-R/--repo`, read from GitHub; else the repo of the command cwd, following a leading `cd X &&`); otherwise **deny** |
| `gh pr merge … --admin`, `git push origin main` | **deny** (always) |
| `gh pr create --base feat/x --head dev …` | **deny** |
| `gh pr create --base main …` (no head) | **deny** |
| `gh pr create` (no flags) | **deny** |
| `gh pr list`, `gh pr view`, etc. | allow |
| `mygh pr create …`, `echo …`, etc. | allow |
| Anything not a `Bash` tool call | allow |

### gh+pr allowlist and known limits

If `gh` and `pr` both appear anywhere in the command (message text and heredoc bodies included), the command must be exactly one plain `gh [-R x] pr SUB` (optionally behind a single absolute `cd /x &&`) with no unquoted shell syntax (`; & | newline ` $ ( ) { } * ? [ ] ~`). SUB is a safe subcommand or create/new (marker-gated). Chains, wrappers, subshells, expansions, aliases to pr create/new/merge or `!` shell aliases are denied. There is no prose exemption: text that mentions gh pr goes in a file (`--body-file`, `-F`). `--force-anyway` is honoured only as an argument of a plain create and never skips the `--admin` deny.

Known limits (not gated; GitHub branch protection plus the `agent-gate` required check is the real boundary):
- Guardrail, not a boundary: any command naming a `/repos/o/r/pulls` or GraphQL endpoint (any token, percent-decoded, dot-segments normalized) is allowed only as ONE bare curl/wget/`gh api` read whose every token is on a small allowlist (curl needs `-q`, wget `--no-config`, explicit GET at most, one URL, no env prefix, wrapper, body, `@file`, `--next` or config). Anything unknown is denied, so a new bypass form is denied by default. A script (python requests) or a URL in a shell variable is invisible to an argv gate.
- Indirect execution via a written script: `echo 'gh pr create ...' > x.sh; bash x.sh`, `bash < x.sh`, `source x.sh`. A hook cannot see the script body at run time (see the follow-up issue).

Any crash (including at module load) prints the deny JSON and exits 2: Claude Code treats exit 1 as non-blocking, so an uncaught exception would otherwise fail open.

## After landing

A merged PR still leaves its branch and worktree behind. Run `landing/post-merge-cleanup.js <pr>` (see the root README, "After the squash merge: clean up").
