#!/bin/zsh
# Puts the analytics proxy in front of the live site, as two launchd jobs that restart on crash and at login:
#
#   ing.whistle.analytics : scripts/analytics/server.mjs on :4322 (where the Cloudflare Tunnel points)
#   ing.whistle.preview   : `astro preview` of dist/ on 127.0.0.1:4323 (was :4322 before analytics)
#
# The tunnel config (~/.cloudflared/config.yml -> localhost:4322) doesn't change. Run once; safe to re-run.
# Undo: scripts/install-analytics.sh --uninstall  (removes both jobs and starts plain `astro preview` on :4322)

set -eu
cd "$(dirname "$0")/.."
SITE=$PWD
AGENTS=~/Library/LaunchAgents
LOGS=~/Library/Logs
NODE=$(command -v node)
PATH_ENV=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin

unload() { launchctl bootout "gui/$(id -u)/$1" 2>/dev/null || true; rm -f "$AGENTS/$1.plist"; }

# Stop whatever is serving the site now: a background `astro preview` (Astro allows only one) or our jobs.
unload ing.whistle.analytics
unload ing.whistle.preview
npx astro preview stop >/dev/null 2>&1 || true

if [[ "${1:-}" == --uninstall ]]; then
  npx astro preview --port 4322 --background
  echo "Analytics removed; astro preview is back on :4322."
  exit 0
fi

plist() { # label, log name, args...
  local label=$1 log=$2; shift 2
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "  <key>Label</key><string>$label</string>"
    echo '  <key>ProgramArguments</key><array>'
    for a in "$@"; do echo "    <string>$a</string>"; done
    echo '  </array>'
    echo "  <key>WorkingDirectory</key><string>$SITE</string>"
    echo "  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH_ENV</string></dict>"
    echo '  <key>RunAtLoad</key><true/>'
    echo '  <key>KeepAlive</key><true/>'
    echo '  <key>ThrottleInterval</key><integer>5</integer>'
    echo "  <key>StandardOutPath</key><string>$LOGS/$log</string>"
    echo "  <key>StandardErrorPath</key><string>$LOGS/$log</string>"
    echo '</dict></plist>'
  } >"$AGENTS/$label.plist"
  launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist"
}

plist ing.whistle.preview whistle-preview.log "$NODE" "$SITE/node_modules/astro/bin/astro.mjs" preview --port 4323 --host 127.0.0.1
plist ing.whistle.analytics whistle-analytics.log "$NODE" --env-file-if-exists=.env scripts/analytics/server.mjs

for i in {1..30}; do
  curl -fs -o /dev/null http://127.0.0.1:4322/ && { echo "Site is up through the analytics proxy on :4322."; exit 0; }
  sleep 1
done
echo "The site didn't come up on :4322; see $LOGS/whistle-analytics.log and $LOGS/whistle-preview.log" >&2
exit 1
