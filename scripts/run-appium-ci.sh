#!/usr/bin/env bash
set -euo pipefail

echo "Starting Appium server on port 4723..."
appium --port 4723 --allow-insecure uiautomator2:chromedriver_autodownload >/tmp/appium.log 2>&1 &
APPIUM_PID=$!

cleanup() {
  if kill -0 "$APPIUM_PID" 2>/dev/null; then
    echo "Stopping Appium server (PID $APPIUM_PID)..."
    kill "$APPIUM_PID" || true
    wait "$APPIUM_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

READY=0
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4723/status >/dev/null 2>&1; then
    READY=1
    echo "Appium server is ready (attempt $i)."
    break
  fi
  sleep 2
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Appium server failed to start within 60s."
  cat /tmp/appium.log || true
  exit 1
fi

set +e
npm run test:appium
TEST_EXIT=$?
set -e

if [ "$TEST_EXIT" -ne 0 ]; then
  echo "Appium tests failed with exit code $TEST_EXIT. Last 120 lines of /tmp/appium.log:"
  tail -n 120 /tmp/appium.log || true
fi

exit "$TEST_EXIT"
