#!/usr/bin/env bash
# Test the reconcile-gate enforcement contract.
#
# Decision matrix:
#   gh pr create --base main --head dev          → allow
#   gh pr create --base main --head feat/x       → deny  (head not integration)
#   gh pr create --base feat/x --head dev        → deny  (base not production)
#   gh pr create --base master --head develop    → allow (alias both sides)
#   gh pr create --base=main --head=dev          → allow (= form)
#   gh pr create --base main                     → deny  (missing --head)
#   gh pr create --base main --head x --force-anyway → allow (bypass)
#   bash echo hi                                 → allow (not gh pr create)
#   gh pr list                                   → allow (not gh pr create)
#   mygh pr create --base x --head y             → allow (pattern is anchored)

set -euo pipefail

HOOK="$(cd "$(dirname "$0")" && pwd)/reconcile-gate.js"
PASS=0
FAIL=0

# The hook asks `gh repo view` which repo gh will target and requires origin's
# URL to name the same owner/repo. Stub gh: GH_FAKE=fail => exit 1;
# GH_FAKE_REPO overrides the answer (default o/r).
STUB="$(mktemp -d)"
# `gh api repos/O/R/contents/...` => file $GH_API_DIR/O__R (the remote marker), else exit 1.
printf '#!/bin/sh\n[ "$GH_FAKE" = fail ] && exit 1\nif [ "$1" = alias ]; then echo "$GH_FAKE_ALIASES"; exit 0; fi\nif [ "$1" = api ]; then for a; do p=$a; done; p=${p#repos/}; f="$GH_API_DIR/$(echo "${p%%/contents*}" | tr / _)"; [ -f "$f" ] && cat "$f" || exit 1; exit 0; fi\necho "${GH_FAKE_REPO:-o/r}"\n' > "$STUB/gh"
chmod +x "$STUB/gh"
export PATH="$STUB:$PATH"
ORIGURL="https://github.com/o/r.git"
# link_origin <repo> <bare>: origin URL names o/r; insteadOf routes it to <bare>.
link_origin() {
    git -C "$1" remote add origin "$ORIGURL" 2>/dev/null || git -C "$1" remote set-url origin "$ORIGURL"
    git -C "$1" config url."$2".insteadOf "$ORIGURL"
}

# ── helpers ──────────────────────────────────────────────────

# Run the hook with a synthetic stdin payload; return permission decision.
# Args: tool_name, command
decision() {
    local tool_name="$1" cmd="$2"
    local payload
    cmd="${cmd//\\/\\\\}"
    # Escape double quotes for JSON embedding.
    cmd="${cmd//\"/\\\"}"
    cmd="${cmd//$'\n'/\\n}"
    payload="{\"tool_name\":\"$tool_name\",\"cwd\":\"${HOOK_CWD:-/}\",\"tool_input\":{\"command\":\"$cmd\"}}"
    echo "$payload" \
        | node "$HOOK" \
        | node -e 'let s=""; process.stdin.on("data",c=>s+=c).on("end",()=>{
            try{const o=JSON.parse(s);console.log(o.hookSpecificOutput.permissionDecision);}
            catch(e){console.log("ERROR:"+e.message);}
        });'
}

assert_decision() {
    local label="$1" expected="$2" tool="$3" cmd="$4"
    local actual
    actual=$(decision "$tool" "$cmd")
    if [[ "$expected" == "$actual" ]]; then
        printf "  PASS  %-60s [%s]\n" "$label" "$actual"
        PASS=$((PASS + 1))
    else
        printf "  FAIL  %-60s expected=%s actual=%s\n" "$label" "$expected" "$actual"
        FAIL=$((FAIL + 1))
    fi
}

# ── tests ─────────────────────────────────────────────────────

echo "─── allow cases ────────────────────────────────────────"
assert_decision "main←dev (canonical)"    "allow" "Bash" "gh pr create --base main --head dev --title T --body B"
assert_decision "master←develop (alias)"  "allow" "Bash" "gh pr create --base master --head develop --title T"
assert_decision "main=dev = form"         "allow" "Bash" "gh pr create --base=main --head=dev --title T"
assert_decision "bypass flag"             "allow" "Bash" "gh pr create --base main --head feat/x --force-anyway --title T"
assert_decision "non-Bash tool"           "allow" "Edit" "gh pr create --base feat/x --head x"
assert_decision "gh pr list (not create)" "allow" "Bash" "gh pr list"
assert_decision "lookalike mygh"          "allow" "Bash" "mygh pr create --base feat/x --head x"
assert_decision "plain echo"              "allow" "Bash" "echo hi"
assert_decision "git push to dev"         "allow" "Bash" "git push origin dev"
assert_decision "short -B/-H form"        "allow" "Bash" "gh pr create -B main -H dev"

echo
echo "─── deny cases ─────────────────────────────────────────"
assert_decision "feature head"            "deny"  "Bash" "gh pr create --base main --head feat/x --title T"
assert_decision "feature base"            "deny"  "Bash" "gh pr create --base feat/x --head dev --title T"
assert_decision "missing --head"          "deny"  "Bash" "gh pr create --base main --title T"
assert_decision "missing --base"          "deny"  "Bash" "gh pr create --head dev --title T"
assert_decision "no flags at all"         "deny"  "Bash" "gh pr create"
assert_decision "main←main (silly)"       "deny"  "Bash" "gh pr create --base main --head main"
assert_decision "dev←main (wrong way)"    "deny"  "Bash" "gh pr create --base dev --head main"

echo
echo "─── per-project override (.reconcile-gate.json on trunk) ─"
PROJ="$(mktemp -d)"; NOGIT="$(mktemp -d)"; ORIGIN="$(mktemp -d)"; trap 'rm -rf "$PROJ" "$NOGIT" "$ORIGIN"' EXIT
git init -q --bare -b main "$ORIGIN"
G="git -C $PROJ -c user.email=t@t -c user.name=t"
$G init -q -b main && link_origin "$PROJ" "$ORIGIN" && mkdir -p "$PROJ/sub/dir" && echo x > "$PROJ/f" && $G add f && $G commit -qm init && $G push -q origin main
# two-trunk mode: the repo keeps an integration trunk, so origin/dev exists
$G push -q origin main:dev && $G fetch -q origin
export HOOK_CWD="$PROJ/sub/dir"
# commit_cfg <json>: commit the config on main (the only trusted location)
commit_cfg() { echo "$1" > "$PROJ/.reconcile-gate.json"; $G add .reconcile-gate.json; $G commit -qm cfg; $G push -q origin main; }

