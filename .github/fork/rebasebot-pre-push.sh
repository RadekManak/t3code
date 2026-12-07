#!/usr/bin/env bash
# Rebasebot --pre-push-rebase-branch-hook (hooks take no arguments).
exec "$(dirname "$0")/xref-guard.sh" rebasebot
