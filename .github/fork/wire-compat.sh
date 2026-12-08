#!/usr/bin/env bash
# Compares the working tree's packages/contracts with the upstream nightly HEAD
# replays onto. Needs installed dependencies and local upstream tags.
#   wire-compat.sh
set -euo pipefail

here="$(dirname "$0")"
root="$(git rev-parse --show-toplevel)"
base="$("$here/carries.sh" base-tag HEAD)"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT

git archive "refs/tags/$base" packages/contracts | tar -x -C "$dir" --strip-components=2
# Both trees must load one `effect` install, or their schemas are not comparable.
ln -s "$root/packages/contracts/node_modules" "$dir/node_modules"
echo "Comparing wire contracts with $base"
node "$here/wire-compat.mjs" "$dir" "$root/packages/contracts"
