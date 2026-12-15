#!/usr/bin/env bash
# Checks the fork's total change against its upstream nightly with surface.txt.
#
#   surface.sh check [<rev> [<base>]]   fail when <rev> edits an upstream file not
#                            listed under [hooks], or touches a [protected] path
#
# <base> is the upstream commit to compare against. Without it, the upstream
# nightly tag <rev> is built on, which must be local. A [protected] path passes
# only with ROLLBACK_BREAKING_APPROVED=1, which CI sets from the
# fork/rollback-breaking-approved PR label.
set -euo pipefail

here="$(dirname "$0")"
list="$here/surface.txt"

patterns() {
  awk -v want="[$1]" '
    /^\[/ { section = $1; next }
    section == want { sub(/#.*/, ""); if (NF) print $1 }
  ' "$list"
}

matches_any() {
  local path="$1" pattern
  shift
  for pattern in "$@"; do
    # shellcheck disable=SC2053 # the pattern is a glob on purpose
    [[ "$path" == $pattern ]] && return 0
  done
  return 1
}

check() {
  local rev="$1" base="${2:-}" label status path failed=0 used=()
  if [[ -n "$base" ]]; then
    label="${base:0:12}"
  else
    label="$("$here/carries.sh" base-tag "$rev")"
    base="refs/tags/$label"
  fi
  mapfile -t protected < <(patterns protected)
  mapfile -t hooks < <(patterns hooks)

  while IFS=$'\t' read -r status path; do
    if matches_any "$path" "${protected[@]}"; then
      if [[ "${ROLLBACK_BREAKING_APPROVED:-}" == 1 ]]; then
        echo "protected, approved: $path"
      else
        echo "::error file=$path::Protected path changed. Rollback to upstream may lose data; see .agents/skills/fork-changes/SKILL.md. Approval: the fork/rollback-breaking-approved label."
        failed=1
      fi
      continue
    fi
    [[ "$status" == A ]] && continue
    if matches_any "$path" "${hooks[@]}"; then
      used+=("$path")
      continue
    fi
    echo "::error file=$path::Upstream file edited but not listed under [hooks] in .github/fork/surface.txt. Move the change into a new file, or list it there."
    failed=1
  done < <(git diff --no-renames --name-status "$base" "$rev")

  for path in "${hooks[@]}"; do
    matches_any "$path" "${used[@]}" || echo "::warning::surface.txt lists $path, which no carry edits any more. Remove the line."
  done
  ((failed == 0)) && echo "Fork surface matches surface.txt against $label."
  return "$failed"
}

case "${1:-}" in
  check) check "${2:-HEAD}" "${3:-}" ;;
  *) echo "usage: surface.sh check [<rev> [<base>]]" >&2; exit 2 ;;
esac
