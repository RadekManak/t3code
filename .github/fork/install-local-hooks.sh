#!/usr/bin/env bash
# Installs the cross-reference guard as a config-based pre-push hook for this
# repository and all its worktrees. Config hooks run alongside core.hooksPath
# (.vite-hooks/_), so Vite+ hooks keep working. Needs Git 2.54 or newer.
set -euo pipefail

dest="${XDG_DATA_HOME:-$HOME/.local/share}/t3code-fork"
mkdir -p "$dest"
install -m 0755 "$(dirname "$0")/xref-guard.sh" "$dest/xref-guard.sh"

git config hook.t3code-fork-xref.event pre-push
git config hook.t3code-fork-xref.command "$dest/xref-guard.sh pre-push"
git hook list pre-push
