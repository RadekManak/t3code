#!/usr/bin/env bash
# Disables every workflow not listed in allowed-workflows.txt and cancels its
# unfinished runs. Upstream workflows request Blacksmith runners that a fork
# does not have, so a stray run would sit queued for a day.
#   GH_TOKEN=... GH_REPO=owner/repo workflow-hygiene.sh
set -euo pipefail

: "${GH_REPO:?}"
allowlist="$(dirname "$0")/allowed-workflows.txt"
allowed() { grep -qxF "$1" "$allowlist"; }

gh api --paginate "repos/$GH_REPO/actions/workflows" --jq '.workflows[] | select(.state == "active") | [.id, .path] | @tsv' |
  while IFS=$'\t' read -r id path; do
    allowed "$path" && continue
    echo "Disabling $path"
    gh api -X PUT "repos/$GH_REPO/actions/workflows/$id/disable" --silent ||
      echo "::warning::Could not disable $path"
  done

for status in queued in_progress waiting pending requested; do
  gh api "repos/$GH_REPO/actions/runs?status=$status&per_page=100" --jq '.workflow_runs[] | [.id, .path] | @tsv'
done | sort -u | while IFS=$'\t' read -r run path; do
  allowed "${path%@*}" && continue
  echo "Cancelling run $run of $path"
  gh api -X POST "repos/$GH_REPO/actions/runs/$run/force-cancel" --silent || true
done
