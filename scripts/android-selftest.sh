#!/usr/bin/env bash
# Run the csp_Hub self-test from a connected Android device/emulator.
# The app must have opened the config-center site once so Hub.init() started
# the local 127.0.0.1:15978 server.
set -euo pipefail

if ! command -v adb >/dev/null 2>&1; then
  echo "adb not found" >&2
  exit 127
fi
if ! adb get-state >/dev/null 2>&1; then
  echo "no connected Android device" >&2
  exit 1
fi

cleanup() { adb forward --remove tcp:15978 >/dev/null 2>&1 || true; }
trap cleanup EXIT

adb forward tcp:15978 tcp:15978 >/dev/null
echo "== /health =="
curl -fsS --max-time 5 http://127.0.0.1:15978/health
echo
echo "== /api/selftest =="
REPORT=$(curl -fsS --max-time 10 http://127.0.0.1:15978/api/selftest)
printf '%s\n' "$REPORT"
printf '%s' "$REPORT" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s);
  if(!j.ok){console.error("Android selftest failed");process.exit(1)}
  console.log(`Android selftest: ${j.checks.filter(c=>c.ok).length}/${j.checks.length} passed`);
});'
