#!/usr/bin/env bash
# Prepares a fresh Linux machine (e.g. a Google Antigravity remote agent) to run scripts/check.sh.
# Run automatically through .agents/environment.json; safe to run again.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2

# Node.js 22 is what CI uses
if ! command -v node > /dev/null; then
  echo "ERROR: Node.js is missing (CI uses Node.js 22)"; exit 1
fi
case "$(node -v)" in v22.*) ;; *) echo "WARN: Node.js $(node -v) found, CI uses Node.js 22" ;; esac

FAIL=0
# npm ci uses the tracked package-lock.json, so the working tree stays clean
npm ci --no-audit --no-fund || { echo "ERROR: npm ci failed"; FAIL=1; }
# Chromium for the Playwright layers; without system packages if apt is not available
npx playwright install --with-deps chromium || npx playwright install chromium || { echo "ERROR: Playwright Chromium could not be installed"; FAIL=1; }

# jq for scripts/test-convert-library.sh (best effort: the test says so when it is missing)
if ! command -v jq > /dev/null; then
  { sudo -n apt-get update -qq && DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y -qq jq; } > /dev/null 2>&1 \
    || echo "WARN: jq is missing and could not be installed; scripts/test-convert-library.sh needs it"
fi

echo "--- Tool versions"
node -v; npm -v; npx playwright --version; jq --version || true
exit $FAIL
