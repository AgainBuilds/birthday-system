
#!/usr/bin/env bash

set -Eeuo pipefail

echo "Starting Birthday Bot..."

mkdir -p "${AUTH_DIR:-/data/auth_info}"
mkdir -p /data

# Start the WhatsApp API server
node bot.js &
BOT_PID=$!

# Start the birthday notifier
python birthday_notifier.py &
NOTIFIER_PID=$!

# Stop both processes if either one exits
cleanup() {
    echo "Stopping Birthday Bot..."
    kill "$BOT_PID" "$NOTIFIER_PID" 2>/dev/null || true
    wait "$BOT_PID" "$NOTIFIER_PID" 2>/dev/null || true
}

trap cleanup EXIT INT TERM

wait -n "$BOT_PID" "$NOTIFIER_PID"
