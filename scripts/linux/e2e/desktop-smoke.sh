#!/usr/bin/env bash
# Start the desktop app in a virtual X display and check what it reached (ticket #810).
#
#   desktop-smoke.sh <program> <out dir> <gateway|install_page>
#
# The app runs with BYTEZARD_SHELL_SMOKE=<out dir> (desktop/src/smoke.ts): it opens as usual, connects to the service,
# writes <out dir>/result.json and a screenshot <out dir>/window.png, and quits. This script also keeps the app's output
# (app.log) and the X window list while the app runs (windows.txt, with the window class that StartupWMClass names).
# It fails when the outcome is not the expected one or there is no screenshot.
# Needs xvfb-run (package xvfb) and xwininfo (package x11-utils).
set -euo pipefail

program="${1:?program}"
out="${2:?out dir}"
expect="${3:?expected outcome}"
mkdir -p "$out"

# In GitHub Actions, show the outcome as an annotation: annotations can be read through the API without signing in,
# job logs and artifacts cannot. notice when the smoke passed, error when it failed. A step keeps up to 10 of each.
annotate() {
  local status=$? level=notice body
  [ "${GITHUB_ACTIONS:-}" = "true" ] || return 0
  [ "$status" -eq 0 ] || level=error
  body="$({
    echo "exit status $status (expected outcome $expect)"
    echo "--- result.json"; cat "$out/result.json" 2>/dev/null || echo "(none)"
    echo "--- windows"; cat "$out/windows.txt" 2>/dev/null || echo "(none)"
    echo "--- capture"; ls -l "$out/window.png" 2>/dev/null || cat "$out/capture-error.txt" 2>/dev/null || echo "(no screenshot)"
    echo "--- app.log (last 30 lines)"; tail -n 30 "$out/app.log" 2>/dev/null || true
  } | tr -d '\r' | sed -e 's/%/%25/g' | awk 'BEGIN { ORS = "%0A" } { print }')"
  echo "::$level title=desktop smoke ($expect)::$body"
}
trap annotate EXIT

code=0
BYTEZARD_SHELL_SMOKE="$out" timeout 300 xvfb-run -a -s "-screen 0 1440x960x24" bash -c '
  "$1" > "$2/app.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 240); do
    if xwininfo -root -tree 2>/dev/null | grep -F "Bytezard Lead" > "$2/windows.txt"; then break; fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  wait "$pid"
' desktop-smoke "$program" "$out" || code=$?

echo "exit code: $code"
echo "--- windows"
cat "$out/windows.txt" 2>/dev/null || echo "(no window seen)"
echo "--- result.json"
if [ ! -f "$out/result.json" ]; then
  echo "(none)"
  echo "--- app.log (last 60 lines)"
  tail -n 60 "$out/app.log" 2>/dev/null || true
  exit 1
fi
cat "$out/result.json"
outcome="$(sed -n 's/^  "outcome": "\([a-z_]*\)",$/\1/p' "$out/result.json")"
if [ "$outcome" != "$expect" ]; then
  echo "--- app.log (last 60 lines)"
  tail -n 60 "$out/app.log" 2>/dev/null || true
  echo "expected the outcome $expect, got ${outcome:-nothing}" >&2
  exit 1
fi
test -s "$out/window.png" || { echo "no screenshot" >&2; exit 1; }
echo "screenshot: $out/window.png ($(wc -c < "$out/window.png") bytes)"
