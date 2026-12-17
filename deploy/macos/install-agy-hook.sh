#!/usr/bin/env bash
# install-agy-hook.sh -- configure global repo-agnostic Antigravity lifecycle hook for Roboco OLED.
#
#   deploy/macos/install-agy-hook.sh [--repo DIR] [--config-dir DIR] [--dry-run]
#   deploy/macos/install-agy-hook.sh --uninstall [--config-dir DIR]
#
# Merges the "zodiac-roboco-oled" hook entry into ~/.gemini/config/hooks.json (preserving any other
# hooks already configured there) so local Antigravity sessions across ALL repositories (including
# encompass-platform, agentic-era-networking, CLI, App, and IDE) signal live operations to the
# workstation telemetry agent and the Jetson Roboco OLED display.
set -euo pipefail

HOOK_KEY="zodiac-roboco-oled"
CONFIG_DIR="${HOME}/.gemini/config"
REPO=""
DRY=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:?--repo needs a directory}"; shift 2 ;;
    --config-dir) CONFIG_DIR="${2:?--config-dir needs a directory}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

HOOKS_FILE="${CONFIG_DIR}/hooks.json"
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "node not found in PATH" >&2; exit 1; }

if [ "$UNINSTALL" = 1 ]; then
  if [ ! -f "$HOOKS_FILE" ]; then
    echo "nothing to uninstall (${HOOKS_FILE} does not exist)"
    exit 0
  fi
  "$NODE_BIN" - "$HOOKS_FILE" "$HOOK_KEY" "$DRY" <<'EOF'
const fs = require('node:fs');
const [file, key, dry] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
delete data[key];
const out = JSON.stringify(data, null, 2) + '\n';
if (dry === '1') {
  process.stdout.write(`would write ${file}:\n${out}`);
} else {
  fs.writeFileSync(file, out, 'utf8');
  process.stdout.write(`removed ${key} from ${file}\n`);
}
EOF
  rm -rf /tmp/zodiac-agy-activity 2>/dev/null || true
  exit 0
fi

if [ -z "$REPO" ]; then REPO="$(cd "$(dirname "$0")/../.." && pwd)"; fi
HOOK_SCRIPT="${REPO}/scripts/agy-activity-hook.mjs"
[ -f "$HOOK_SCRIPT" ] || { echo "missing ${HOOK_SCRIPT}" >&2; exit 1; }
chmod +x "$HOOK_SCRIPT"

"$NODE_BIN" - "$HOOKS_FILE" "$HOOK_KEY" "$NODE_BIN" "$HOOK_SCRIPT" "$DRY" <<'EOF'
const fs = require('node:fs');
const path = require('node:path');
const [file, key, nodeBin, hookScript, dry] = process.argv.slice(2);

let existing = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (raw.length > 0) {
    existing = JSON.parse(raw);
  }
}

const cmd = `"${nodeBin}" "${hookScript}"`;
existing[key] = {
  enabled: true,
  PreInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
  PostInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
  PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
  PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
  Stop: [{ type: 'command', command: cmd, timeout: 5 }],
};

const out = JSON.stringify(existing, null, 2) + '\n';
if (dry === '1') {
  process.stdout.write(`would write ${file}:\n${out}`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(file), { recursive: true });
const tmp = `${file}.${process.pid}.tmp`;
fs.writeFileSync(tmp, out, 'utf8');
fs.renameSync(tmp, file);
process.stdout.write(`installed ${key} in ${file} -> ${hookScript}\n`);
EOF
