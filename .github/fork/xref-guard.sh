#!/usr/bin/env bash
# Blocks GitHub cross-references in fork-only commits and fork PR text. GitHub
# links a pushed commit or saved PR text to the issue or PR it names, and replay
# gives carries new SHAs every nightly, so one reference would notify upstream
# on every sync.
#
#   xref-guard.sh text [file...]           check text (stdin when no file)
#   xref-guard.sh commits <rev-list args>  check each listed commit's message
#   xref-guard.sh pre-push <remote> <url>  git pre-push hook (refs on stdin)
#   xref-guard.sh rebasebot                rebasebot pre-push hook
set -euo pipefail

UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
FORK_PATTERN='github\.com[:/]RadekManak/t3code(\.git)?/?$'
XREF='(^|[^[:alnum:]&_/])#[0-9]+|[[:alnum:]_.-]+/[[:alnum:]_.-]+#[0-9]+|github\.com/[^/[:space:]]+/[^/[:space:]]+/(issues|pull|discussions)/[0-9]+|(^|[^[:alnum:]])[Gg][Hh]-[0-9]+'

die() { printf 'xref-guard: %s\n' "$*" >&2; exit 1; }

matches() { grep -niE -- "$XREF" || true; }

check_text() {
  local hits
  hits="$(cat "$@" | matches)"
  [[ -z "$hits" ]] && return 0
  printf 'xref-guard: GitHub cross-reference found in fork text:\n%s\n' "$hits" >&2
  printf 'Refer to upstream work in plain words, such as "upstream PR 11459".\n' >&2
  return 1
}

# Prints "<sha> <subject>" for each listed commit whose message has a reference.
offending_commits() {
  local sha
  for sha in $(git rev-list --no-merges "$@"); do
    if git log -1 --format=%B "$sha" | grep -qiE -- "$XREF"; then
      git log -1 --format='%h %s' "$sha"
    fi
  done
}

check_commits() {
  local bad
  bad="$(offending_commits "$@")"
  [[ -z "$bad" ]] && return 0
  printf 'xref-guard: these fork commits mention a GitHub issue or PR:\n%s\n' "$bad" >&2
  printf 'Reword them (git rebase -i, reword) to refer to upstream work in plain words.\n' >&2
  return 1
}

upstream_exclusions() {
  local refs=(--not --tags='v*')
  local remote
  for remote in $(git remote); do
    [[ "$(git remote get-url "$remote")" =~ pingdotgg/t3code ]] && refs+=(--remotes="$remote")
  done
  git rev-parse -q --verify refs/fork-guard/upstream-main >/dev/null && refs+=(refs/fork-guard/upstream-main)
  printf '%s\n' "${refs[@]}"
}

pre_push() {
  # $2 has url.insteadOf applied; the configured remote URL does not.
  local url="${2:-}" configured
  configured="$(git config --get "remote.${1:-}.url" || true)"
  [[ "$url" =~ $FORK_PATTERN || "$configured" =~ $FORK_PATTERN ]] || exit 0
  local ranges=() local_ref local_sha remote_ref remote_sha
  while read -r local_ref local_sha remote_ref remote_sha; do
    [[ "$local_sha" =~ ^0+$ ]] && continue
    if [[ "$remote_sha" =~ ^0+$ ]] || ! git cat-file -e "$remote_sha" 2>/dev/null; then
      ranges+=("$local_sha")
    else
      ranges+=("$local_sha" "^$remote_sha")
    fi
  done
  ((${#ranges[@]})) || exit 0
  mapfile -t exclude < <(upstream_exclusions)
  [[ -z "$(offending_commits "${ranges[@]}" "${exclude[@]}")" ]] && exit 0
  # A stale upstream remote makes new upstream commits look like fork commits.
  git fetch --quiet --no-tags "$UPSTREAM_URL" "+refs/heads/main:refs/fork-guard/upstream-main" \
    "+refs/tags/v*:refs/tags/v*" || true
  mapfile -t exclude < <(upstream_exclusions)
  check_commits "${ranges[@]}" "${exclude[@]}"
}

rebasebot_hook() {
  local source_ref="refs/remotes/source/${REBASEBOT_SOURCE:?}"
  check_commits HEAD --not "$source_ref"
  # The PR title rebasebot sends is built from the source ref name.
  printf 'Merge https://github.com/pingdotgg/t3code/tree/%s into main\n' "$REBASEBOT_SOURCE" | check_text
}

case "${1:-}" in
  text) shift; check_text "$@" ;;
  commits) shift; check_commits "$@" ;;
  pre-push) shift; pre_push "$@" ;;
  rebasebot) rebasebot_hook ;;
  *) die "usage: xref-guard.sh text|commits|pre-push|rebasebot" ;;
esac