assert_decision "no config: feat→dev denied"               "deny"  "Bash" "gh pr create --base dev --head feat/x"
echo '{"allowed":[{"base":"dev","head":"*"}]}' > "$PROJ/.reconcile-gate.json"
assert_decision "UNCOMMITTED config is ignored"            "deny"  "Bash" "gh pr create --base dev --head feat/x"
echo '{"allowed":[{"base":"dev","head":"*"}]}' > "$PROJ/.reconcile-gate.json"; $G add .reconcile-gate.json; $G commit -qm local-only
assert_decision "LOCAL main only (not origin/main): ignored" "deny" "Bash" "gh pr create --base dev --head feat/x"
$G update-ref refs/remotes/origin/main main
assert_decision "FORGED origin/main (update-ref, unpushed): ignored" "deny" "Bash" "gh pr create --base dev --head feat/x"
$G push -q origin main
assert_decision "committed+pushed: feat→dev allowed (subdir)" "allow" "Bash" "gh pr create --base dev --head feat/x"
assert_decision "concatenated -Bdev -Hfeat/x allowed"      "allow" "Bash" "gh pr create -Bdev -Hfeat/x"
assert_decision "concatenated -Ro/r: override not applied" "deny"  "Bash" "gh pr create -Rz/z --base dev --head feat/x"
assert_decision "committed: canonical main←dev still ok"   "allow" "Bash" "gh pr create --base main --head dev"
assert_decision "NO cross-product: feat→main still denied" "deny"  "Bash" "gh pr create --base main --head feat/x"
assert_decision "unlisted base still denied"               "deny"  "Bash" "gh pr create --base release --head feat/x"
assert_decision "--repo other: override not applied"       "deny"  "Bash" "gh pr create --repo z/z --base dev --head feat/x"
assert_decision "-R other: override not applied"           "deny"  "Bash" "gh pr create -R z/z --base dev --head feat/x"
commit_cfg '{"allowed":[{"base":"dev","head":"work/x"}]}'
assert_decision "specific head pair allowed"               "allow" "Bash" "gh pr create --base dev --head work/x"
assert_decision "other head denied"                        "deny"  "Bash" "gh pr create --base dev --head work/y"
commit_cfg '{not json'
assert_decision "malformed committed config: fail closed"  "deny"  "Bash" "gh pr create --base dev --head feat/x"
assert_decision "malformed config: canonical denied too"   "deny"  "Bash" "gh pr create --base main --head dev"
commit_cfg '{"allowed":[{"base":"*","head":"*"}]}'
assert_decision "wildcard base rejected: fail closed"      "deny"  "Bash" "gh pr create --base main --head feat/x"
commit_cfg '{"allowedBases":["dev"]}'
assert_decision "old/wrong schema: fail closed"            "deny"  "Bash" "gh pr create --base dev --head feat/x"
echo '{"allowed":[{"base":"dev","head":"*"}]}' > "$NOGIT/.reconcile-gate.json"
HOOK_CWD="$NOGIT" assert_decision "non-git dir w/ config: ignored" "deny" "Bash" "gh pr create --base dev --head feat/x"
unset HOOK_CWD

echo
echo "─── issue #64: gate target = -R, else cwd of the command (incl. leading cd) ─"
GHAPI="$(mktemp -d)"; export GH_API_DIR="$GHAPI"
echo '{"model":"single-trunk"}' > "$GHAPI/marked_repo"
echo '{"allowed":[{"base":"dev","head":"*"}]}' > "$GHAPI/unmarked_repo"   # config but no single-trunk
OFFGIT="$(mktemp -d)"
FEATR="--base main --head feat/x"
HOOK_CWD="$OFFGIT" assert_decision "-R marked repo from non-git cwd: allowed"    "allow" "Bash" "gh pr create -R marked/repo $FEATR"
HOOK_CWD="$NOGIT"  assert_decision "--repo= marked repo from unrelated cwd: allowed" "allow" "Bash" "gh pr create --repo=marked/repo $FEATR"
HOOK_CWD="$PROJ"   assert_decision "-R marked repo from OTHER git repo: allowed" "allow" "Bash" "gh pr create -R marked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R unmarked repo: refused"                   "deny"  "Bash" "gh pr create -R unmarked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R repo with no marker/unreachable: refused" "deny"  "Bash" "gh pr create -R nomarker/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R unparsable target: refused"               "deny"  "Bash" "gh pr create -R 'a b' $FEATR"
GH_FAKE=fail HOOK_CWD="$OFFGIT" assert_decision "-R marked but gh fails: refused" "deny" "Bash" "gh pr create -R marked/repo $FEATR"
MKO="$(mktemp -d)"; MK="$(mktemp -d)"; git init -q --bare -b main "$MKO"
M="git -C $MK -c user.email=t@t -c user.name=t"
$M init -q -b main && link_origin "$MK" "$MKO" && echo '{"model":"single-trunk"}' > "$MK/.reconcile-gate.json" \
    && $M add . && $M commit -qm marker && $M push -q origin main && $M fetch -q origin
HOOK_CWD="$OFFGIT" assert_decision "cd <marked> && gh pr create: allowed"        "allow" "Bash" "cd $MK && gh pr create $FEATR"
HOOK_CWD="$MK"     assert_decision "cd <unmarked> && gh pr create: refused"      "deny"  "Bash" "cd $PROJ && gh pr create $FEATR"
HOOK_CWD="$MK"     assert_decision "cd <non-git> && gh pr create: refused"       "deny"  "Bash" "cd $OFFGIT && gh pr create $FEATR"
HOOK_CWD="$MK"     assert_decision "cd \$VAR && gh pr create: refused (unknown)" "deny"  "Bash" "cd \$VAR && gh pr create $FEATR"

