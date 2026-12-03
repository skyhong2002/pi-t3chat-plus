#!/bin/sh
# Installs (or removes) a macOS launchd agent that keeps quota-server.ts running
# on 127.0.0.1, so T3 Code can poll t3.chat limits as an HTTP quota source.
#
#   scripts/install-quota-agent.sh [--port 18318] [--instance pi-t3chat] [--agent-dir DIR] [--node PATH]
#   scripts/install-quota-agent.sh --uninstall
#
# --agent-dir is the Pi agent dir whose pi-t3chat-auth/credentials.json holds the
# login (PI_CODING_AGENT_DIR). Omit it to use ~/.config/pi-t3chat-auth.
set -eu

LABEL="dev.pi-t3chat-plus.quota"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/pi-t3chat-quota.log"
DOMAIN="gui/$(id -u)"

port=18318
instance=""
agent_dir="${PI_CODING_AGENT_DIR:-}"
node_bin="$(command -v node || true)"
uninstall=0

while [ $# -gt 0 ]; do
  case "$1" in
    --port) port="$2"; shift 2 ;;
    --instance) instance="$2"; shift 2 ;;
    --agent-dir) agent_dir="$2"; shift 2 ;;
    --node) node_bin="$2"; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

unload() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  # bootout returns before launchd finishes; bootstrapping too early fails with EIO.
  n=0
  while launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; do
    n=$((n + 1))
    [ "$n" -ge 20 ] && { echo "could not unload $LABEL" >&2; exit 1; }
    sleep 0.5
  done
}

if [ "$uninstall" = 1 ]; then
  unload
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

[ "$(uname -s)" = Darwin ] || { echo "launchd agents are macOS only; run 'node quota-server.ts' under your own supervisor" >&2; exit 1; }
[ -n "$node_bin" ] && [ -x "$node_bin" ] || { echo "node not found; pass --node /path/to/node" >&2; exit 1; }
"$node_bin" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
  || { echo "quota-server.ts needs Node 22.18+ ($node_bin is $("$node_bin" --version)); pass --node" >&2; exit 1; }
case "$port" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 2 ;; esac
[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || { echo "--port must be 1-65535" >&2; exit 2; }
if [ -n "$instance" ] && ! printf '%s' "$instance" | grep -Eq '^[A-Za-z][A-Za-z0-9_-]{0,63}$'; then
  echo "--instance must be a T3 Code provider instance id (letters, digits, - and _)" >&2; exit 2
fi
if [ -n "$agent_dir" ]; then
  [ -d "$agent_dir" ] || { echo "--agent-dir $agent_dir does not exist" >&2; exit 1; }
  agent_dir="$(cd "$agent_dir" && pwd)"
fi

repo="$(cd "$(dirname "$0")/.." && pwd)"
server="$repo/quota-server.ts"
[ -f "$server" ] || { echo "missing $server" >&2; exit 1; }
case "$repo" in
  */node_modules/*)
    echo "quota-server.ts cannot run from inside node_modules (Node does not strip TypeScript types there)." >&2
    echo "Clone https://github.com/skyhong2002/pi-t3chat-plus and run this script from that checkout." >&2
    exit 1 ;;
esac
[ -d "$repo/node_modules/wreq-js" ] || { echo "wreq-js is missing; run 'npm install' in $repo first" >&2; exit 1; }

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

env_entries="    <key>PI_T3CHAT_QUOTA_PORT</key><string>$port</string>"
[ -n "$instance" ] && env_entries="$env_entries
    <key>PI_T3CHAT_QUOTA_INSTANCE</key><string>$(xml "$instance")</string>"
[ -n "$agent_dir" ] && env_entries="$env_entries
    <key>PI_CODING_AGENT_DIR</key><string>$(xml "$agent_dir")</string>"

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
tmp="$(mktemp "$PLIST.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$node_bin")</string>
    <string>$(xml "$server")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$repo")</string>
  <key>EnvironmentVariables</key>
  <dict>
$env_entries
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
EOF
plutil -lint "$tmp" >/dev/null
unload
mv "$tmp" "$PLIST"
launchctl bootstrap "$DOMAIN" "$PLIST"

i=0
until curl -sf "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 20 ]; then
    unload
    rm -f "$PLIST"
    echo "agent did not come up, so it was removed; see $LOG" >&2
    exit 1
  fi
  sleep 0.5
done
echo "Installed $LABEL → http://127.0.0.1:$port/quota (log: $LOG)"
