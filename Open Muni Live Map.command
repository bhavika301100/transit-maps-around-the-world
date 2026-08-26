#!/bin/zsh

PROJECT_DIR="${0:A:h}"
cd "$PROJECT_DIR" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18 or newer is required. Install it from https://nodejs.org and try again."
  read "?Press Return to close."
  exit 1
fi

echo "Starting Muni, now…"
node server.js &
SERVER_PID=$!

sleep 1
open "http://127.0.0.1:4173"

echo "The map is open. Keep this window running; press Control-C to stop it."
wait "$SERVER_PID"