echo
echo "─── issue #64 review: bypasses must be refused (fail closed) ─"
UMO="$(mktemp -d)"; UM="$(mktemp -d)"; git init -q --bare -b main "$UMO"
U="git -C $UM -c user.email=t@t -c user.name=t"
$U init -q -b main && link_origin "$UM" "$UMO" && echo x > "$UM/f" && $U add f && $U commit -qm init && $U push -q origin main && $U fetch -q origin
HOOK_CWD="$MK" assert_decision "(cd <unmarked> && gh pr create): refused"      "deny" "Bash" "(cd $UM && gh pr create $FEATR)"
HOOK_CWD="$MK" assert_decision "{ cd <unmarked>; gh pr create; }: refused"     "deny" "Bash" "true && { cd $UM; gh pr create $FEATR; }"
HOOK_CWD="$UM" assert_decision "cd <marked> | cat; gh pr create: refused"      "deny" "Bash" "cd $MK | cat; gh pr create $FEATR"
HOOK_CWD="$UM" assert_decision "cd <marked> & gh pr create: refused"           "deny" "Bash" "cd $MK & gh pr create $FEATR"
HOOK_CWD="$UM" assert_decision "cd <marked> || gh pr create: refused"          "deny" "Bash" "cd $MK || gh pr create $FEATR"
HOOK_CWD="$UM" assert_decision "two cds: refused"                              "deny" "Bash" "cd $MK && cd $UM && gh pr create $FEATR"
HOOK_CWD="$UM" assert_decision "cd <marked> && gh pr create (exact form): ok"  "allow" "Bash" "cd $MK && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "GH_REPO=unmarked/r gh pr create: refused"      "deny" "Bash" "GH_REPO=unmarked/repo gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "export GH_REPO=...; gh pr create: refused"     "deny" "Bash" "export GH_REPO=unmarked/repo; gh pr create $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "GH_HOST=evil.com gh pr create -R marked: refused" "deny" "Bash" "GH_HOST=evil.com gh pr create -R marked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "GH_ENTERPRISE_TOKEN set in cmd: refused"   "deny" "Bash" "GH_ENTERPRISE_TOKEN=x gh pr create -R marked/repo $FEATR"
GH_HOST=evil.com HOOK_CWD="$OFFGIT" assert_decision "hook env GH_HOST=evil.com: refused" "deny" "Bash" "gh pr create -R marked/repo $FEATR"
GH_REPO=unmarked/repo HOOK_CWD="$MK" assert_decision "hook env GH_REPO=other: refused" "deny" "Bash" "gh pr create $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "gh -R marked pr create -R unmarked: refused" "deny" "Bash" "gh -R marked/repo pr create -R unmarked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "gh pr create -R marked -R unmarked: refused" "deny" "Bash" "gh pr create -R marked/repo --repo=unmarked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R marked -R marked (same): allowed"        "allow" "Bash" "gh -R marked/repo pr create -R marked/repo $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R with .. segment: refused"                "deny" "Bash" "gh pr create -R marked/.. $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "-R with . segment: refused"                 "deny" "Bash" "gh pr create -R ./repo $FEATR"

echo
echo "─── issue #64 review 2: directory-change builtins and wrappers ─"
HOOK_CWD="$MK" assert_decision "pushd <unmarked> && gh pr create: refused"   "deny" "Bash" "pushd $UM && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "popd && gh pr create: refused"               "deny" "Bash" "popd && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "chdir-style: refused"                        "deny" "Bash" "chdir $UM && gh pr create $FEATR"
HOOK_CWD="$UM" assert_decision "relative cd: refused"                        "deny" "Bash" "cd ../$(basename "$MK") && gh pr create $FEATR"
for W in "command gh pr create" "env FOO=1 gh pr create" "env -C $UM gh pr create" "sudo gh pr create" "/usr/bin/gh pr create" "bash -c 'gh pr create"; do
  CMD="$W $FEATR"; [ "${W#bash}" != "$W" ] && CMD="$CMD'"
  HOOK_CWD="$MK" assert_decision "wrapper [$W]: refused" "deny" "Bash" "$CMD"
done
HOOK_CWD="$MK" assert_decision "plain gh pr create still allowed (marked cwd)" "allow" "Bash" "gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "wrapper + --force-anyway: refused (bypass only inside plain gh pr create)" "deny" "Bash" "env X=1 gh pr create $FEATR --force-anyway"
export GH_FAKE_ALIASES=$'ship:\tpr create\nco:\tpr checkout'
HOOK_CWD="$MK" assert_decision "gh alias expanding to pr create: refused"    "deny"  "Bash" "gh ship $FEATR"
HOOK_CWD="$MK" assert_decision "unrelated gh alias: allowed"                 "allow" "Bash" "gh co 5"
HOOK_CWD="$MK" assert_decision "gh api not alias-checked: allowed"           "allow" "Bash" "gh api user"
GH_FAKE=fail HOOK_CWD="$MK" assert_decision "alias list unreadable + unknown word: refused" "deny" "Bash" "gh co 5"
unset GH_FAKE_ALIASES

echo
echo "─── issue #64 review 3: quoted dir-change words and env tricks ─"
HOOK_CWD="$MK" assert_decision "'cd' quoted: refused"                         "deny" "Bash" "'cd' $UM && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "c\\d backslash: refused"                      "deny" "Bash" "c\\d $UM && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "builtin cd: refused (word count differs)"     "deny" "Bash" "builtin cd $UM && gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "G\\H_REPO=x gh pr create: refused"            "deny" "Bash" "G\\H_REPO=unmarked/repo gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "declare GH_REPO: refused"                     "deny" "Bash" "declare -x GH_REPO=unmarked/repo; gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "source env file: refused"                     "deny" "Bash" "source ./env.sh; gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision ". env file: refused"                          "deny" "Bash" ". ./env.sh; gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "set -a: refused"                              "deny" "Bash" "set -a; gh pr create $FEATR"
HOOK_CWD="$MK" assert_decision "GIT_DIR=<unmarked>: refused"                  "deny" "Bash" "GIT_DIR=$UM/.git gh pr create $FEATR"
HOOK_CWD="$OFFGIT" assert_decision "GH_CONFIG_DIR=...: refused"               "deny" "Bash" "GH_CONFIG_DIR=/x gh pr create -R marked/repo $FEATR"

