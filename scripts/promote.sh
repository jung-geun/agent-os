#!/usr/bin/env bash
#   scripts/promote.sh ci [--source DIR] [--base DIR|none] [--remote NAME|URL] [--dry-run]
#       Exports the same source sent to neo and pushes a CI-only branch, without staging evidence.
# promote.sh — moves a source tree that the staging Mac (dev-mac) has verified towards production (docs/release.md).
#
#   scripts/promote.sh push --staging-result FILE [--source DIR] [--base DIR|none] [--remote NAME|URL] [--repo DIR]
#                           [--allow-deletions] [--dry-run]
#       FILE is the JSON that scripts/deploy-staging.sh printed as its last stdout line. Only when it says "ok":true and its
#       sourceHash equals the hash of SOURCE now (computed by deploy-staging.sh itself, same --base) is exactly that tree
#       (the files deploy-staging sends, fills from --base included) committed to the dev branch with sync-dev-branch.sh.
#       The commit message carries the record: Neo-Verified-Source / -At / -Remote / -Health / -Tests trailers.
#       Files the dev branch has but the tree lacks are deleted there; outside apps/ packages/ scripts/ tests/ infra/ docs/
#       that is refused unless --allow-deletions (a working copy that simply lacks a root file must not delete it).
#
#   scripts/promote.sh tag vX.Y.Z [--from dev] [--commit SHA] [--remote NAME|URL] [--repo DIR] [--allow-unverified] [--dry-run]
#       Fast-forwards main to the dev commit (default the head of --from) and pushes an annotated tag on it, atomically
#       (both or neither). Refused when: the tag exists or is not newer than the newest stable tag, package.json "version"
#       is not X.Y.Z (this script never edits it), CHANGELOG.md has no non-empty section for X.Y.Z, the commit has no
#       Neo-Verified-Source trailer (unless --allow-unverified), or main is not an ancestor of the commit (no merges here).
#       The tag message is the CHANGELOG section plus the dev-mac record. Production then updates itself from the tag.
#
# Defaults: --source this script's checkout, --base and --repo ~/code/agent-os (the production checkout; --repo only
# resolves a remote NAME to its URL), --remote origin, --from dev. Nothing is ever force-pushed; every git step runs in a
# temporary directory, so no checkout, index or branch of yours is touched. --dry-run does every check and prints what
# would be pushed, without pushing. Progress goes to stderr; the last stdout line is one JSON object.
# exit codes: 0 done · 1 usage · 2 refused (a check failed, or sync-dev-branch found a secret) · 3 dev diverged · 4 git/push failure
# Bash 3.2 compatible (macOS /bin/bash).
set -euo pipefail

here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy="$here/deploy-staging.sh"; sync="$here/sync-dev-branch.sh"
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=20}"

say(){ printf 'promote: %s\n' "$*" >&2; }
die(){ local code=$1; shift; printf 'promote: %s\n' "$*" >&2; exit "$code"; }
usage(){ sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; }
json_str(){ local s="${1-}"; s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="$(printf '%s' "$s" | tr '\n\r\t' '   ' | tr -d '\000-\037')"; printf '"%s"' "$s"; }
agent_git(){ git -c user.name="AgentOS Agent" -c user.email=agentos@localhost -c commit.gpgsign=false -c tag.gpgsign=false "$@"; }

cmd="${1:-}"; [ $# -gt 0 ] && shift
case "$cmd" in push|tag|ci) ;; -h|--help|help) usage; exit 0;; *) usage >&2; exit 1;; esac

source_dir="$(cd -P "$here/.." && pwd)"; base="$HOME/code/agent-os"; repo="$HOME/code/agent-os"; remote="origin"
staging_result=""; dry=0; allow_deletions=0; allow_unverified=0; from="dev"; commit=""; version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --source) source_dir="${2:?--source needs a directory}"; shift 2;;
    --staging-result) staging_result="${2:?--staging-result needs a file}"; shift 2;;
    --base) base="${2:?--base needs a directory or none}"; shift 2;;
    --remote) remote="${2:?--remote needs a name or URL}"; shift 2;;
    --repo) repo="${2:?--repo needs a directory}"; shift 2;;
    --from) from="${2:?--from needs a branch}"; shift 2;;
    --commit) commit="${2:?--commit needs a commit}"; shift 2;;
    --dry-run) dry=1; shift;;
    --allow-deletions) allow_deletions=1; shift;;
    --allow-unverified) allow_unverified=1; shift;;
    -h|--help) usage; exit 0;;
    --*) die 1 "unknown option $1";;
    *) [ "$cmd" = tag ] && [ -z "$version" ] || die 1 "unexpected argument $1"; version="$1"; shift;;
  esac
