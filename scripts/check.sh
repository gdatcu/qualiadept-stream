#!/usr/bin/env bash
# Runs the checks a branch must pass before it is merged, on any Linux machine (used by the
# Antigravity test agent, see AGENTS.md). Same steps as CI layers 1 to 4, without the Android
# APK build, Appium (layer 5, CI only) and without deploying. Prepare the machine once with
# scripts/agent-setup.sh.
#
#   bash scripts/check.sh         quick: Vitest, audit, type check + build, Playwright Desktop Chrome
#   bash scripts/check.sh full    Vitest with coverage, and Playwright on Desktop Chrome and Mobile Android
set -uo pipefail

MODE="${1:-quick}"
case "$MODE" in quick|full) ;; *) echo "Usage: bash scripts/check.sh [quick|full]"; exit 2 ;; esac
cd "$(git rev-parse --show-toplevel)" || exit 2

export CI=1
# Always test the local build, never the live site or the private media server
unset BASE_URL LIVE VITE_TMDB_API_KEY
RESULTS=()
FAILED=0

step() {
  local name="$1"; shift
  local start=$SECONDS
  echo; echo "=== $name"
  if "$@"; then RESULTS+=("PASS  $name ($((SECONDS - start))s)")
  else RESULTS+=("FAIL  $name ($((SECONDS - start))s)"); FAILED=1; fi
}

build() {
  VITE_APP_VERSION="1.0.0-local" VITE_APP_VERSION_CODE=0 npm run build
}

clean_tree() {
  local dirty
  # tsc -b rewrites the tracked tsconfig.app.tsbuildinfo; that is not a change made by the branch
  git checkout -- tsconfig.app.tsbuildinfo 2>/dev/null || true
  dirty="$(git status --porcelain)"
  [ -z "$dirty" ] || { echo "The checks left changes in the working tree:"; echo "$dirty"; return 1; }
}

shell_syntax() {
  # oracle-vm/ scripts are run by hand on the VM and never in CI, so at least parse them here
  local f rc=0
  for f in scripts/*.sh oracle-vm/*.sh; do [ -e "$f" ] && { bash -n "$f" || rc=1; }; done
  return $rc
}

if [ "$MODE" = full ]; then
  step "Vitest with coverage: unit, data integrity, integration, static security" npm run test:coverage
else
  step "Vitest: unit, data integrity, integration, static security" npm test
fi
step "Shell script syntax (scripts/, oracle-vm/)" shell_syntax
step "convert-library.sh: a failed title is skipped, the run goes on (stubbed)" bash scripts/test-convert-library.sh
step "Production dependency audit (high and above)" npm audit --omit=dev --audit-level=high
step "Type check and production build" build
if [ "$MODE" = full ]; then
  step "Playwright: E2E, offline PWA, a11y, runtime security (desktop + mobile)" npx playwright test
else
  step "Playwright: E2E, offline PWA, a11y, runtime security (desktop)" npx playwright test --project="Desktop Chrome"
fi
step "Working tree still clean" clean_tree

echo
echo "=== Summary: $MODE check of $(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD)"
printf '%s\n' "${RESULTS[@]}"
echo "Not run here: Android APK build and Appium emulator tests (layer 5, CI only), real playback (private server)."
exit $FAILED