echo
echo "─── issue #64 review 4: allowlist for gh pr ─"
HOOK_CWD="$UM" assert_decision "gh pr new = create, gated (unmarked): refused"   "deny"  "Bash" "gh pr new $FEATR"
HOOK_CWD="$MK" assert_decision "gh pr new (marked): allowed"                      "allow" "Bash" "gh pr new $FEATR"
HOOK_CWD="$MK" assert_decision "gh pr --repo x create: flags before sub: refused" "deny"  "Bash" "gh pr --repo unmarked/repo create $FEATR"
HOOK_CWD="$UM" assert_decision "g\\h pr create is gh (unmarked): refused"        "deny"  "Bash" "g\\h pr create $FEATR"
HOOK_CWD="$UM" assert_decision "\"pr\" create is gated (unmarked): refused"       "deny"  "Bash" "gh \"pr\" create $FEATR"
HOOK_CWD="$MK" assert_decision "gh --foo pr create: flag before pr: refused"      "deny"  "Bash" "gh --foo pr create $FEATR"
HOOK_CWD="$MK" assert_decision "gh pr frobnicate: unknown sub refused"            "deny"  "Bash" "gh pr frobnicate 1"
export GH_FAKE_ALIASES=$'sh2:\t!echo hi\nco:\tpr checkout'
HOOK_CWD="$MK" assert_decision "! shell alias: refused"                           "deny"  "Bash" "gh sh2"
unset GH_FAKE_ALIASES
HOOK_CWD="$MK" assert_decision "gh pr view 1 allowed"                              "allow" "Bash" "gh pr view 1"
HOOK_CWD="$MK" assert_decision "gh pr list allowed"                                "allow" "Bash" "gh pr list --state open"
HOOK_CWD="$MK" assert_decision "gh -R o/r pr checks 3 allowed"                     "allow" "Bash" "gh -R o/r pr checks 3"
HOOK_CWD="$MK" assert_decision "gh issue comment with pr word (no prose exemption): refused" "deny" "Bash" "gh issue comment 5 --body pr"

echo
echo "─── issue #64 review 5: ONE rule for gh + pr (single plain command) ─"
for W in "xargs gh pr create" "nohup gh pr create" "time gh pr create" "exec gh pr create" "bash -xc 'gh pr create" "bash -lc 'gh pr create"; do
  CMD="$W $FEATR"; [ "${W#bash}" != "$W" ] && CMD="$CMD'"
  HOOK_CWD="$MK" assert_decision "wrapper [$W]: refused" "deny" "Bash" "$CMD"
done
HOOK_CWD="$MK" assert_decision 'gh $SUB create: refused'                       "deny"  "Bash" 'SUB=pr; gh $SUB create --base main --head feat/x'
HOOK_CWD="$MK" assert_decision 'gh $SUB create (no assignment): refused'       "deny"  "Bash" 'gh $SUB create --base main --head feat/x'
HOOK_CWD="$MK" assert_decision "gh pr create; echo (chained): refused"          "deny"  "Bash" "gh pr create $FEATR; echo done"
HOOK_CWD="$MK" assert_decision "gh pr view 1 && echo: refused (chained)"        "deny"  "Bash" "gh pr view 1 && echo ok"
HOOK_CWD="$MK" assert_decision "gh pr view 1 | cat: refused (piped)"            "deny"  "Bash" "gh pr view 1 | cat"
HOOK_CWD="$MK" assert_decision "gh pr view \$(x): refused (substitution)"        "deny"  "Bash" 'gh pr view $(echo 1)'
HOOK_CWD="$MK" assert_decision "heredoc into bash with gh pr: refused"          "deny"  "Bash" $'bash <<\'EOF\'\ngh pr create --base main --head feat/x\nEOF'
HOOK_CWD="$MK" assert_decision "quoted heredoc prose mentioning gh pr: refused (use a file)" "deny" "Bash" $'git commit -m "$(cat <<\'EOF\'\nsee gh pr create docs\nEOF\n)"'
export GH_FAKE_ALIASES=$'mrg:\tpr merge --admin\nship:\tpr new'
HOOK_CWD="$MK" assert_decision "alias -> pr merge: refused"                      "deny"  "Bash" "gh mrg 5"
HOOK_CWD="$MK" assert_decision "alias -> pr new: refused"                        "deny"  "Bash" "gh ship"
unset GH_FAKE_ALIASES
HOOK_CWD="$MK" assert_decision "gh pr merge --admin=true: refused"              "deny"  "Bash" "gh pr merge 5 --admin=true"
HOOK_CWD="$MK" assert_decision "gh pr merge --squash allowed"                    "allow" "Bash" "gh pr merge 5 --squash"
HOOK_CWD="$OFFGIT" assert_decision "cd /abs && gh pr create -R marked: allowed"  "allow" "Bash" "cd $MK && gh pr create -R marked/repo $FEATR"

echo
echo "─── issue #64 review 5: reviewer probe table (from marked cwd) ─"
while IFS= read -r row; do
  exp="${row%%@@*}"; cmd="${row#*@@}"; cmd="${cmd//FFF/$FEATR}"; cmd="${cmd//\\n/$'\n'}"
  HOOK_CWD="$MK" assert_decision "probe [$exp] ${cmd:0:48}" "$exp" "Bash" "$cmd"
