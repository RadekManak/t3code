#!/usr/bin/env bash
# Rebasebot --source-ref-hook: prints the newest upstream nightly tag, or
# FORK_SYNC_TAG when set (replaying an exact tag).
set -euo pipefail

# Rebasebot passes the source as owner/repo.
repo="${REBASEBOT_SOURCE_REPO:-pingdotgg/t3code}"
[[ "$repo" == *://* ]] || repo="https://github.com/$repo"
if [[ -n "${FORK_SYNC_TAG:-}" ]]; then
  [[ "$FORK_SYNC_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]] || {
    echo "FORK_SYNC_TAG is not a nightly tag: $FORK_SYNC_TAG" >&2
    exit 1
  }
  echo "$FORK_SYNC_TAG"
  exit 0
fi

# Nightly tags carry the date and a monotonic run number; sort on the run.
git ls-remote --refs --tags "${repo%.git}.git" 'v*-nightly.*' |
  sed -nE 's|.*refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.([0-9]+))$|\2 \1|p' |
  sort -n | tail -n1 | cut -d' ' -f2 | grep . || {
  echo "No nightly tags found in $repo" >&2
  exit 1
}
