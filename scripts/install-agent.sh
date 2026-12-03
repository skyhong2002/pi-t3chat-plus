#!/bin/sh
# Installs (or removes) a macOS launchd agent that keeps one of this repo's
# loopback servers running.
#
#   scripts/install-agent.sh quota [--port 18318] [--instance pi-t3chat] [--agent-dir DIR] [--node PATH]
#   scripts/install-agent.sh proxy --key-file PATH [--port 18320] [--agent-dir DIR] [--node PATH]
#   scripts/install-agent.sh <quota|proxy> --uninstall
#   scripts/install-agent.sh <quota|proxy> ... --dry-run    validate and print the plist; touch nothing
#
# quota  quota-server.ts: t3.chat limits for T3 Code (127.0.0.1:18318/quota)
# proxy  proxy-server.ts: OpenAI-compatible t3.chat upstream for a gateway (127.0.0.1:18320/v1)
#
# --agent-dir is the Pi agent dir whose pi-t3chat-auth/credentials.json holds the
# login (PI_CODING_AGENT_DIR). Omit it to use ~/.config/pi-t3chat-auth.
# --key-file is the proxy's bearer key file (mode 600). Only its path goes into the plist.
set -eu

usage() { sed -n '2,17p' "$0"; }

kind="${1:-}"
case "$kind" in
  quota)
    LABEL="dev.pi-t3chat-plus.quota"
    LOG="$HOME/Library/Logs/pi-t3chat-quota.log"
    server_name="quota-server.ts"
    port=18318
    health_path="/healthz"
    ;;
  proxy)
    LABEL="dev.pi-t3chat-plus.proxy"
    LOG="$HOME/Library/Logs/pi-t3chat-proxy.log"
    server_name="proxy-server.ts"
    port=18320
    health_path="/health"
    ;;
  -h|--help) usage; exit 0 ;;
  *) echo "usage: $0 <quota|proxy> [options]  (--help for details)" >&2; exit 2 ;;
esac
shift

PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

instance=""
key_file=""
agent_dir="${PI_CODING_AGENT_DIR:-}"
node_bin="$(command -v node || true)"
uninstall=0
dry_run=0

need_value() {
  case "${2:-}" in ''|--*) echo "$1 needs a value" >&2; exit 2 ;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port) need_value "$@"; port="$2"; shift 2 ;;
    --agent-dir) need_value "$@"; agent_dir="$2"; shift 2 ;;
    --node) need_value "$@"; node_bin="$2"; shift 2 ;;
    --instance)
      [ "$kind" = quota ] || { echo "--instance applies to quota only" >&2; exit 2; }
      need_value "$@"; instance="$2"; shift 2 ;;
    --key-file)
      [ "$kind" = proxy ] || { echo "--key-file applies to proxy only" >&2; exit 2; }
      need_value "$@"; key_file="$2"; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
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
  if [ "$dry_run" = 1 ]; then echo "would remove $LABEL ($PLIST)"; exit 0; fi
  unload
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

# ---- validate everything before touching the running agent ----

[ "$(uname -s)" = Darwin ] || { echo "launchd agents are macOS only; run 'node $server_name' under your own supervisor" >&2; exit 1; }
[ -n "$node_bin" ] && [ -x "$node_bin" ] || { echo "node not found; pass --node /path/to/node" >&2; exit 1; }
"$node_bin" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
  || { echo "$server_name needs Node 22.18+ ($node_bin is $("$node_bin" --version)); pass --node" >&2; exit 1; }
