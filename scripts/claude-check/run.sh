#!/bin/zsh
# Runs the leaderboard check as a fresh, headless Claude Code session (no --resume/--continue: every run
# starts with no conversation history; it gets only prompt.md, CLAUDE.md files and the memory notes).
set -u
HERE="${0:A:h}"
LOG="$HOME/Library/Logs/whistle-claude-check.log"
LOCK="/tmp/whistle-claude-check.lock"
mkdir "$LOCK" 2>/dev/null || { echo "$(date '+%F %T') previous check still running, skipped" >>"$LOG"; exit 0; }
trap 'rmdir "$LOCK"' EXIT
# run from the folder this project's memory belongs to
cd "$HOME/Documents/work/space/whistle-site" || exit 1
{
  echo "=== $(date '+%F %T') check start"
  "$HOME/.local/bin/claude" -p "$(cat "$HERE/prompt.md")" \
    --permission-mode acceptEdits \
    --allowedTools "Bash" "Read" "Edit" "Write" "Glob" "Grep" \
    --add-dir "$HOME/work/whistle-site" --add-dir "$HOME/Documents/work/space"
  echo "=== $(date '+%F %T') check end (exit $?)"
} >>"$LOG" 2>&1
