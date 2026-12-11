#!/usr/bin/env bash
# Shows how a replay resolved each carry. For every carry of <old> it rebuilds git's own merge
# onto the replayed predecessor, conflict markers included, and diffs that against the replayed
# carry. An empty diff means the replay kept git's merge; anything else was resolved by hand.
#   resolution-review.sh [--push <remote> <ref-prefix> <web-url>] <old-rev> <new-rev>
# Prints JSON: {"resolved": <carries resolved by hand>, "missing": <count>, "comment": <markdown>}.
# With --push, each hand-resolved carry's two commits go to <ref-prefix>/<n>-<slug>.
set -euo pipefail

remote="" prefix="" web=""
if [[ ${1:-} == --push ]]; then remote=$2 prefix=$3 web=$4; shift 4; fi
old_rev=$1 new_rev=$2
here="$(cd "$(dirname "$0")" && pwd)"
# GitHub rejects comments over 65536 characters.
max_comment=60000

legend='The left side is the carry replayed onto upstream by git, with its conflict markers left in. The right side is the carry as merged.

- `-` line: gone from the result.
- Unprefixed line: kept unchanged.
- `+` line: new in the result. Neither upstream nor the carry had it, so review these closest. A conflict with no `+` lines only chose between existing lines.

Inside a conflict, compare each side with the common base to see who changed what:

- `<<<<<<< upstream` to `||||||| common base`: upstream now, with the earlier carries applied.
- `||||||| common base` to `=======`: what both sides started from.
- `=======` to `>>>>>>> carry`: the carry.

A file without markers was changed outside any conflict, usually to keep the carry compiling. Translation catalogs merge by key, so they only appear when the replay differs from that merge.'

# merge-tree labels markers with the revisions it was given; name the sides instead.
relabel() {
  local tree=$1 ours=$2 base=$3 theirs=$4 index file mode blob
  index="$(mktemp)"
  GIT_INDEX_FILE="$index" git read-tree "$tree"
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    mode="$(git ls-tree "$tree" -- "$file" | cut -d' ' -f1)"
    [[ -n "$mode" ]] || continue
    blob="$(git cat-file blob "$tree:$file" | awk -v o="<<<<<<< $ours" -v b="||||||| $base" -v t=">>>>>>> $theirs" '
      $0 == o { print "<<<<<<< upstream"; next }
      $0 == b { print "||||||| common base"; next }
      $0 == t { print ">>>>>>> carry"; next }
      { print }' | git hash-object -w --stdin)"
    GIT_INDEX_FILE="$index" git update-index --cacheinfo "$mode,$blob,$file"
  done
  GIT_INDEX_FILE="$index" git write-tree
  rm -f "$index"
}

mapfile -t catalogs < <(awk '$2 == "merge=gtcatalog" { print ":(glob)" $1 }' "$here/merge-attributes")

# A catalog holding the same keys and values in another order is not a resolution; take the
# replayed copy so it drops out of the diff.
adopt_reordered_catalogs() {
  local tree=$1 new=$2 index file
  index="$(mktemp)"
  GIT_INDEX_FILE="$index" git read-tree "$tree"
  while IFS= read -r file; do
    git show "$new:$file" | jq -e . >/dev/null 2>&1 || continue
    cmp -s <(git show "$tree:$file" | jq -S . 2>/dev/null) <(git show "$new:$file" | jq -S .) || continue
    GIT_INDEX_FILE="$index" git update-index --cacheinfo "100644,$(git rev-parse "$new:$file"),$file"
  done < <(git diff --name-only "$tree" "$new" -- "${catalogs[@]}")
  GIT_INDEX_FILE="$index" git write-tree
  rm -f "$index"
}

declare -A old_by_subject=()
while read -r sha subject; do old_by_subject["$subject"]=$sha; done < <("$here/carries.sh" list "$old_rev")

rows="" sections="" resolved=0 n=0
declare -A replayed=()
while read -r new subject; do
  n=$((n + 1))
  replayed["$subject"]=1
  old="${old_by_subject[$subject]:-}"
  if [[ -z "$old" ]]; then
    rows+="| $subject | new in this replay |"$'\n'
    continue
  fi
  status=0
  out="$("$here/git-merge.sh" merge-tree --write-tree --name-only --merge-base="$old^" "$new^" "$old")" || status=$?
  ((status <= 1)) || { echo "merge-tree failed for $subject" >&2; exit 1; }
  tree="$(sed -n 1p <<<"$out")"
  if ((status == 1)); then
    tree="$(sed -n '2,/^$/p' <<<"$out" | relabel "$tree" "$new^" "$old^" "$old")"
  fi
  tree="$(adopt_reordered_catalogs "$tree" "$new")"
  if [[ "$tree" == "$(git rev-parse "$new^{tree}")" ]]; then
    rows+="| $subject | as git merged it |"$'\n'
    continue
  fi
  resolved=$((resolved + 1))
  markers="$(git commit-tree "$tree" -p "$new^" -m "conflicts: $subject" \
    -m "The carry replayed onto upstream by git, with its conflict markers left in.")"
  result="$(git commit-tree "$new^{tree}" -p "$markers" -m "resolution: $subject" -m "$legend")"
  stat="$(git diff --shortstat "$markers" "$result" | sed 's/^ //')"
  link=""
  if [[ -n "$remote" ]]; then
    slug="$(sed -E 's/^fork: //; s/[^A-Za-z0-9]+/-/g; s/^-|-$//g' <<<"$subject" | tr '[:upper:]' '[:lower:]' | cut -c1-50)"
    git push -q --no-verify "$remote" "+$result:$prefix/$n-${slug%-}"
    link=" ([split view]($web/commit/$result))"
  fi
  rows+="| $subject | **resolved by hand**: $stat$link |"$'\n'
  sections+=$'\n'"#### $subject"$'\n\n'"$stat$link"$'\n\n<details><summary>Diff</summary>\n\n```diff\n'"$(git diff "$markers" "$result")"$'\n```\n\n</details>\n'
done < <("$here/carries.sh" list "$new_rev")

missing=0
for subject in "${!old_by_subject[@]}"; do
  [[ -n "${replayed[$subject]:-}" ]] && continue
  missing=$((missing + 1))
  rows+="| $subject | **not replayed** |"$'\n'
done

comment="### Carry review"$'\n\n'"| Carry | Replay |"$'\n'"| --- | --- |"$'\n'"$rows"
if ((resolved > 0)); then
  comment+=$'\n<details><summary>How to read these diffs</summary>\n\n'"$legend"$'\n\n</details>\n'
  if ((${#comment} + ${#sections} <= max_comment)); then
    comment+="$sections"
  else
    comment+=$'\nThe diffs are too long for one comment; follow the split view links.\n'
  fi
fi
jq -n --argjson resolved "$resolved" --argjson missing "$missing" --arg comment "$comment" \
  '{resolved: $resolved, missing: $missing, comment: $comment}'