case "$port" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 2 ;; esac
[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || { echo "--port must be 1-65535" >&2; exit 2; }
if [ -n "$instance" ] && ! printf '%s' "$instance" | grep -Eq '^[A-Za-z][A-Za-z0-9_-]{0,63}$'; then
  echo "--instance must be a T3 Code provider instance id (letters, digits, - and _)" >&2; exit 2
fi
if [ -n "$agent_dir" ]; then
  [ -d "$agent_dir" ] || { echo "--agent-dir $agent_dir does not exist" >&2; exit 1; }
  agent_dir="$(cd "$agent_dir" && pwd)"
fi
if [ "$kind" = proxy ]; then
  [ -n "$key_file" ] || { echo "proxy needs --key-file PATH (a mode 600 file holding the bearer key)" >&2; exit 2; }
  [ -f "$key_file" ] || { echo "--key-file $key_file does not exist" >&2; exit 1; }
  [ -s "$key_file" ] || { echo "--key-file $key_file is empty" >&2; exit 1; }
  key_file="$(cd "$(dirname "$key_file")" && pwd)/$(basename "$key_file")"
  # Only the permission bits are inspected; the key itself is never read here.
  mode="$(stat -f '%Lp' "$key_file")"
  if [ $((0$mode & 077)) -ne 0 ]; then
    echo "--key-file $key_file has mode $mode; it must not be readable by group or others (chmod 600)" >&2; exit 1
  fi
  # The proxy is useless without a t3.chat login; only the file's presence is checked.
  creds="${agent_dir:-$HOME/.config}/pi-t3chat-auth/credentials.json"
  [ -f "$creds" ] || { echo "no t3.chat login at $creds; pass --agent-dir (the Pi agent dir holding pi-t3chat-auth/)" >&2; exit 1; }
fi

repo="$(cd "$(dirname "$0")/.." && pwd)"
server="$repo/$server_name"
[ -f "$server" ] || { echo "missing $server" >&2; exit 1; }
case "$repo" in
  */node_modules/*)
    echo "$server_name cannot run from inside node_modules (Node does not strip TypeScript types there)." >&2
    echo "Clone https://github.com/skyhong2002/pi-t3chat-plus and run this script from that checkout." >&2
    exit 1 ;;
esac
[ -d "$repo/node_modules/wreq-js" ] || { echo "wreq-js is missing; run 'npm install' in $repo first" >&2; exit 1; }

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

if [ "$kind" = quota ]; then
  env_entries="    <key>PI_T3CHAT_QUOTA_PORT</key><string>$port</string>"
  [ -n "$instance" ] && env_entries="$env_entries
    <key>PI_T3CHAT_QUOTA_INSTANCE</key><string>$(xml "$instance")</string>"
else
  env_entries="    <key>PI_T3CHAT_PROXY_PORT</key><string>$port</string>
    <key>PI_T3CHAT_PROXY_KEY_FILE</key><string>$(xml "$key_file")</string>"
fi
[ -n "$agent_dir" ] && env_entries="$env_entries
    <key>PI_CODING_AGENT_DIR</key><string>$(xml "$agent_dir")</string>"

plist_body() {
  cat <<EOF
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
}

if [ "$dry_run" = 1 ]; then
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  plist_body > "$tmp"
  plutil -lint "$tmp" >/dev/null
  cat "$tmp"
  echo "(dry run: $LABEL not installed; would check http://127.0.0.1:$port$health_path)" >&2
  exit 0
fi

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
tmp="$(mktemp "$PLIST.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
plist_body > "$tmp"
plutil -lint "$tmp" >/dev/null

# ---- swap the agent ----

unload
mv "$tmp" "$PLIST"
launchctl bootstrap "$DOMAIN" "$PLIST"

# Healthy means our agent's own process holds the listening socket and the port
# answers, so another process that happens to answer on the port does not count.
agent_owns_port() {
  pid="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }')"
  [ -n "$pid" ] && lsof -nP -a -p "$pid" -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
}
i=0
until agent_owns_port && curl -sf "http://127.0.0.1:$port$health_path" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 20 ]; then
    unload
    rm -f "$PLIST"
    echo "agent did not come up, so it was removed; see $LOG" >&2
    exit 1
  fi
  sleep 0.5
done
if [ "$kind" = quota ]; then
  echo "Installed $LABEL → http://127.0.0.1:$port/quota (log: $LOG)"
else
  echo "Installed $LABEL → http://127.0.0.1:$port/v1 (log: $LOG)"
fi
