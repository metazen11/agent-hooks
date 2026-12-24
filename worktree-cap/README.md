# Global worktree cap

The canonical hook is `worktree-cap.js`; `install.js` registers it in the user's
Codex and Claude settings while retaining unrelated settings and hook entries.
Install with `node install.js install`, or remove only this hook's registrations
with `node install.js uninstall`.

Install and uninstall share a host-level exclusive lock at
`~/.local/state/worktree-cap/installer.lock` (or under `XDG_STATE_HOME`). If an
installer exits unexpectedly and leaves the lock, inspect `owner.json` when
present; if it is missing or invalid, inspect the directory contents. Confirm
no installer is active before removing the lock directory. If writing the
owner file fails, this process removes its newly created lock only if it is
still empty. The lock directory is `0700` and its owner file is `0600`.

On installed hook paths, the hook counts every `git worktree list --porcelain`
entry for the repository being targeted, including the primary checkout. The
limit is ten total worktrees. Before allowing another checkout, it verifies
origin and the committed branching policy even when the primary checkout is the
only one present; it also refuses while any non-primary checkout holds stale
work. A checkout does not block when any of these is true:

1. It is clean and its commits are on the verified policy trunk.
2. It is clean and its HEAD is contained in a branch that `ls-remote` shows on
   origin now. A tracking ref alone is not proof.
3. It has a `.landing-hold` file with a reason and a `YYYY-MM-DD` date in its
   first 2000 bytes. A hold missing either, or one that is not a regular file
   (a symlink, pipe or directory), is ignored and named in the refusal.
4. It was active in the last 2 hours: the newest of its HEAD reflog, its index
   and its uncommitted files. The hook reads status with
   `--no-optional-locks`, so its own check never counts as activity. Future
   timestamps are ignored.

Every checkout still counts toward the limit. An unreadable status blocks
unless the checkout is held. The refusal names each blocking path, why it
blocks, and how to clear it. The hook stops running Git after 7.5 seconds and
refuses, because a host may let the call through when a hook hits its 10-second timeout.

Known limits: another tool that rewrites the index (an editor's background
`git status`) can keep an idle checkout looking active, and dirty work under 2
hours old does not block even if its owner has already left it. The limit of
ten bounds both.

To clear a blocker, preserve the work first. Single-trunk repositories land
through a feature-branch squash PR to `main`/`master`; legacy two-trunk
repositories use `/reconcile` to the unique verified `dev`/`develop`. Clear CI,
review, audit, or conflict blockers before retrying. The guard never merges,
pushes a trunk, creates `dev`/`develop`, or removes a checkout. It denies when
the repository, count, branching policy, or current remote readback cannot be
determined. Two checkouts are not counted and not
inspected: the merge queue's `<repo>/.claude/worktrees/merge-queue` and
`queue-runner`, but only when the realpath is exactly that path (a symlink does
not qualify), HEAD is detached, and HEAD is landed on the trunk. No marker file
can grant this. Any internal error on a PreToolUse path emits a deny decision
and exits 2 (fail closed). Claude's native
`WorktreeCreate` handler creates the worktree itself under
`~/.claude/worktrees/<repository>/<name>` because that handler replaces
Claude's default Git worktree creation.

For recognized hook paths, a repo-common-dir lock serializes the count and
authorization check. Claude native creation holds it through `git worktree add`;
Codex agent isolation and direct shell calls hold it until `PostToolUse`. Codex
app `create_worktree` holds a repository reservation through its asynchronous
operation: the create callback binds the returned `operationId`, and only a
matching terminal `get_worktree_creation_status` callback can release it. A
successful terminal result must also be visible in `git worktree list`. The
lock directory is mode `0700`; its `owner.json` file is mode `0600`; native
operation records and audit records are mode `0600` under the private state
directory. Missing, malformed, mismatched, unknown, or nonterminal evidence
leaves the reservation held; the hook never reclaims a lock by age.

If a native operation's callback is lost, first save its exact terminal status
response from `get_worktree_creation_status`. For a completed operation, verify
the resulting checkout appears in the repository's `git worktree list`. Then
run the guarded recovery command with the exact operation ID and status object:

```sh
node ~/.codex/hooks/worktree-cap.js recover-native <<'JSON'
{"operationId":"<exact-operation-id>","sourceRoot":"<absolute-source-repository>","createToolUseId":"<exact-create-tool-use-id>","savedStatusResponse":{"operationId":"<exact-operation-id>","status":"completed"},"reason":"operator_verified_terminal_status"}
JSON
```

Use `"status":"failed"` only when the saved response says the operation
failed. The `sourceRoot` and `createToolUseId` come from the matching create
callback; recovery requires all four identities even if the operation index was
lost during a crash. It verifies the reservation and repository identity,
writes a hashed audit entry, and removes only the matching reservation. Do not
remove a lock by age or by hand. This narrows races among hook-controlled calls;
it cannot coordinate with Git clients or processes that bypass these hooks.

Prompt text that matches a clear owner-intent pattern can mint one short-lived
token. The host payloads do not provide a trustworthy human-origin signal, so
this is not owner authentication. The hook stores only hashed session/repository
identifiers, timestamp, expiry, used state, and (for Codex) the turn identifier;
it never stores prompt text. Codex tokens are bound to the Git common directory,
session, and turn. Claude does not document an owner-origin or turn ID on
`WorktreeCreate`; its token is bound to the Git common directory and session.
Delegated Codex calls carrying `agent_id` are denied. These hooks are guardrails,
not an identity or complete process-level authorization boundary.

## Coverage and limits

- Claude native `--worktree`, `EnterWorktree`, and isolation worktree requests
  reach `WorktreeCreate`; shell `git worktree add` is handled by `PreToolUse`.
- Codex local `Agent` and `Bash` tool calls are matched by `PreToolUse`, and
  `UserPromptSubmit` supplies a short-lived token bound to the canonical Git
  common directory and Codex session/turn where available. `PostToolUse`
  releases the repo lock after an agent or shell tool finishes.
- Codex app `mcp__codex_app__create_worktree` is matched by `PreToolUse` and
  `PostToolUse`; `mcp__codex_app__get_worktree_creation_status` is matched by
  `PostToolUse` to retain or release the exact asynchronous reservation.
- Arbitrary subprocesses, external Git clients, direct Git library calls,
  specialized tool routes that opt out of hooks, and application-level worktree
  operations without hook callbacks are outside this guarantee.
- Shell command inspection is best effort. Simple newline-separated commands
  are tokenized; shell aliases, command substitution, complex multiline syntax,
  indirection, and generated commands may not be recognized.
- Direct `git`, `command git`, and absolute Git executable paths are parsed;
  explicit `--git-dir` paths select the counted repository. `GIT_DIR`,
  `GIT_WORK_TREE`, or `GIT_COMMON_DIR` assignments on a direct add are refused
  because their effective target cannot be safely inferred from the hook input.
- Reconciliation checks trust `origin` only when the selected remote-tracking
  trunk ref matches its current `ls-remote` SHA. Single-trunk mode requires the
  committed `.reconcile-gate.json` marker; otherwise exactly one verified
  `origin/dev` or `origin/develop` must exist. Offline or stale refs fail closed.
- Claude's native worktree hook replaces its default creation behavior. The
  implementation deliberately supports the default Git-backed repository
  path only; other VCS backends are not supported.

Settings are wired by the installer, not by hand. Re-run it after moving the
canonical hooks checkout so the global symlinks point to the current source.
The installer requires regular `settings.json` and `hooks.json` files and
refuses symlinked config paths before changing either config or hook links;
atomic replacement would otherwise replace the symlink instead of updating its
target. If a host manages these files through symlinks, resolve that ownership
at the host configuration layer before installing this guard.
The installer lock serializes its own install/uninstall runs, not unrelated
configuration managers; do not run it while another process is replacing or
editing either settings file.

### Host hook trust review

After installation, inspect the host's registered hook entry and confirm its
command resolves to the canonical `worktree-cap.js` path before accepting a
host trust prompt. Review the command and event names in Codex `hooks.json` or
Claude `settings.json`, then approve/trust the hook through that host's native
review flow when prompted. The installer does not edit host trust stores or
silently approve hooks; a successful install is not proof that the host has
trusted or invoked the hook. Verify an actual hook callback in each host before
relying on enforcement there.
