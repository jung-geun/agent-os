#!/usr/bin/env bash
# Publishes the source of a running AgentOS install to origin/dev WITHOUT touching the source repo's branch, index or files.
# The commit is made in a separate git worktree (default <source>-dev-sync) that stays on branch dev.
# infra/github/workflows/*.yml of the source are also committed as .github/workflows/*.yml (GitHub Actions only reads .github).
#
# usage: sync-dev-branch.sh <source-repo> [worktree]
#   AGENTOS_SYNC_MESSAGE  commit message (default "AgentOS: sync running install")
#   AGENTOS_SYNC_REMOTE   remote name or URL (default origin; tests point it at a local bare repo)
#   AGENTOS_SYNC_ALLOW    allow-list file (default: sync-dev-branch.allow next to this script)
#   AGENTOS_PUBLISH_DENY  file of private patterns (one extended regex per line, # comments, case-insensitive; default
#                         ~/.config/agentos/publish-deny.txt). Every file of the tree to be pushed (not only the new lines) is
#                         checked; a hit refuses the push (exit 2) and lists file names only. A missing file only warns.
# exit codes: 0 pushed or nothing to do · 1 usage · 2 secret found (nothing committed or pushed) · 3 dev diverged / conflict
#             4 git or push failure
# Never force-pushes. Bash 3.2 compatible (macOS /bin/bash).
set -euo pipefail

fail() { code=$1; shift; echo "sync-dev-branch: $*" >&2; exit "$code"; }
[ $# -ge 1 ] && [ -n "${1:-}" ] || fail 1 "usage: $0 <source-repo> [worktree]"

here=$(cd "$(dirname "$0")" && pwd)
remote=${AGENTOS_SYNC_REMOTE:-origin}
message=${AGENTOS_SYNC_MESSAGE:-AgentOS: sync running install}
allow_file=${AGENTOS_SYNC_ALLOW:-$here/sync-dev-branch.allow}
deny_file=${AGENTOS_PUBLISH_DENY:-$HOME/.config/agentos/publish-deny.txt}
branch=${AGENTOS_SYNC_BRANCH:-dev}
case "$branch" in
  dev) ;;
  ci/*) git check-ref-format --branch "$branch" >/dev/null || fail 1 "invalid CI branch" ;;
  *) fail 1 "target must be dev or ci/*" ;;
esac
syncref="refs/agentos-sync/$branch"
export GIT_SSH_COMMAND=${GIT_SSH_COMMAND:-'ssh -o BatchMode=yes'}
export GIT_TERMINAL_PROMPT=0

source_repo=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || fail 4 "not a git repository: $1"
worktree=${2:-${source_repo}-dev-sync}
case "$worktree" in /*) ;; *) worktree="$PWD/$worktree" ;; esac
[ "$worktree" != "$source_repo" ] || fail 1 "the worktree must not be the source repository"

mkdir -p "$(dirname "$worktree")"
lock="$worktree.lock"
mkdir "$lock" 2>/dev/null || fail 4 "another sync is running ($lock)"
tmp=$(mktemp -d)
cleanup() { rm -rf "$tmp"; rmdir "$lock" 2>/dev/null || true; }
trap cleanup EXIT

# --- origin/dev -------------------------------------------------------------------------------------------------------------
set +e
git -C "$source_repo" ls-remote --exit-code --heads "$remote" "$branch" > /dev/null 2>&1
rc=$?
set -e
has_remote=0
case $rc in
  0) has_remote=1 ;;
  2) has_remote=0 ;;
  *) fail 4 "cannot reach $remote" ;;
esac
if [ $has_remote = 1 ]; then
  git -C "$source_repo" fetch --quiet "$remote" "+refs/heads/$branch:$syncref" || fail 4 "git fetch $remote $branch failed"
fi

# --- worktree -----------------------------------------------------------------------------------------------------------------
if [ ! -e "$worktree/.git" ]; then
  if [ -e "$worktree" ] && [ -n "$(ls -A "$worktree" 2>/dev/null)" ]; then fail 4 "$worktree exists and is not a git worktree"; fi
  git -C "$source_repo" worktree prune
  if git -C "$source_repo" rev-parse --verify --quiet "refs/heads/$branch" > /dev/null; then
    git -C "$source_repo" worktree add --quiet "$worktree" "$branch" || fail 4 "git worktree add failed ($branch may be checked out elsewhere)"
  elif [ $has_remote = 1 ]; then
    git -C "$source_repo" worktree add --quiet --no-track -b "$branch" "$worktree" "$syncref" || fail 4 "git worktree add failed"
  else
    git -C "$source_repo" worktree add --quiet -b "$branch" "$worktree" HEAD || fail 4 "git worktree add failed"
  fi
fi
current=$(git -C "$worktree" rev-parse --abbrev-ref HEAD 2>/dev/null) || fail 4 "$worktree is not a usable worktree"
[ "$current" = "$branch" ] || fail 4 "$worktree is on branch $current, expected $branch"

# The worktree is ours: drop leftovers of an interrupted run, then catch up with origin/dev.
git -C "$worktree" reset --quiet --hard HEAD
git -C "$worktree" clean -fdq
if [ $has_remote = 1 ]; then
  if git -C "$worktree" merge-base --is-ancestor HEAD "$syncref"; then
    git -C "$worktree" merge --quiet --ff-only "$syncref" || fail 4 "fast-forward to $remote/$branch failed"
  elif git -C "$worktree" merge-base --is-ancestor "$syncref" HEAD; then
    :  # only our own unpushed sync commits are ahead
  else
    # Diverged: replay our own sync commits on top of origin/dev; give up on any conflict.
    if ! git -C "$worktree" -c user.name="AgentOS Agent" -c user.email=agentos@localhost rebase --quiet "$syncref" > /dev/null 2>&1; then
      git -C "$worktree" rebase --abort > /dev/null 2>&1 || true
      fail 3 "$branch diverged from $remote/$branch and could not be rebased; resolve it in $worktree"
    fi
  fi
fi

# --- mirror the source's files ----------------------------------------------------------------------------------------------
git -C "$source_repo" ls-files -co --exclude-standard -z > "$tmp/all"
: > "$tmp/files"
while IFS= read -r -d '' path; do
  if [ -L "$source_repo/$path" ] || [ -f "$source_repo/$path" ]; then printf '%s\0' "$path" >> "$tmp/files"; fi
done < "$tmp/all"
# Files tracked in the worktree that the source no longer has disappear; .git is never touched (it is not tracked).
git -C "$worktree" ls-files -z | (cd "$worktree" && xargs -0 rm -f --) || true
if [ -s "$tmp/files" ]; then
  rsync -a --from0 --files-from="$tmp/files" "$source_repo/" "$worktree/" || fail 4 "rsync failed"
fi
# GitHub workflows: their sources live in infra/github/workflows/ (the AgentOS self-upgrade never writes .github), and the copies
# GitHub runs are made here, in .github/workflows/ of the mirror. A workflow whose source is gone disappears with the mirror step above.
materialized=()
for file in "$worktree"/infra/github/workflows/*.yml "$worktree"/infra/github/workflows/*.yaml; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  mkdir -p "$worktree/.github/workflows"
  cp "$file" "$worktree/.github/workflows/${file##*/}"
  materialized+=(".github/workflows/${file##*/}")
