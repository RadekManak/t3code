#!/usr/bin/env bash
# Holds the sync PR for repair after a replay conflict. The sync branch becomes
# the bare synthetic merge (fork main plus the upstream tag's tree, no carries),
# the same commit rebasebot builds, so a repair agent replays the carries on top
# of it. Until then Fork CI stays red and the last good release stays live.
#   hold.sh <tag> <open-pr-number or ""> <rebasebot-log>
# Env: GH_TOKEN, GH_REPO, SYNC_BRANCH, GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL
set -euo pipefail

tag="$1" number="$2" log="$3"
: "${GH_TOKEN:?}" "${GH_REPO:?}" "${SYNC_BRANCH:?}" "${GIT_AUTHOR_NAME:?}" "${GIT_AUTHOR_EMAIL:?}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
here="$(cd "$(dirname "$0")" && pwd)"
upstream="https://github.com/pingdotgg/t3code"
fork="https://x-access-token:${GH_TOKEN}@github.com/${GH_REPO}.git"

git fetch -q --filter=blob:none "$fork" "+refs/heads/main:refs/fork-hold/main"
git fetch -q --filter=blob:none --no-tags "$upstream.git" '+refs/tags/v*:refs/tags/v*'

held="$(git commit-tree "$tag^{tree}" -p refs/fork-hold/main -p "$tag^{commit}" -m "merge upstream/$tag into main")"
git push -q --force "$fork" "$held:refs/heads/$SYNC_BRANCH"

base="$("$here/carries.sh" base-tag refs/fork-hold/main)"
run_of() { sed -E 's/.*\.([0-9]+)$/\1/' <<<"$1"; }
behind="$(git tag -l 'v*-nightly.*' | awk -F. -v b="$(run_of "$base")" -v t="$(run_of "$tag")" '$NF > b && $NF <= t' | wc -l)"
first="$(git tag -l 'v*-nightly.*' | awk -F. -v b="$(run_of "$base")" '$NF > b { print $NF, $0 }' | sort -n | head -n1 | cut -d' ' -f2)"
lag_hours=$(( ($(date +%s) - $(git log -1 --format=%ct "${first:-$tag}")) / 3600 ))

# Replays every carry onto the held merge without stopping, so the comment and the repair
# agent see each carry that conflicts, not only the first one rebasebot stopped at.
conflicting_carries() {
  local head="$held" sha subject out status files
  while read -r sha subject; do
    status=0
    out="$("$here/git-merge.sh" merge-tree --write-tree --name-only --merge-base="$sha^" "$head" "$sha")" || status=$?
    ((status <= 1)) || return 1
    if ((status == 1)); then
      files="$(sed -n '2,/^$/p' <<<"$out" | sed '/^$/d; s/.*/`&`/' | paste -sd, - | sed 's/,/, /g')"
      printf -- '- %s: %s\n' "$subject" "$files"
      out="$("$here/git-merge.sh" merge-tree --write-tree -X theirs --merge-base="$sha^" "$head" "$sha")" || true
    fi
    head="$(git commit-tree "$(sed -n 1p <<<"$out")" -p "$head" -m "$subject")"
  done < <("$here/carries.sh" list refs/fork-hold/main)
}

conflicts="$(conflicting_carries || true)"
if [[ -n "$conflicts" ]]; then
  reason="Carries git cannot merge on its own, each replayed onto the ones before it:"$'\n\n'"$conflicts"
else
  reason="$(grep -E 'RepoException|Upstream content was lost|conflict|xref-guard' "$log" | tail -n 3 | cut -c1-300 || true)"
  reason="Rebasebot stopped with:"$'\n\n```\n'"${reason:-(no error line; see the workflow log)}"$'\n```'
fi
if ! printf '%s\n' "$reason" | "$here/xref-guard.sh" text 2>/dev/null; then
  reason="The failure text mentions an issue or PR reference; see the workflow log."
fi

title="Merge $upstream/tree/$tag ($(git rev-parse --short=7 "$tag^{commit}")) into main"
body="Rolling sync of the fork's carries onto upstream nightly \`$tag\`."
comment="$(cat <<EOF
Sync held at \`$tag\`: the carries did not replay cleanly.

$reason

Fork main is on \`$base\`, $behind upstream nightlies and about ${lag_hours}h behind. The last good release stays live.
A repair agent starts in T3 Code: it adds \`rebase/agent\`, replays the carries onto this branch, then removes \`rebase/manual\`. When it resolves a carry by hand, the PR merges only after that resolution is approved. Run: $GITHUB_SERVER_URL/$GH_REPO/actions/runs/$GITHUB_RUN_ID
EOF
)"
printf '%s\n%s\n%s\n' "$title" "$body" "$comment" | "$here/xref-guard.sh" text

if [[ -z "$number" ]]; then
  url="$(gh pr create --repo "$GH_REPO" --base main --head "$SYNC_BRANCH" --title "$title" --body "$body")"
  number="${url##*/}"
else
  gh pr edit "$number" --repo "$GH_REPO" --title "$title" --body "$body"
fi
gh pr edit "$number" --repo "$GH_REPO" --add-label rebase/manual
gh pr comment "$number" --repo "$GH_REPO" --body "$comment"
# A held PR merges only after its repair is reviewed, so drop auto-merge left from a clean sync.
gh pr merge "$number" --repo "$GH_REPO" --disable-auto 2>/dev/null || true
echo "Held PR #$number at $tag ($behind nightlies, ${lag_hours}h behind)."
