#!/bin/sh
# Installs (or removes) the launchd agent for quota-server.ts.
# Kept for compatibility; same as: scripts/install-agent.sh quota [options]
#
#   scripts/install-quota-agent.sh [--port 18318] [--instance pi-t3chat] [--agent-dir DIR] [--node PATH]
#   scripts/install-quota-agent.sh --uninstall
exec "$(dirname "$0")/install-agent.sh" quota "$@"
