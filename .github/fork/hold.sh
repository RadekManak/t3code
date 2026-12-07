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

reason="$(grep -E 'RepoException|Upstream content was lost|conflict|xref-guard' "$log" | tail -n 3 | cut -c1-300 || true)"
if [[ -n "$reason" ]] && ! printf '%s\n' "$reason" | "$here/xref-guard.sh" text 2>/dev/null; then
  reason="(rebasebot's error mentions an issue or PR reference; see the workflow log)"
fi

title="Merge $upstream/tree/$tag ($(git rev-parse --short=7 "$tag^{commit}")) into main"
body="Rolling sync of the fork's carries onto upstream nightly \`$tag\`."
comment="$(cat <<EOF
Sync held at \`$tag\`: the carries did not replay cleanly.

\`\`\`
${reason:-See the workflow log.}
\`\`\`

Fork main is on \`$base\`, $behind upstream nightlies and about ${lag_hours}h behind. The last good release stays live.
A repair agent runs once the repair is approved in T3 Code: it adds \`rebase/agent\`, replays the carries onto this branch, then removes \`rebase/manual\`. Run: $GITHUB_SERVER_URL/$GH_REPO/actions/runs/$GITHUB_RUN_ID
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
gh pr merge "$number" --repo "$GH_REPO" --auto --merge
echo "Held PR #$number at $tag ($behind nightlies, ${lag_hours}h behind)."
