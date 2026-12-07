#!/bin/zsh
# Runs `npm run sync` from the scheduled job (see scripts/install-sync-schedule.sh) and logs the result.
# The dev server picks up the new film files on its own. If the site is served from a build instead,
# set WHISTLE_BUILD=1 in the job and this also runs `npm run build`.
#
# If AuraService is unreachable or the login fails, the sync stops before writing anything, so the site
# keeps the last good data.

set -u
cd "${0:A:h}/.." || exit 1

LOG="${WHISTLE_SYNC_LOG:-$HOME/Library/Logs/whistle-sync.log}"
mkdir -p "${LOG:h}"

{
  echo "=== $(date '+%Y-%m-%d %H:%M:%S') sync start"
  # is each newly collected YouTube video about its film? (aura-llm, once per video; read by the sync's
  # mention_signals). A failure only delays the check to the next run.
  node scripts/check-video-relevance.mjs || echo "video relevance check failed, will retry next run"
  if npm run --silent sync; then
    result=ok
    # what the crowd said, by aura-llm; only stale films are redone, and a failure keeps the old text
    node scripts/summarise-crowd.mjs || echo "crowd summaries failed, keeping the old ones"
    if [[ "${WHISTLE_BUILD:-0}" == 1 ]]; then
      if npm run --silent build; then
        # tell Bing/Yandex (IndexNow) which pages changed; never fails the run
        node --env-file-if-exists=.env scripts/indexnow.mjs || echo "indexnow failed"
      else
        result="build failed"
      fi
    fi
  else
    result="sync failed"
  fi
  echo "=== $(date '+%Y-%m-%d %H:%M:%S') $result"
} >>"$LOG" 2>&1

# Keep the log from growing forever: the last 5000 lines are plenty.
tail -n 5000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"

[[ "$result" == ok ]]
