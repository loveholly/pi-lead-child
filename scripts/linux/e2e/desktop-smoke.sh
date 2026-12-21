#!/usr/bin/env bash
# Start the desktop app in a virtual X display and check what it reached (ticket #810).
#
#   desktop-smoke.sh <program> <out dir> <gateway|install_page>
#
# The app runs with BYTEZARD_SHELL_SMOKE=<out dir> (desktop/src/smoke.ts): it opens as usual, connects to the service,
# writes <out dir>/result.json and its own screenshot <out dir>/window.png, waits a few seconds and quits.
# The app's exit code only says which page it stopped on (0 gateway, 3 install page, 2 timeout); this script decides.
#
# It passes when:
#   - result.json's outcome is the expected one, and
#   - there is a screenshot that is not blank: the app's own window.png, or screen.png, which this script takes of the
#     whole X screen from outside while the app waits after writing its result.
# It also keeps the app's output (app.log) and the full X window tree (windows.txt).
#
# Electron runs inside dbus-run-session: on a runner there is no session bus, and without one Electron logs
# "Failed to connect to the bus" again and again. When the caller already has a working session bus (a systemd user
# instance), the app uses that one. --disable-gpu: Xvfb has no GPU; software rendering from the start avoids the GPU
# process failing first.
# Needs xvfb-run (xvfb), xwininfo (x11-utils), import and identify (imagemagick) and dbus-run-session (dbus).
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
    echo "smoke status $status (expected outcome $expect)"
    cat "$out/verdict.txt" 2>/dev/null || true
    echo "--- result.json"; cat "$out/result.json" 2>/dev/null || echo "(none)"
    echo "--- app capture"; cat "$out/capture-error.txt" 2>/dev/null || echo "window.png written"
    echo "--- windows (lines with bytezard)"; grep -i bytezard "$out/windows.txt" 2>/dev/null || echo "(none)"
    echo "--- app.log (last 25 lines)"; tail -n 25 "$out/app.log" 2>/dev/null || true
  } | tr -d '\r' | sed -e 's/%/%25/g' | awk 'BEGIN { ORS = "%0A" } { print }')"
  echo "::$level title=desktop smoke ($expect)::$body"
}
trap annotate EXIT

# blank <png>: true when the image is missing, empty or one flat colour (an unmapped window, a black screen).
blank() {
  [ -s "$1" ] || return 0
  local deviation
  deviation="$(identify -format '%[fx:standard_deviation]' "$1" 2>/dev/null || echo 0)"
  awk -v d="$deviation" 'BEGIN { exit !(d < 0.005) }'
}

session=(dbus-run-session --)
if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${DBUS_SESSION_BUS_ADDRESS#unix:path=}" ]; then session=(); fi
command -v dbus-run-session >/dev/null 2>&1 || session=()

code=0
BYTEZARD_SHELL_SMOKE="$out" timeout 300 xvfb-run -a -s "-screen 0 1440x960x24" ${session[@]+"${session[@]}"} bash -c '
  "$1" --disable-gpu > "$2/app.log" 2>&1 &
  pid=$!
  # Wait for the result; then the app stays a few seconds, which is when the whole screen is taken.
  for _ in $(seq 1 280); do
    [ -f "$2/result.json" ] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    sleep 1
    xwininfo -root -tree > "$2/windows.txt" 2>&1 || true
    import -window root "$2/screen.png" 2> "$2/screen-error.txt" || true
  fi
  wait "$pid"
' desktop-smoke "$program" "$out" || code=$?

{
  echo "app exit code: $code (0 gateway, 3 install page, 2 timeout)"
  if blank "$out/window.png"; then echo "window.png: missing or blank"; else echo "window.png: $(wc -c < "$out/window.png") bytes"; fi
  if blank "$out/screen.png"; then echo "screen.png: missing or blank"; else echo "screen.png: $(wc -c < "$out/screen.png") bytes"; fi
} | tee "$out/verdict.txt"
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
if blank "$out/window.png" && blank "$out/screen.png"; then
  echo "--- app capture"; cat "$out/capture-error.txt" 2>/dev/null || true
  echo "--- app.log (last 60 lines)"; tail -n 60 "$out/app.log" 2>/dev/null || true
  echo "the outcome is $outcome as expected, but there is no screenshot that shows anything" >&2
  exit 1
fi
echo "smoke passed: outcome $outcome"