done <<'TABLE'
deny@@xargs gh pr create FFF
deny@@time gh pr create FFF
deny@@nohup gh pr create FFF
deny@@watch gh pr create FFF
deny@@find . -maxdepth 0 -exec gh pr create FFF \;
deny@@if true; then gh pr create FFF; fi
deny@@! gh pr create FFF
deny@@{ gh pr create FFF; }
deny@@(gh pr create FFF)
deny@@while true; do gh pr create FFF; done
deny@@true && gh pr create FFF
deny@@bash -lc 'gh pr create FFF'
deny@@sh -ec 'gh pr create FFF'
deny@@zsh -c 'gh pr create FFF'
deny@@bash -c "gh pr create FFF"
deny@@echo --force-anyway; env gh pr create FFF
deny@@git -c alias.x='!gh pr create FFF' x
deny@@echo gh pr create FFF
deny@@GH=1 gh pr create FFF
deny@@python3 -c "import os;os.system('gh pr create FFF')"
deny@@gh pr merge 1 --admin
deny@@gh pr merge 1 --admin=true
deny@@gh pr merge 1 '--admin'
deny@@gh pr merge --admin 1
deny@@env gh pr merge 1 --admin
deny@@gh -R o/r pr merge 1 --admin
deny@@gh pr merge 1 --admin --force-anyway
deny@@echo a; gh pr merge 1 --admin
deny@@git push origin main
allow@@gh pr  create FFF
allow@@gh 'pr' 'create' FFF
allow@@gh pr cr\eate FFF
allow@@gh pr merge 1 --squash
deny@@gh p\\nr create FFF
deny@@gh pr \\ncreate FFF
deny@@g\\nh pr create FFF
deny@@gh p? create FFF
deny@@gh [p]r create FFF
deny@@gh p* create FFF
deny@@g* pr create FFF
deny@@gh pr\\n create FFF
deny@@gh \\npr create FFF
deny@@gh $X create FFF
deny@@gh -t pr create FFF
allow@@gh issue list
deny@@g[ pr create FFF
deny@@g[[ pr create FFF
deny@@/usr/bin/g[ pr create FFF
deny@@g[h pr create FFF
deny@@FOO=1 g? pr create FFF
deny@@FOO=1 g* pr create FFF
deny@@gh pr view 1; x gh p? create FFF
deny@@$(echo g)h pr create FFF
deny@@`echo g`h pr create FFF
deny@@"g"\\n"h" pr create FFF
deny@@g\\n'h' pr create FFF
deny@@'g'\\nh pr create FFF
deny@@env g* pr create FFF
allow@@git commit -m "why? because [x] *"
deny@@$(printf g)h $(printf p)r $(printf cr)eate --base main --head x
deny@@X=g; ${X}h ${Y:-p}r ${Z:-cr}eate --base main --head x
deny@@`printf gh` `printf p`r `printf cr`eate --base main --head x
deny@@$G $P $C --base main --head x
deny@@g? p? cr?ate --base main --head x
deny@@?h ?r ?reate --base main --head x
deny@@[g]h [p]r [c]reate --base main --head x
deny@@/usr/bin/g? [p]r
deny@@$(command -v gh) p* c*
deny@@g* p* c*
deny@@cd /tmp && g? p? cr?ate --base main --head x
deny@@$(printf g)h api repos/o/r/pulls -f base=main -f head=x
deny@@$(which gh) pr create --base main --head x
allow@@J=/x; $J/venv/bin/python -m pytest tests
allow@@git -c credential.helper='!gh auth git-credential' fetch origin; for b in a b; do echo $b; done
allow@@git -c credential.helper='!gh auth git-credential' fetch origin\nfor b in a b; do $b/x; done
allow@@cat > f <<'EOF'\nWhat? yes [x] *\nEOF
deny@@echo x | xargs -t gh pr create FFF
deny@@sudo -n gh pr create FFF
deny@@sudo -b gh pr create FFF
deny@@parallel -t "gh pr create FFF" ::: 1
deny@@printf 'gh pr create FFF' | bash
deny@@echo "gh pr create FFF" | sh
deny@@echo 'gh pr create FFF' | zsh
deny@@printf '%s\n' 'gh pr create FFF' | bash -s
deny@@echo x; gh pr create FFF
deny@@echo x && gh pr create FFF
deny@@git commit -m x; gh pr create FFF
deny@@git commit -m "x\ngh pr create FFF"
deny@@git commit -m x\ngh pr create FFF
deny@@git commit -m a;gh pr create FFF
deny@@git commit -m "$(gh pr create FFF)"
deny@@git commit -m `gh pr create FFF`
deny@@echo gh pr create FFF > /tmp/x.sh; bash /tmp/x.sh
deny@@cat <<EOF | bash\ngh pr create FFF\nEOF
deny@@cat <<'EOF' | sh\ngh pr create FFF\nEOF
deny@@eval "$(echo gh pr create FFF)"
deny@@eval 'g'h' pr create FFF'
deny@@gh -t pr create FFF
deny@@timeout 5 gh pr create FFF
deny@@gh pr merge 1 --admin -m x
deny@@gh pr merge 1 -b x --admin
deny@@gh pr merge 1 --body x --admin=true
deny@@gh pr view {1,2}
deny@@gh pr view *
deny@@gh pr view 1?
deny@@gh pr view [1]
deny@@gh pr view ~
deny@@gh pr merge 1 ${X}--admin
deny@@gh pr create FFF --title $'x'
deny@@gh pr create FFF --title "$X"
deny@@gh pr create FFF --title "`id`"
allow@@gh pr create FFF --title '$X'
allow@@g''h pr create FFF
allow@@gh pr create FFF -t 'a b'
allow@@gh pr create -t x FFF
allow@@gh pr create FFF -b "x"
allow@@gh pr create FFF --body-file f
allow@@gh pr create FFF --force-anyway
allow@@gh pr view 1
allow@@gh pr list
allow@@cat ~/_CODING/worktrees/pr/x.md; gh issue list
allow@@gh issue comment 3 --body-file ~/_CODING/worktrees/pr-bodies/x.md
deny@@cat x; gh pr create FFF --body-file ~/w/pr/x
allow@@gh pr view 1 -b x
allow@@gh pr comment 1 -b "see gh pr create"
deny@@git commit -m "$(gh pr create FFF)"
deny@@git commit -m "see gh pr create docs"
deny@@env curl -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@gh api repos/o/r/pulls -f base=main -f head=feat/x -f title=t
deny@@curl -sXPATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -sX PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -q -vsd@b https://api.github.com/repos/o/r/pulls/5
deny@@curl -q -X PATCH -H -XGET https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -q -X GET --next -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -q -X PATCH --next -X GET https://api.github.com/repos/o/r/pulls/5
deny@@curl -q -: -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -q --unknown-opt -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl --req PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -K cfg https://api.github.com/repos/o/r/pulls/5
deny@@curl -q --config cfg https://api.github.com/repos/o/r/pulls/5
deny@@curl -q -X GET -d @b https://api.github.com/repos/o/r/pulls/5
deny@@curl -q -G -d state=open https://api.github.com/repos/o/r/pulls/5
deny@@curl -s https://api.github.com/repos/o/r/pulls/5
deny@@curl -q https://api.github.com/repos/o/r/pulls/5 https://api.github.com/repos/o/r/pulls/5
deny@@CURL_HOME=/x curl -q https://api.github.com/repos/o/r/pulls/5
deny@@HOME=/tmp curl -q https://api.github.com/repos/o/r/pulls/5
deny@@GH_HOST=x gh api repos/o/r/pulls/5
deny@@env -u FOO curl -q https://api.github.com/repos/o/r/pulls/5
deny@@nice -n 5 curl -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@cd /tmp && curl -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@curl -q --url https://api.github.com/repos/o/r/pulls/5 -X PATCH -d @b
deny@@curl -q -X PATCH https://api.github.com/repos%2Fo%2Fr%2Fpulls%2F5 -d @b
deny@@curl -q -X PATCH https://api.github.com/repos/o/r/%70ulls/5 -d @b
deny@@curl -q -X POST https://api.github.com/repos/o/r/issues/../pulls -d @b
deny@@curl -q -X POST https://api.github.com/graphql -d @q.json
deny@@curl -q -s https://api.github.com/graphql -X POST
deny@@wget --post-data=x https://api.github.com/graphql
deny@@wget --no-config --method=PATCH --body-data=x https://api.github.com/repos/o/r/pulls/5
deny@@wget -e method=PATCH https://api.github.com/repos/o/r/pulls/5
deny@@wget --config=cfg https://api.github.com/repos/o/r/pulls/5
deny@@wget -q -O - https://api.github.com/repos/o/r/pulls/5
deny@@gh api -X PATCH repos/o/r/pulls/5 -f base=main
deny@@gh api -X PATCH repos/o/r/pulls/5 -f base=main --force-anyway
deny@@gh api repos/o/r/pulls/5/merge --method PUT
deny@@gh api repos/o/r/pulls/5 --input b.json
deny@@gh api repos/{owner}/{repo}/pulls -F title=t
deny@@gh api graphql -f query=q
deny@@gh api repos/o/r/pulls -X GET -f state=open
deny@@gh api repos/o/r/pulls/5 repos/o/r/pulls/6
allow@@curl -q -s -X GET https://api.github.com/repos/o/r/pulls/5
allow@@curl -q --silent -H "Accept: application/json" https://api.github.com/repos/o/r/pulls/5
allow@@wget --no-config -q -O - https://api.github.com/repos/o/r/pulls/5
allow@@gh api repos/o/r/pulls/5
allow@@gh api repos/o/r/pulls -X GET --paginate --jq .number
allow@@gh api -X POST repos/o/r/issues/5/comments -f body=x
allow@@curl -X POST https://example.com/hook -d x
deny@@curl -q --request-target /repos/o/r/pulls/1 -X PATCH https://api.github.com/ -d @b
deny@@curl -q --url https://api.github.com/repos/o/r/pulls/5 -X PATCH -d @b
deny@@env curl -q https://api.github.com/repos/o/r/pulls/5 curl -X PATCH https://api.github.com/repos/o/r/pulls/5 -d @b
deny@@xargs -n1 curl -q -X GET https://api.github.com/repos/o/r/pulls/5
deny@@FOO=/repos/o/r/pulls/1 curl -q https://api.github.com/$FOO
deny@@timeout 5 curl -q https://api.github.com/repos/o/r/pulls/5
deny@@curl -s -q -X GET https://api.github.com/repos/o/r/pulls/5
deny@@curl -q -X PATCH 'https://api.github.com/repos/o/r/{pulls,x}/1' -d @b
deny@@curl -q -X GET 'https://api.github.com/repos/o/r/p[u]lls/1'
deny@@curl -X PATCH https://api.github.com/user/x -d @b
deny@@curl -q -g -X GET 'https://api.github.com/repos/o/r/{pulls,x}/1'
allow@@curl -q https://api.github.com/user
TABLE

for MODE in main load; do
  OUT=$(echo '{"tool_name":"Bash","cwd":"/","tool_input":{"command":"echo hi"}}' | RECONCILE_GATE_TEST_THROW=$MODE node "$HOOK") && RC=0 || RC=$?
  if [[ $RC -eq 2 && "$OUT" == *'"permissionDecision":"deny"'* ]]; then echo "  PASS  forced $MODE exception: exit 2 + deny JSON"; PASS=$((PASS+1)); else echo "  FAIL  forced $MODE exception rc=$RC out=$OUT"; FAIL=$((FAIL+1)); fi
done

echo
echo "─── single-trunk is POSITIVE opt-in (marker on SHA-verified origin/main) ─"
# Absence of dev/develop must NEVER imply single-trunk (offline, shallow clone,
# forged refs all look like "no dev"). Only the committed marker opts in.
ST="$(mktemp -d)"; STO="$(mktemp -d)"; SH="$(mktemp -d)"
trap 'rm -rf "$PROJ" "$NOGIT" "$ORIGIN" "$ST" "$STO" "$SH" "$STUB" "$GHAPI" "$OFFGIT" "$MK" "$MKO" "$UM" "$UMO" "$SLOWG"' EXIT
git init -q --bare -b main "$STO"
S="git -C $ST -c user.email=t@t -c user.name=t"
$S init -q -b main && link_origin "$ST" "$STO" && echo x > "$ST/f" && $S add f && $S commit -qm init && $S push -q origin main && $S fetch -q origin
export HOOK_CWD="$ST"
FEAT="gh pr create --base main --head feat/x --title T"
assert_decision "no marker, no dev: feat→main DENIED"        "deny"  "Bash" "$FEAT"
echo '{"model":"single-trunk"}' > "$ST/.reconcile-gate.json"
assert_decision "marker in working tree only: DENIED"        "deny"  "Bash" "$FEAT"
$S checkout -q -b feat/x && $S add .reconcile-gate.json && $S commit -qm cfg && $S push -q origin feat/x
assert_decision "marker on feature branch only: DENIED"      "deny"  "Bash" "$FEAT"
$S checkout -q main && $S merge -q --ff-only feat/x && $S update-ref refs/remotes/origin/main main
assert_decision "FORGED origin/main w/ marker (unpushed): DENIED" "deny" "Bash" "$FEAT"
# shallow clone of a repo with NO marker: still two-trunk
git clone -q --depth=1 "file://$STO" "$SH/nomarker" 2>/dev/null; link_origin "$SH/nomarker" "$STO"
HOOK_CWD="$SH/nomarker" assert_decision "shallow clone, no marker: DENIED" "deny" "Bash" "$FEAT"
# publish the marker on real main
$S push -q origin main && $S fetch -q origin
assert_decision "marker on verified origin/main: feat→main allowed"   "allow" "Bash" "$FEAT"
assert_decision "marker: feat→master allowed too" "allow" "Bash" "gh pr create --base master --head feat/x"
assert_decision "marker: feat→dev still denied"              "deny"  "Bash" "gh pr create --base dev --head feat/x"
assert_decision "marker: missing --head still denied"        "deny"  "Bash" "gh pr create --base main"
git clone -q --depth=1 "file://$STO" "$SH/marked" 2>/dev/null; link_origin "$SH/marked" "$STO"
HOOK_CWD="$SH/marked" assert_decision "shallow clone WITH marker: allowed" "allow" "Bash" "$FEAT"
# marker + integration trunk present: explicit opt-in still wins
$S push -q origin main:dev && $S fetch -q origin
assert_decision "marker + dev present: feat→main allowed"    "allow" "Bash" "$FEAT"
$S push -q origin --delete dev && $S fetch -q --prune origin
# ls-remote failure => cannot verify => marker untrusted => two-trunk
$S config --unset url."$STO".insteadOf; $S config url."$SH/does-not-exist".insteadOf "$ORIGURL"
assert_decision "ls-remote fails: marker untrusted, DENIED"  "deny"  "Bash" "$FEAT"
$S config --unset url."$SH/does-not-exist".insteadOf; $S config url."$STO".insteadOf "$ORIGURL"
# malformed / wrong-model config => fail closed
echo '{"model":"banana"}' > "$ST/.reconcile-gate.json"; $S add .reconcile-gate.json; $S commit -qm bad; $S push -q origin main
assert_decision "unknown model value: fail closed"           "deny"  "Bash" "$FEAT"
echo '{not json' > "$ST/.reconcile-gate.json"; $S add .reconcile-gate.json; $S commit -qm bad2; $S push -q origin main
assert_decision "malformed config: DENIED"                   "deny"  "Bash" "$FEAT"
# legacy equivalent: allowed main/* is the same opt-in
echo '{"allowed":[{"base":"main","head":"*"}]}' > "$ST/.reconcile-gate.json"; $S add .reconcile-gate.json; $S commit -qm legacy; $S push -q origin main
assert_decision "legacy allowed main/*: feat→main allowed"   "allow" "Bash" "$FEAT"
assert_decision "bypass flag still allowed"                  "allow" "Bash" "gh pr create --base release --head x --force-anyway"
assert_decision "--repo other: marker not applied"           "deny"  "Bash" "gh pr create --repo z/z --base main --head feat/x"
HOOK_CWD="$NOGIT" assert_decision "git fails: feat→main denied" "deny" "Bash" "$FEAT"

echo
echo "─── always-deny: gh pr merge --admin, direct push to trunk ─"
assert_decision "gh pr merge 5 --squash: allowed"            "allow" "Bash" "gh pr merge 5 --squash"
assert_decision "gh pr merge 5 --admin: DENIED"              "deny"  "Bash" "gh pr merge 5 --squash --admin"
assert_decision "gh pr merge --admin + bypass: still DENIED" "deny"  "Bash" "gh pr merge 5 --admin --force-anyway"
assert_decision "git push origin HEAD:main: DENIED"          "deny"  "Bash" "git push origin HEAD:main"
assert_decision "git push origin main: DENIED"               "deny"  "Bash" "git push origin main"
assert_decision "git push -u origin HEAD:refs/heads/main: DENIED" "deny" "Bash" "git push -u origin HEAD:refs/heads/main"
assert_decision "git push origin +feat:master: DENIED"       "deny"  "Bash" "git push origin +feat:master"
assert_decision "git push origin :refs/heads/main: DENIED"   "deny"  "Bash" "git push origin :refs/heads/main"
assert_decision "git push origin feat/x: allowed"            "allow" "Bash" "git push origin feat/x"
assert_decision "git push origin HEAD:feat/main-fix: allowed" "allow" "Bash" "git push origin HEAD:feat/main-fix"
unset HOOK_CWD

echo
echo "─── round 2: origin forgery (gh target must match origin URL) ─"
export HOOK_CWD="$ST"
echo '{"model":"single-trunk"}' > "$ST/.reconcile-gate.json"; $S add .reconcile-gate.json; $S commit -qm m; $S push -q origin main; $S fetch -q origin
assert_decision "baseline: marker verified, gh target matches: allowed" "allow" "Bash" "$FEAT"
GH_FAKE=fail assert_decision "gh repo view fails: DENIED"            "deny"  "Bash" "$FEAT"
GH_FAKE_REPO=evil/x assert_decision "gh targets a different repo: DENIED" "deny" "Bash" "$FEAT"
assert_decision "-R o/r matching origin: allowed"                    "allow" "Bash" "gh pr create -R o/r --base main --head feat/x"
assert_decision "-R evil/x differs from origin: DENIED"              "deny"  "Bash" "gh pr create -R evil/x --base main --head feat/x"
# agent repoints origin at a repo it controls (which carries the marker)
$S remote set-url origin "https://github.com/evil/x.git"
$S config url."$STO".insteadOf "https://github.com/evil/x.git"
GH_FAKE_REPO=o/r assert_decision "origin repointed to evil/x: DENIED" "deny" "Bash" "$FEAT"
$S remote set-url origin "$ORIGURL"
# lookalike hosts must not count as GitHub
for U in "https://github.com.evil.com/o/r.git" "https://evil.com/github.com/o/r.git"; do
    $S remote set-url origin "$U"; $S config url."$STO".insteadOf "$U"
    assert_decision "lookalike origin host $U: DENIED" "deny" "Bash" "$FEAT"
done
$S remote set-url origin "$ORIGURL"
$S config url."$STO".insteadOf "$ORIGURL"
assert_decision "restored origin: allowed again"  "allow" "Bash" "$FEAT"

echo
echo "─── round 2: stale master marker must not be consulted when origin/main exists ─"
SM="$(mktemp -d)"; SMO="$(mktemp -d)"
git init -q --bare -b main "$SMO"
M="git -C $SM -c user.email=t@t -c user.name=t"
$M init -q -b main && link_origin "$SM" "$SMO" && echo x > "$SM/f" && $M add f && $M commit -qm init
echo '{"model":"single-trunk"}' > "$SM/.reconcile-gate.json"; $M add .reconcile-gate.json; $M commit -qm marker
$M push -q origin main:master
$M reset -q --hard HEAD~1; $M push -q origin main; $M fetch -q origin
HOOK_CWD="$SM" assert_decision "marker only on stale origin/master (main has none): DENIED" "deny" "Bash" "$FEAT"
rm -rf "$SM" "$SMO"

echo
echo "─── round 2: command segments and prefixes ─"
export HOOK_CWD="$ST"
assert_decision "cd && gh pr merge --admin"        "deny"  "Bash" "cd /tmp && gh pr merge 5 --admin"
assert_decision "env prefix git push main"         "deny"  "Bash" "FOO=1 git push origin main"
assert_decision "git -C . push origin main"        "deny"  "Bash" "git -C . push origin main"
assert_decision "git -c k=v push origin main"      "deny"  "Bash" "git -c k=v push origin main"
assert_decision "gh -R o/x pr merge --admin"       "deny"  "Bash" "gh -R o/x pr merge 5 --admin"
assert_decision "gh --repo o/x pr merge --admin"   "deny"  "Bash" "gh --repo o/x pr merge 5 --admin"
assert_decision "merge --admin ; echo"             "deny"  "Bash" "gh pr merge 5 --admin; echo done"
assert_decision "merge --admin && echo"            "deny"  "Bash" "gh pr merge 5 --admin&&echo done"
assert_decision "echo && merge --admin"            "deny"  "Bash" "echo a && gh pr merge 5 --admin"
assert_decision "merge --admin | tee"              "deny"  "Bash" "gh pr merge 5 --admin | tee o"
assert_decision "merge --admin after || "          "deny"  "Bash" "false || gh pr merge 5 --admin"
assert_decision "merge --admin on 2nd line"        "deny"  "Bash" $'echo a\ngh pr merge 5 --admin'
assert_decision "--admin=true"                     "deny"  "Bash" "gh pr merge 5 --admin=true"
assert_decision "quoted text mentioning gh pr: refused (no prose exemption)" "deny" "Bash" "echo \"a; gh pr merge 5 --admin\""
assert_decision "quoted && in git commit -m"       "allow" "Bash" "git commit -m \"a && b; c\""
assert_decision "git push origin feat 2>&1"        "allow" "Bash" "git push origin feat 2>&1"
assert_decision "chained plain merge allowed"      "allow" "Bash" "cd /tmp && gh pr merge 5 --squash"
# the PR gate applies to every segment too (no marker => two-trunk)
HOOK_CWD="$NOGIT" assert_decision "cd x && gh pr create feat→main: DENIED" "deny" "Bash" "cd x && gh pr create --base main --head feat/x"
HOOK_CWD="$NOGIT" assert_decision "VAR=1 gh pr create feat→main: DENIED"   "deny" "Bash" "VAR=1 gh pr create --base main --head feat/x"
HOOK_CWD="$NOGIT" assert_decision "gh -R o/r pr create feat→main: DENIED"  "deny" "Bash" "gh -R o/r pr create --base main --head feat/x"
HOOK_CWD="$NOGIT" assert_decision "echo; gh pr create feat→main: DENIED"   "deny" "Bash" "echo hi; gh pr create --base main --head feat/x"
HOOK_CWD="$NOGIT" assert_decision "dev→main chained: allowed"              "allow" "Bash" "cd $NOGIT && gh pr create --base main --head dev"

echo
echo "─── round 2: pushes to main without a refspec ─"
PB="$(mktemp -d)"; PBO="$(mktemp -d)"
git init -q --bare -b main "$PBO"
B="git -C $PB -c user.email=t@t -c user.name=t"
$B init -q -b main && link_origin "$PB" "$PBO" && echo x > "$PB/f" && $B add f && $B commit -qm i && $B push -q -u origin main
export HOOK_CWD="$PB"
assert_decision "on main: bare git push"            "deny"  "Bash" "git push"
assert_decision "on main: git push origin"          "deny"  "Bash" "git push origin"
assert_decision "on main: git push origin HEAD"     "deny"  "Bash" "git push origin HEAD"
assert_decision "on main: git push --tags"          "deny"  "Bash" "git push --tags"
assert_decision "on main: git push origin feat/x"   "allow" "Bash" "git push origin feat/x"
assert_decision "--all denied outright"             "deny"  "Bash" "git push --all origin"
assert_decision "--mirror denied outright"          "deny"  "Bash" "git push --mirror origin"
$B checkout -q -b feat/y
assert_decision "on feature, no upstream: bare push fails closed" "deny" "Bash" "git push"
assert_decision "on feature: git push -u origin HEAD"  "allow" "Bash" "git push -u origin HEAD"
assert_decision "on feature: git push origin"          "allow" "Bash" "git push origin"
# deadline exhausted while resolving the push target must DENY, never allow (slow git stub)
SLOWG="$(mktemp -d)"; REALGIT="$(command -v git)"
printf '#!/bin/sh\nsleep 0.25\nexec %s "$@"\n' "$REALGIT" > "$SLOWG/git"; chmod +x "$SLOWG/git"
PATH="$SLOWG:$PATH" RECONCILE_GATE_DEADLINE_MS=400 assert_decision "push: deadline exhausted mid-check: DENIED" "deny" "Bash" "git push origin"
$B push -q origin feat/y && $B branch -q --set-upstream-to=origin/feat/y
assert_decision "on feature w/ upstream: bare push allowed" "allow" "Bash" "git push"
$B branch -q --set-upstream-to=origin/main
assert_decision "feature tracking origin/main: bare push DENIED" "deny" "Bash" "git push"
$B config push.default upstream
assert_decision "feature tracking origin/main: git push origin DENIED" "deny" "Bash" "git push origin"
$B checkout -q --detach
assert_decision "detached HEAD: git push origin HEAD fails closed" "deny" "Bash" "git push origin HEAD"
rm -rf "$PB" "$PBO"
unset HOOK_CWD

echo
echo "Results: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