done
git -C "$worktree" add -A
if [ -s "$tmp/files" ]; then git -C "$worktree" add -f --pathspec-from-file="$tmp/files" --pathspec-file-nul; fi
if [ ${#materialized[@]} -gt 0 ]; then git -C "$worktree" add -f -- "${materialized[@]}"; fi

push_dev() {
  if [ $has_remote = 0 ] && git -C "$source_repo" remote | grep -Fxq -- "$remote"; then
    GIT_SSH_COMMAND=$GIT_SSH_COMMAND git -C "$worktree" push --quiet -u "$remote" "$branch" || fail 4 "git push failed"
  else
    GIT_SSH_COMMAND=$GIT_SSH_COMMAND git -C "$worktree" push --quiet "$remote" "$branch" || fail 4 "git push failed (not forced; the commit stays in $worktree)"
  fi
}

# --- private-pattern scan of the whole tree ----------------------------------------------------------------------------------
# The patterns are the owner's personal identifiers (names, accounts, hosts, ids); the file stays private, so neither the patterns
# nor the matching lines are ever printed: only the names of the files that match.
if [ -f "$deny_file" ]; then
  grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$deny_file" > "$tmp/deny" || true
  if [ -s "$tmp/deny" ]; then
    set +e
    grep -qiE -f "$tmp/deny" /dev/null 2> /dev/null; rc=$?   # 2 = a pattern is not a valid regular expression
    set -e
    if [ $rc -eq 2 ]; then
      git -C "$worktree" reset --quiet
      fail 2 "refused: $deny_file contains an invalid regular expression (patterns not shown)"
    fi
    (cd "$worktree" && git ls-files -z | xargs -0 grep -sIliE -f "$tmp/deny" --) > "$tmp/denied" 2> /dev/null || true
    if [ -s "$tmp/denied" ]; then
      git -C "$worktree" reset --quiet
      echo "sync-dev-branch: refused: private patterns ($deny_file) found in (patterns and values not shown):" >&2
      sort -u "$tmp/denied" | sed 's/^/  /' >&2
      exit 2
    fi
  fi
else
  echo "sync-dev-branch: warning: no $deny_file; the tree was NOT checked for private data" >&2
fi

if git -C "$worktree" diff --cached --quiet; then
  # Nothing new to commit; push only sync commits an earlier failed push left behind.
  if [ $has_remote = 0 ] || ! git -C "$worktree" merge-base --is-ancestor HEAD "$syncref"; then
    push_dev
    echo "sync-dev-branch: pushed existing commit $(git -C "$worktree" rev-parse --short HEAD)"
  else
    echo "sync-dev-branch: nothing changed; $branch is up to date"
  fi
  exit 0
fi

# --- secret scan of the staged diff ----------------------------------------------------------------------------------------
allowed=()
if [ -f "$allow_file" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [ -z "$line" ] || allowed+=("$line")
  done < "$allow_file"
fi
is_allowed() { local item; for item in ${allowed[@]+"${allowed[@]}"}; do [ "$item" = "$1" ] && return 0; done; return 1; }
excludes=()
for item in ${allowed[@]+"${allowed[@]}"}; do excludes+=(":(exclude,literal)$item"); done

dashes='-----'
pattern="${dashes}BEGIN [A-Z ]*PRIVATE KEY"'|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{32,}|[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}'
: > "$tmp/flagged"
git -C "$worktree" diff --cached -U0 --no-color --no-ext-diff --diff-filter=AMCR -- . ${excludes[@]+"${excludes[@]}"} \
  | awk '/^\+\+\+ b\//{file=substr($0,7);next} /^\+\+\+ /{file="";next} /^\+/{ if(file!="") print file "\t" substr($0,2) }' > "$tmp/added"
# Under tests/ a match is ignored only when the matched value itself says it is fake (fixture, fake, ForTests, not-a-real,
# LEAKCHECK, example, dummy, placeholder, or the base64 "123456789012345678" Discord placeholder). Anywhere else, and any
# test value without such a marker, still refuses the push.
fake='fixture|fake|fortests|not-a-real|leakcheck|example|dummy|placeholder|MTIzNDU2Nzg5MDEyMzQ1Njc4'
# A test may also carry a stand-in private key written on one line ("-----BEGIN … PRIVATE KEY-----\n<a few chars>\n-----END …"):
# a block whose whole body is under 200 characters cannot hold a real key (an Ed25519 OpenSSH key is about 400, RSA far more),
# so under tests/ such a one-line block is removed before the scan. A key spread over several lines is still refused.
short_key="${dashes}BEGIN [A-Z ]*PRIVATE KEY${dashes}.{0,200}${dashes}END [A-Z ]*PRIVATE KEY${dashes}"
grep -E -e "$pattern" "$tmp/added" | while IFS=$'\t' read -r file text; do
  case "$file" in
    tests/*) printf '%s\n' "$text" | sed -E "s/${short_key}//g" | grep -oE -e "$pattern" | grep -viqE -e "$fake" && printf '%s\n' "$file" ;;
    *) printf '%s\n' "$file" ;;
  esac
done | sort -u >> "$tmp/flagged" || true
while IFS= read -r -d '' path; do
  base=${path##*/}
  case "$base" in .env|.env.*|*.env) is_allowed "$path" || printf '%s\n' "$path" >> "$tmp/flagged" ;; esac
done < <(git -C "$worktree" diff --cached --name-only -z --diff-filter=AMCR)
if [ -s "$tmp/flagged" ]; then
  git -C "$worktree" reset --quiet
  echo "sync-dev-branch: refused: possible secret in (values not shown):" >&2
  sort -u "$tmp/flagged" | sed 's/^/  /' >&2
  exit 2
fi

# --- commit and push --------------------------------------------------------------------------------------------------------
stat=$(git -C "$worktree" diff --cached --shortstat)
git -C "$worktree" diff --cached --name-status | head -20 > "$tmp/names"
git -C "$worktree" -c user.name="AgentOS Agent" -c user.email=agentos@localhost -c commit.gpgsign=false \
  commit --quiet --no-verify --author="${AGENTOS_COMMIT_AUTHOR:-jung-geun <58395394+jung-geun@users.noreply.github.com>}" \
  --trailer "Co-authored-by: AgentOS Agent <agentos@localhost>" -m "$message" > /dev/null || fail 4 "git commit failed"
sha=$(git -C "$worktree" rev-parse --short HEAD)
push_dev
echo "sync-dev-branch: pushed $sha to $remote/$branch ($stat)"
cat "$tmp/names"
