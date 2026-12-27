#!/usr/bin/env bash
# ghazal-pre-tool-guard.sh — POSIX wrapper around ghazal-pre-tool-guard.mjs.
#
# All logic lives in the Node script (zero dependencies, cross-platform).
# Register this in Claude Code as a PreToolUse hook:
#   "PreToolUse": [{ "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit",
#     "hooks": [{ "type": "command",
#       "command": "bash \"$CLAUDE_PROJECT_DIR/hooks/ghazal-pre-tool-guard.sh\"" }] }]
set -euo pipefail
# Normalize Windows backslashes so this wrapper also works when Git Bash is
# invoked with a Windows-style script path.
SOURCE="${BASH_SOURCE[0]//\\//}"
SCRIPT_DIR="${SOURCE%/*}"
if [ "$SCRIPT_DIR" = "$SOURCE" ]; then SCRIPT_DIR="."; fi
SCRIPT_DIR="$(cd "$SCRIPT_DIR" && pwd)"
# GZAL_NODE lets callers point at a specific node binary (e.g. Git Bash on
# Windows where the Node install directory is not on bash's PATH).
NODE_BIN="${GZAL_NODE:-node}"
exec "$NODE_BIN" "$SCRIPT_DIR/ghazal-pre-tool-guard.mjs" "$@"
