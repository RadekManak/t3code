#!/usr/bin/env bash
# Keeps the fork's change off paths upstream builds also own.
#
#   surface.sh check [<rev> [<base>]]   fail when <rev> touches a protected path,
#                            and count the upstream files it edits in place
#
# <base> is the upstream commit to compare against. Without it, the upstream
# nightly tag <rev> is built on, which must be local. A protected path passes
# only with ROLLBACK_BREAKING_APPROVED=1, which CI sets from the
# fork/rollback-breaking-approved PR label.
set -euo pipefail

here="$(dirname "$0")"

# The database upstream also opens. A fork write here survives rollback to an
# upstream build, which may refuse to start on it.
protected='apps/server/src/persistence/'

check() {
  local rev="$1" base="${2:-}" label status path changes failed=0 edited=0
  if [[ -n "$base" ]]; then
    label="${base:0:12}"
  else
    label="$("$here/carries.sh" base-tag "$rev")"
    base="refs/tags/$label"
  fi
  changes="$(git diff --no-renames --name-status "$base" "$rev")"

  while IFS=$'\t' read -r status path; do
    if [[ "$path" == "$protected"* ]]; then
      if [[ "${ROLLBACK_BREAKING_APPROVED:-}" == 1 ]]; then
        echo "protected, approved: $path"
      else
        echo "::error file=$path::Protected path changed. Rollback to upstream may lose data; see .agents/skills/fork-changes/SKILL.md. Approval: the fork/rollback-breaking-approved label."
        failed=1
      fi
    fi
    [[ -z "$status" || "$status" == A ]] || edited=$((edited + 1))
  done <<<"$changes"

  echo "The fork edits $edited upstream files in place against $label."
  return "$failed"
}

case "${1:-}" in
  check) check "${2:-HEAD}" "${3:-}" ;;
  *) echo "usage: surface.sh check [<rev> [<base>]]" >&2; exit 2 ;;
esac
