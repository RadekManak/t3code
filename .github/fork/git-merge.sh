#!/usr/bin/env bash
# Runs git with the fork's merge drivers, for one command: git-merge.sh cherry-pick <sha>.
# Fork sync sets the same config globally for rebasebot. It is not installed into a
# checkout's config because a branch without these scripts would then fail every catalog merge.
here="$(cd "$(dirname "$0")" && pwd)"
exec git \
  -c merge.gtcatalog.name="translation catalogs" \
  -c merge.gtcatalog.driver="node $here/catalog-merge.mjs %O %A %B %P" \
  -c core.attributesFile="$here/merge-attributes" \
  -c merge.conflictStyle=zdiff3 \
  "$@"