done
printf '%s' "$from" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$' && [ "$from" != main ] || die 1 "--from must be a branch name other than main"

# A remote NAME is looked up in --repo; a URL or a path is used as it is.
resolve_remote(){
  local url
  if url="$(git -C "$repo" remote get-url "$remote" 2>/dev/null)" && [ -n "$url" ]; then printf '%s' "$url"; return; fi
  case "$remote" in */*|*:*) printf '%s' "$remote";; *) die 1 "remote '$remote' is not a remote of $repo (give --remote URL or --repo)";; esac
}

tmp_root="${TMPDIR:-/tmp}"; tmp="$(mktemp -d "${tmp_root%/}/agentos-promote.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# ---- push: the dev-mac-verified tree → dev -----------------------------------------------------------------------------------
promote_push(){
  [ -n "$staging_result" ] || die 1 "push needs --staging-result <the JSON line deploy-staging.sh printed>"
  [ -f "$staging_result" ] || die 1 "no such file: $staging_result"
  local line; line="$(grep '^{' "$staging_result" | tail -n 1 || true)"
  [ -n "$line" ] || die 2 "$staging_result holds no deploy-staging JSON"
  field(){ printf '%s' "$line" | grep -oE "\"$1\":\"[^\"]*\"" | head -n 1 | sed -E "s/^\"$1\":\"(.*)\"$/\\1/" || true; }
  local ok verified at sremote health tests spec
  ok="$(printf '%s' "$line" | grep -oE '"ok":(true|false)' | head -n 1 | sed 's/.*://' || true)"
  verified="$(printf '%s' "$line" | grep -oE '"sourceHash":"[0-9a-f]{64}"' | head -n 1 | sed -E 's/.*:"([0-9a-f]+)"/\1/' || true)"
  at="$(field at)"; sremote="$(field remote)"; health="$(field health)"; tests="$(field tests)"; spec="$(field testSpec | cut -c1-300)"
  [ "$ok" = true ] || die 2 "the staging deploy did not succeed (ok:${ok:-missing}); fix it and deploy to dev-mac again before promoting"
  [ -n "$verified" ] || die 2 "$staging_result has no sourceHash"
  [ -n "$at" ] || at="$(date -u -r "$staging_result" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)"

  # The tree as deploy-staging.sh would send it now, hashed by deploy-staging.sh itself.
  bash "$deploy" --export "$tmp/tree" --source "$source_dir" --base "$base" > "$tmp/export.json" || die 4 "could not export $source_dir"
  local current; current="$(grep -oE '"sourceHash":"[0-9a-f]{64}"' "$tmp/export.json" | head -n 1 | sed -E 's/.*:"([0-9a-f]+)"/\1/')"
  if [ "$current" != "$verified" ]; then
    die 2 "dev-mac에서 검증한 트리가 아닙니다 (dev-mac 검증 ${verified:0:12}…, 지금 ${current:0:12}…). 작업 사본이 그 뒤 바뀌었거나 --base가 배포 때와 다릅니다. deploy-staging.sh로 다시 배포·테스트한 뒤 그 결과로 promote 하세요."
  fi
  say "source ${source_dir} = dev-mac-verified tree ${verified:0:12} (deploy at ${at}, health ${health:-?}, tests ${tests:-?})"
  [ "$tests" = passed ] || say "주의: dev-mac 테스트 결과가 '${tests:-unknown}'입니다 (--tests 없이 배포했다면 not_run)."

  local url; url="$(resolve_remote)"
  local heads; heads="$(git ls-remote --heads "$url" 2>"$tmp/err")" || die 4 "cannot reach the remote: $(head -c 300 "$tmp/err")"
  local dev_sha main_sha
  dev_sha="$(printf '%s\n' "$heads" | awk '$2=="refs/heads/dev"{print $1}')"
  main_sha="$(printf '%s\n' "$heads" | awk '$2=="refs/heads/main"{print $1}')"

  # The export becomes a throw-away repository: sync-dev-branch.sh needs a git source, and its worktree lives in $tmp too.
  local tree="$tmp/tree"
  git -C "$tree" init -q -b promote-base
  if [ -n "$dev_sha" ]; then agent_git -C "$tree" fetch -q "$url" "+refs/heads/dev:refs/promote/dev" || die 4 "git fetch dev failed"
  elif [ -n "$main_sha" ]; then agent_git -C "$tree" fetch -q --update-head-ok "$url" "+refs/heads/main:refs/heads/promote-base" || die 4 "git fetch main failed"
  else agent_git -C "$tree" commit -q --allow-empty -m "AgentOS: promote base"; fi

  # What the dev branch would lose.
  local deleted="" outside=""
  if [ -n "$dev_sha" ]; then
    git -C "$tree" ls-tree -r -z --name-only refs/promote/dev | tr '\0' '\n' | LC_ALL=C sort > "$tmp/old"
    git -C "$tree" ls-files -co --exclude-standard -z | tr '\0' '\n' | LC_ALL=C sort > "$tmp/new"
    deleted="$(LC_ALL=C comm -23 "$tmp/old" "$tmp/new" | grep -v '^\.github/workflows/' || true)"
    outside="$(printf '%s\n' "$deleted" | grep -vE '^(apps|packages|scripts|tests|infra|docs)/' | grep -v '^$' || true)"
    if [ -n "$deleted" ]; then
      say "dev 브랜치에서 지워질 파일 $(printf '%s\n' "$deleted" | grep -c .)개:"; printf '%s\n' "$deleted" | head -n 30 | sed 's/^/  - /' >&2
    fi
    if [ -n "$outside" ] && [ $allow_deletions = 0 ]; then
      die 2 "관리 폴더(apps/ packages/ scripts/ tests/ infra/ docs/) 밖의 파일이 dev에서 지워집니다: $(printf '%s' "$outside" | tr '\n' ' ' | cut -c1-400). 작업 사본에 없는 것뿐이라면 작업 사본(또는 deploy-staging.sh의 fill 목록)에 넣고 dev-mac에 다시 배포하세요. 정말 지울 거면 --allow-deletions."
    fi
  fi

  local message
  message="AgentOS: dev-mac에서 검증한 트리 ${verified:0:12}

Neo-Verified-Source: ${verified}
Neo-Verified-At: ${at}
Neo-Remote: ${sremote:-unknown}
Neo-Health: ${health:-unknown}
Neo-Tests: ${tests:-unknown}${spec:+ (${spec})}"
  if [ $dry = 1 ]; then
    say "dry run: nothing pushed. Would commit to dev on ${url}:"; printf '%s\n' "$message" | sed 's/^/    /' >&2
    printf '{"ok":true,"dryRun":true,"command":"push","sourceHash":%s,"remote":%s,"deletions":%s}\n' "$(json_str "$verified")" "$(json_str "$url")" "$(printf '%s\n' "$deleted" | grep -c . || true)"
    return
  fi

  local rc=0
  AGENTOS_SYNC_REMOTE="$url" AGENTOS_SYNC_MESSAGE="$message" bash "$sync" "$tree" "$tmp/worktree" >&2 || rc=$?
  [ $rc = 0 ] || die "$rc" "sync-dev-branch.sh failed (exit $rc); nothing was force-pushed"
  # Same tree already on dev (nothing to commit): record this verification with an empty commit so `tag` finds it.
  if ! git -C "$tmp/worktree" log -1 --format=%B | grep -qx "Neo-Verified-Source: ${verified}"; then
    agent_git -C "$tmp/worktree" commit -q --allow-empty --no-verify -m "$message" || die 4 "git commit failed"
    git -C "$tmp/worktree" push -q "$url" dev || die 4 "git push failed (not forced)"
    say "dev already had this tree; recorded the verification in an empty commit"
  fi
  local head remote_head
  head="$(git -C "$tmp/worktree" rev-parse HEAD)"
  remote_head="$(git ls-remote --heads "$url" dev | awk '{print $1}')"
  [ "$head" = "$remote_head" ] || die 4 "dev on the remote is ${remote_head:-missing}, expected $head"
  say "pushed: dev = ${head:0:12} (dev-mac-verified ${verified:0:12}). Tag it once stable: scripts/promote.sh tag vX.Y.Z"
  printf '{"ok":true,"command":"push","branch":"dev","commit":%s,"sourceHash":%s,"remote":%s}\n' "$(json_str "$head")" "$(json_str "$verified")" "$(json_str "$url")"
}

# ---- tag: a dev commit → main + vX.Y.Z -------------------------------------------------------------------------------------
stable='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
newer(){ # newer A B: A > B (both vX.Y.Z)
  local a b; a="$(printf '%s' "${1#v}" | tr . ' ')"; b="$(printf '%s' "${2#v}" | tr . ' ')"
  set -- $a $b; [ "$1" -gt "$4" ] || { [ "$1" -eq "$4" ] && { [ "$2" -gt "$5" ] || { [ "$2" -eq "$5" ] && [ "$3" -gt "$6" ]; }; }; }
}
promote_tag(){
  [ -n "$version" ] || die 1 "tag needs a version: scripts/promote.sh tag vX.Y.Z"
  printf '%s' "$version" | grep -Eq "$stable" || die 1 "$version is not a stable release tag (vMAJOR.MINOR.PATCH, nothing after it)"
  local url; url="$(resolve_remote)"
  local refs; refs="$(git ls-remote "$url" 2>"$tmp/err")" || die 4 "cannot reach the remote: $(head -c 300 "$tmp/err")"
  local dev_sha main_sha
  dev_sha="$(printf '%s\n' "$refs" | awk -v r="refs/heads/$from" '$2==r{print $1}')"
  main_sha="$(printf '%s\n' "$refs" | awk '$2=="refs/heads/main"{print $1}')"
  [ -n "$dev_sha" ] || die 2 "the remote has no branch $from"
  printf '%s\n' "$refs" | awk -v r="refs/tags/$version" '$2==r{found=1} END{exit !found}' && die 2 "tag $version already exists on the remote"
  local newest="" t
  for t in $(printf '%s\n' "$refs" | awk '$2 ~ /^refs\/tags\// && $2 !~ /\^\{\}$/ {sub(/^refs\/tags\//,"",$2); print $2}'); do
    printf '%s' "$t" | grep -Eq "$stable" || continue
    if [ -z "$newest" ] || newer "$t" "$newest"; then newest="$t"; fi
  done
  [ -z "$newest" ] || newer "$version" "$newest" || die 2 "$version is not newer than the newest release tag $newest (production only moves forward)"

  local repo_tmp="$tmp/repo"
  git init -q --bare "$repo_tmp"
  local specs="+refs/heads/$from:refs/heads/$from"; [ -n "$main_sha" ] && specs="$specs +refs/heads/main:refs/heads/main"
  # shellcheck disable=SC2086
  git -C "$repo_tmp" fetch -q "$url" $specs || die 4 "git fetch failed"
  local target="$dev_sha"
  if [ -n "$commit" ]; then
    target="$(git -C "$repo_tmp" rev-parse -q --verify "$commit^{commit}")" || die 2 "unknown commit $commit"
    git -C "$repo_tmp" merge-base --is-ancestor "$target" "$dev_sha" || die 2 "$commit is not on $from"
  fi

  local pkg; pkg="$(git -C "$repo_tmp" show "$target:package.json" 2>/dev/null | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  if [ "v$pkg" != "$version" ]; then
    die 2 "package.json version is ${pkg:-missing} at ${target:0:12}, not ${version#v}. This script never edits it: raise the version in the working copy (docs/release.md \"버전 올리기\"), deploy to dev-mac, promote push, then tag."
  fi
  git -C "$repo_tmp" show "$target:CHANGELOG.md" > "$tmp/CHANGELOG.md" 2>/dev/null || die 2 "CHANGELOG.md is missing at ${target:0:12}"
  local v="${version#v}" re
  re="^##?#?#?[[:space:]]*[[]?v?${v//./[.]}[]]?([^0-9.]|$)"
  awk -v re="$re" '
    found==0 && $0 ~ re { match($0,/^#+/); level=RLENGTH; found=1; next }
    found==1 { if (match($0,/^#+[ \t]/) && RLENGTH-1 <= level) exit; print }
  ' "$tmp/CHANGELOG.md" | awk 'NF{if(started)for(i=0;i<blank;i++)print "";started=1;blank=0;print;next}{blank++}' > "$tmp/section"
  grep -q '[^[:space:]]' "$tmp/section" || die 2 "CHANGELOG.md has no section for $version (a heading such as \"## [${v}] - $(date +%Y-%m-%d)\" with the changes below it). Write it in the working copy, deploy to dev-mac, promote push, then tag."

  local body record carrier tree_of_target
  # The record sits on the commit promote push made. Commits on top that change no file (an empty "ci: …" commit that wakes up
  # GitHub Actions) keep that tree, so the nearest first-parent ancestor with the same tree and a record vouches for the target.
  carrier="$target";tree_of_target="$(git -C "$repo_tmp" rev-parse "$target^{tree}")"
  while :; do
    body="$(git -C "$repo_tmp" log -1 --format=%B "$carrier")"
    printf '%s\n' "$body" | grep -Eq '^Neo-Verified-Source: [0-9a-f]{64}$' && break
    git -C "$repo_tmp" rev-parse -q --verify "$carrier^" >/dev/null || break
    [ "$(git -C "$repo_tmp" rev-parse "$carrier^^{tree}")" = "$tree_of_target" ] || break
    carrier="$(git -C "$repo_tmp" rev-parse "$carrier^")"
  done
  [ "$carrier" = "$target" ] || say "검증 기록: ${carrier:0:12} (파일 내용이 ${target:0:12}과 같음)"
  record="$(printf '%s\n' "$body" | grep -E '^Neo-(Verified-Source|Verified-At|Remote|Health|Tests): ' || true)"
  if ! printf '%s\n' "$record" | grep -Eq '^Neo-Verified-Source: [0-9a-f]{64}$'; then
    [ $allow_unverified = 1 ] || die 2 "${target:0:12} has no dev-mac verification record (Neo-Verified-Source). Only commits made by scripts/promote.sh push are tagged; --allow-unverified overrides."
    say "주의: dev-mac 검증 기록 없이 태그합니다 (--allow-unverified)"; record="Neo-Verified-Source: none (--allow-unverified)"
  fi

  # A main that agents may not push to takes the commit through a pull request. Once merged, only the tag is pushed, and only when
  # the merge changed no file: main is then exactly the tree dev-mac ran.
  local merged=0
  if [ -n "$main_sha" ] && [ "$main_sha" != "$target" ] && git -C "$repo_tmp" merge-base --is-ancestor "$target" "$main_sha" \
    && [ "$(git -C "$repo_tmp" rev-parse "$main_sha^{tree}")" = "$(git -C "$repo_tmp" rev-parse "$target^{tree}")" ]; then merged=1; fi
  if [ $merged = 0 ] && [ -n "$main_sha" ] && [ "$main_sha" != "$target" ] && ! git -C "$repo_tmp" merge-base --is-ancestor "$main_sha" "$target"; then
    die 2 "main (${main_sha:0:12}) is not an ancestor of ${target:0:12}: no fast-forward. Bring main's changes into the working copy, deploy to dev-mac, promote push, then tag (merging here would tag a tree dev-mac never ran)."
  fi

  { printf 'AgentOS %s\n\n' "$version"; cat "$tmp/section"; printf '\n%s\nDev-Commit: %s\n' "$record" "$target"; } > "$tmp/tagmsg"
  local ident=(); git -C "$repo_tmp" config user.email >/dev/null 2>&1 || ident=(-c user.name="AgentOS Agent" -c user.email=agentos@localhost)
  git ${ident[@]+"${ident[@]}"} -c tag.gpgsign=false -C "$repo_tmp" tag -a "$version" -F "$tmp/tagmsg" "$target" || die 4 "git tag failed"
  local moves="main ${main_sha:+${main_sha:0:12} }→ ${target:0:12}"; [ "$main_sha" = "$target" ] && moves="main already at ${target:0:12}"
  [ $merged = 0 ] || moves="main ${main_sha:0:12} already contains ${target:0:12} (merged, same files)"
  if [ $dry = 1 ]; then
    say "dry run: nothing pushed. Would push to ${url}: ${moves}, tag ${version}. Tag message:"; sed 's/^/    /' "$tmp/tagmsg" >&2
    printf '{"ok":true,"dryRun":true,"command":"tag","tag":%s,"commit":%s,"remote":%s}\n' "$(json_str "$version")" "$(json_str "$target")" "$(json_str "$url")"
    return
  fi
  local pushes=("refs/tags/$version:refs/tags/$version"); [ $merged = 1 ] || pushes=("$target:refs/heads/main" "${pushes[@]}")
  git -C "$repo_tmp" push -q --atomic "$url" "${pushes[@]}" 2>"$tmp/err" \
    || die 4 "git push failed (not forced; nothing changed on the remote). If main is protected, merge $from into main with a pull request (a merge commit, no squash) and run this again: $(head -c 400 "$tmp/err")"
  local peeled; peeled="$(git ls-remote "$url" "refs/tags/$version^{}" | awk '{print $1}')"
  [ "$peeled" = "$target" ] || die 4 "the remote tag $version points at ${peeled:-nothing}, expected $target"
  say "pushed: ${moves}, tag ${version}. Production checks tags every 6 h and applies it when upgrade.autoRelease is on (default)."
  printf '{"ok":true,"command":"tag","tag":%s,"commit":%s,"remote":%s}\n' "$(json_str "$version")" "$(json_str "$target")" "$(json_str "$url")"
}

promote_ci(){
  local tree="$tmp/tree" url hash branch head
  [ -s "${AGENTOS_PUBLISH_DENY:-$HOME/.config/agentos/publish-deny.txt}" ] || die 2 "CI push requires a publish deny list"
  url="$(resolve_remote)"
  bash "$deploy" --export "$tree" --source "$source_dir" --base "$base" > "$tmp/export.json" || die 4 "could not export source"
  hash="$(grep -oE '"sourceHash":"[0-9a-f]{64}"' "$tmp/export.json" | cut -d '"' -f4)"
  [ -n "$hash" ] || die 2 "missing source hash"
  branch="ci/$(date -u +%Y%m%dT%H%M%SZ)-${hash:0:12}"
  if [ "$dry" = 1 ]; then
    printf '{"ok":true,"dryRun":true,"branch":%s,"sourceHash":%s}\n' "$(json_str "$branch")" "$(json_str "$hash")"
    return
  fi
  git -C "$tree" init -q -b ci-base
  git -C "$tree" config gc.auto 0
  git -C "$tree" config maintenance.auto false
  agent_git -C "$tree" fetch -q --update-head-ok "$url" "refs/heads/dev:refs/heads/ci-base" || die 4 "could not fetch dev"
  AGENTOS_SYNC_BRANCH="$branch" AGENTOS_SYNC_REMOTE="$url" AGENTOS_SYNC_MESSAGE="CI candidate $hash" bash "$sync" "$tree" "$tmp/worktree" >&2
  head="$(git -C "$tmp/worktree" rev-parse HEAD)"
  if [ "$(git ls-remote --heads "$url" "refs/heads/$branch" | awk '{print $1}')" != "$head" ]; then
    git -C "$tmp/worktree" push -q "$url" "HEAD:refs/heads/$branch" || die 4 "could not push candidate branch"
  fi
  printf '{"ok":true,"command":"ci","branch":%s,"commit":%s,"sourceHash":%s}\n' "$(json_str "$branch")" "$(json_str "$head")" "$(json_str "$hash")"
}

case "$cmd" in push) promote_push;; ci) promote_ci;; tag) promote_tag;; esac
