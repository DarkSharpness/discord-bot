#!/usr/bin/env bash
# Run the relay in a detached tmux session that restarts it if it exits.
# One instance per data directory (flock). Stop: tmux kill-session -t agent-relay
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
data="${RELAY_HOME:-$HOME/.local/share/discord-agent-relay}"
mkdir -p "$data"
node="$(command -v node)"
if tmux has-session -t agent-relay 2>/dev/null; then
  echo "already running: tmux attach -t agent-relay"; exit 0
fi
tmux new-session -d -s agent-relay -c "$here" \
  "export PATH='$PATH' RELAY_HOME='$data'; while true; do flock -n '$data/relay.lock' '$node' src/main.ts; echo 'relay exited; restarting in 5s'; sleep 5; done"
echo "started: tmux attach -t agent-relay"
