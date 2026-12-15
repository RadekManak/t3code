#!/usr/bin/env bash
# Fork carry inspection. A replay is: synthetic merge S (tree equal to its
# upstream-tag parent) followed by the replayed carries.
#
#   carries.sh list <rev>              carries of <rev> in replay order ("<sha> <subject>")
#   carries.sh base-tag <rev>          upstream nightly tag that <rev> replays onto
#   carries.sh check <base> <head>     fail when a carry of <base> is missing from <head>
#
# A carry that adapts an open upstream PR names it with an "Upstream-PR: <number>"
# trailer. Once upstream merges that PR, rebasebot drops the carry (.rebasebot.yaml
# classify) and check accepts its absence.
#
# Upstream refs must be present locally (refs/tags/v*-nightly.*).
set -euo pipefail

upstream_tag_of() { git describe --tags --exact-match --match 'v*-nightly.*' "$1" 2>/dev/null; }

# Newest synthetic merge reachable from <rev>, or nothing for a pre-sync base.
synthetic_merge() {
  local c p2
  for c in $(git rev-list --merges -n 200 "$1"); do
    p2="$(git rev-parse "$c^2")"
    [[ "$(git rev-parse "$c^{tree}")" == "$(git rev-parse "$p2^{tree}")" ]] || continue
    upstream_tag_of "$p2" >/dev/null || continue
    echo "$c"
    return
  done
}

# Lists carries in the order they entered <rev>'s first-parent history, the order a
# replay needs. Commit dates can put a feature carry before a carry it builds on.
list() {
  local s carries f
  s="$(synthetic_merge "$1")"
  if [[ -n "$s" ]]; then
    carries="$(git rev-list --reverse --no-merges "$1" --not "$s")"
  else
    carries="$(git rev-list --reverse --no-merges "$1" --not --tags='v*-nightly.*')"
  fi
  [[ -n "$carries" ]] || return 0
  {
    for f in $(git rev-list --reverse --first-parent -n 200 "$1"); do
      if git rev-parse -q --verify "$f^2" >/dev/null; then
        git rev-list --reverse --topo-order --no-merges "$f^1..$f^2"
      else
        echo "$f"
      fi
    done | grep -Fxf <(echo "$carries") || true
    echo "$carries"
  } | awk '!seen[$0]++' | git log --no-walk=unsorted --stdin --format='%H %s'
}

base_tag() {
  local s
  s="$(synthetic_merge "$1")"
  [[ -n "$s" ]] || { git describe --tags --abbrev=0 --match 'v*-nightly.*' "$1"; return; }
  upstream_tag_of "$s^2"
}

# A carry whose change already exists in <head> was absorbed upstream; replay
# drops those automatically and that is fine.
absorbed() { git diff "$1^" "$1" | GIT_INDEX_FILE="$index" git apply --check -R --cached 2>/dev/null; }

# Upstream squash-merges a PR as "<title> (#N)". grep reads all of git log's
# output: -q would exit early and pipefail would report git's SIGPIPE.
pr_merged_in() {
  local sha="$1" n
  shift
  for n in $(git log -1 --format='%(trailers:key=Upstream-PR,valueonly)' "$sha" | tr -dc '0-9\n'); do
    git log --format=%s "$@" -- | grep -E "\(#$n\)\$" >/dev/null && return 0
  done
  return 1
}

check() {
  local base="$1" head="$2" missing=() sha subject
  local head_subjects
  head_subjects="$(list "$head" | cut -d' ' -f2-)"
  index="$(mktemp)"
  GIT_INDEX_FILE="$index" git read-tree "$head"
  while read -r sha subject; do
    [[ -n "$sha" ]] || continue
    grep -qxF -- "$subject" <<<"$head_subjects" && continue
    absorbed "$sha" && { echo "absorbed upstream: $subject"; continue; }
    pr_merged_in "$sha" "$head" && { echo "merged upstream: $subject"; continue; }
    missing+=("${sha:0:12} $subject")
  done < <(list "$base")
  rm -f "$index"
  if ((${#missing[@]})); then
    printf 'Carries missing from %s:\n' "$head" >&2
    printf '  %s\n' "${missing[@]}" >&2
    printf 'Retiring a carry needs explicit approval: add the fork/retire-carry-approved label.\n' >&2
    return 1
  fi
  echo "All $(list "$base" | wc -l) carries of $base are present in $head."
}

case "${1:-}" in
  list) list "$2" ;;
  base-tag) base_tag "$2" ;;
  check) check "$2" "$3" ;;
  *) echo "usage: carries.sh list|base-tag|check" >&2; exit 2 ;;
esac
