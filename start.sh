
#!/usr/bin/env bash

set -Eeuo pipefail

mkdir -p "${AUTH_DIR:-/data/auth_info}"

mkdir -p "$(dirname "${SENT_LOG_FILE:-/data/sent_log.json}")"

node bot.js &
NODE_PID=$!

python birthday_notifier.py &
NOTIFIER_PID=$!

shutdown() {
  echo "Stopping Birthday Bot processes..."

  kill "$NODE_PID" "$NOTIFIER_PID" 2>/dev/null || true
}

trap shutdown SIGINT SIGTERM

set +e

wait -n "$NODE_PID" "$NOTIFIER_PID"

STATUS=$?

set -e

shutdown

wait "$NODE_PID" "$NOTIFIER_PID" 2>/dev/null || true

exit "$STATUS"
