#!/usr/bin/env bash
# Keeps the fork's change off paths upstream builds also own.
#
<<<<<<< upstream v0.1.18-nightly.20261225.6774 (b601fc057878) with the carries before ade610bd6d78
#   surface.sh check [<rev> [<base>]]   fail when <rev> touches a protected path,
#                            and count the upstream files it edits in place
||||||| parent of ade610bd6d78
#   surface.sh check <rev>   fail when <rev> edits an upstream file not listed under
#                            [hooks], or touches a [protected] path
=======
#   surface.sh check [<rev> [<base>]]   fail when <rev> edits an upstream file not
#                            listed under [hooks], or touches a [protected] path
>>>>>>> ade610bd6d78 fork: sync nightlies with rebasebot's Go rewrite
#
<<<<<<< upstream v0.1.18-nightly.20261225.6774 (b601fc057878) with the carries before ade610bd6d78
# <base> is the upstream commit to compare against. Without it, the upstream
# nightly tag <rev> is built on, which must be local. A protected path passes
# only with ROLLBACK_BREAKING_APPROVED=1, which CI sets from the
# fork/rollback-breaking-approved PR label.
||||||| parent of ade610bd6d78
# A [protected] path passes only with ROLLBACK_BREAKING_APPROVED=1, which CI sets
# from the fork/rollback-breaking-approved PR label. Upstream tags must be local.
=======
# <base> is the upstream commit to compare against. Without it, the upstream
# nightly tag <rev> is built on, which must be local. A [protected] path passes
# only with ROLLBACK_BREAKING_APPROVED=1, which CI sets from the
# fork/rollback-breaking-approved PR label.
>>>>>>> ade610bd6d78 fork: sync nightlies with rebasebot's Go rewrite
set -euo pipefail

here="$(dirname "$0")"

# The database upstream also opens. A fork write here survives rollback to an
# upstream build, which may refuse to start on it.
protected='apps/server/src/persistence/'

check() {
<<<<<<< upstream v0.1.18-nightly.20261225.6774 (b601fc057878) with the carries before ade610bd6d78
  local rev="$1" base="${2:-}" label status path changes failed=0 edited=0
  if [[ -n "$base" ]]; then
    label="${base:0:12}"
  else
    label="$("$here/carries.sh" base-tag "$rev")"
    base="refs/tags/$label"
  fi
  changes="$(git diff --no-renames --name-status "$base" "$rev")"
||||||| parent of ade610bd6d78
  local base status path failed=0 used=()
  base="$("$here/carries.sh" base-tag "$1")"
  mapfile -t protected < <(patterns protected)
  mapfile -t hooks < <(patterns hooks)
=======
  local rev="$1" base="${2:-}" label status path failed=0 used=()
  if [[ -n "$base" ]]; then
    label="${base:0:12}"
  else
    label="$("$here/carries.sh" base-tag "$rev")"
    base="refs/tags/$label"
  fi
  mapfile -t protected < <(patterns protected)
  mapfile -t hooks < <(patterns hooks)
>>>>>>> ade610bd6d78 fork: sync nightlies with rebasebot's Go rewrite

  while IFS=$'\t' read -r status path; do
    if [[ "$path" == "$protected"* ]]; then
      if [[ "${ROLLBACK_BREAKING_APPROVED:-}" == 1 ]]; then
        echo "protected, approved: $path"
      else
        echo "::error file=$path::Protected path changed. Rollback to upstream may lose data; see .agents/skills/fork-changes/SKILL.md. Approval: the fork/rollback-breaking-approved label."
        failed=1
      fi
    fi
<<<<<<< upstream v0.1.18-nightly.20261225.6774 (b601fc057878) with the carries before ade610bd6d78
    [[ -z "$status" || "$status" == A ]] || edited=$((edited + 1))
  done <<<"$changes"
||||||| parent of ade610bd6d78
    [[ "$status" == A ]] && continue
    if matches_any "$path" "${hooks[@]}"; then
      used+=("$path")
      continue
    fi
    echo "::error file=$path::Upstream file edited but not listed under [hooks] in .github/fork/surface.txt. Move the change into a new file, or list it there."
    failed=1
  done < <(git diff --no-renames --name-status "refs/tags/$base" "$1")
=======
    [[ "$status" == A ]] && continue
    if matches_any "$path" "${hooks[@]}"; then
      used+=("$path")
      continue
    fi
    echo "::error file=$path::Upstream file edited but not listed under [hooks] in .github/fork/surface.txt. Move the change into a new file, or list it there."
    failed=1
  done < <(git diff --no-renames --name-status "$base" "$rev")
>>>>>>> ade610bd6d78 fork: sync nightlies with rebasebot's Go rewrite

<<<<<<< upstream v0.1.18-nightly.20261225.6774 (b601fc057878) with the carries before ade610bd6d78
  echo "The fork edits $edited upstream files in place against $label."
||||||| parent of ade610bd6d78
  for path in "${hooks[@]}"; do
    matches_any "$path" "${used[@]}" || echo "::warning::surface.txt lists $path, which no carry edits any more. Remove the line."
  done
  ((failed == 0)) && echo "Fork surface matches surface.txt against $base."
=======
  for path in "${hooks[@]}"; do
    matches_any "$path" "${used[@]}" || echo "::warning::surface.txt lists $path, which no carry edits any more. Remove the line."
  done
  ((failed == 0)) && echo "Fork surface matches surface.txt against $label."
>>>>>>> ade610bd6d78 fork: sync nightlies with rebasebot's Go rewrite
  return "$failed"
}

case "${1:-}" in
  check) check "${2:-HEAD}" "${3:-}" ;;
  *) echo "usage: surface.sh check [<rev> [<base>]]" >&2; exit 2 ;;
esac
