#!/usr/bin/env bash
# install-heartbeat-cron.sh -- install a 2-minute user cron job on the Jetson that pushes
# verified live_hardware heartbeats directly from localhost:3003 to Neon PostgreSQL.
#
#   deploy/jetson/install-heartbeat-cron.sh [--repo DIR] [--env-file FILE] [--dry-run]
#   deploy/jetson/install-heartbeat-cron.sh --uninstall
#
# Requires no root/sudo: uses `crontab` under the `zodiac` user (`cron.service` starts at boot)
# and reads DATABASE_URL from ~/.config/zodiac/heartbeat.env (mode 600).
set -euo pipefail

MARKER="# zodiac-neon-heartbeat"
REPO=""
ENV_FILE="${HOME}/.config/zodiac/heartbeat.env"
DRY=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:?--repo needs a directory}"; shift 2 ;;
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

EXISTING_CRON="$(crontab -l 2>/dev/null || true)"
FILTERED_CRON="$(printf '%s\n' "$EXISTING_CRON" | grep -vF "$MARKER" || true)"

if [ "$UNINSTALL" = 1 ]; then
  if [ "$DRY" = 1 ]; then
    printf '%s\n' "$FILTERED_CRON"
    exit 0
  fi
  printf '%s\n' "$FILTERED_CRON" | crontab -
  echo "removed ${MARKER} from crontab"
  exit 0
fi

if [ -z "$REPO" ]; then REPO="$(cd "$(dirname "$0")/../.." && pwd)"; fi
[ -f "${REPO}/scripts/jetson-heartbeat-push.ts" ] || { echo "missing ${REPO}/scripts/jetson-heartbeat-push.ts" >&2; exit 1; }
[ -f "${REPO}/dist/sdn/jetson-cloud-watchdog.js" ] || { echo "missing ${REPO}/dist/sdn/jetson-cloud-watchdog.js (run npx tsc first)" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "missing ${ENV_FILE} (create chmod 600 file with DATABASE_URL=... first)" >&2; exit 1; }

NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "node not found in PATH" >&2; exit 1; }

LOG_FILE="${HOME}/.cache/zodiac-heartbeat.log"
mkdir -p "$(dirname "$LOG_FILE")"

CRON_LINE="*/2 * * * * cd \"${REPO}\" && \"${NODE_BIN}\" --env-file=\"${ENV_FILE}\" --experimental-strip-types scripts/jetson-heartbeat-push.ts >> \"${LOG_FILE}\" 2>&1 ${MARKER}"

if [ -n "$FILTERED_CRON" ]; then
  NEW_CRON="$(printf '%s\n%s\n' "$FILTERED_CRON" "$CRON_LINE")"
else
  NEW_CRON="$(printf '%s\n' "$CRON_LINE")"
fi

if [ "$DRY" = 1 ]; then
  echo "would install crontab:"
  printf '%s\n' "$NEW_CRON"
  exit 0
fi

printf '%s\n' "$NEW_CRON" | crontab -
echo "installed 2-minute Neon heartbeat cron (${MARKER}) -> log ${LOG_FILE}"
