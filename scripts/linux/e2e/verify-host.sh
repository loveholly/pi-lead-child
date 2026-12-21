#!/usr/bin/env bash
# Check a Linux machine after scripts/linux/install.sh, and print one report to paste back.
#
#   bash verify-host.sh            # print the report
#   bash verify-host.sh > report.txt
#
# It only reads: it does not install, start, stop or change anything, and it never uses sudo.
# The report has these parts: the system, the packages, user namespaces for bubblewrap, the Secret
# Service, the installed version, the systemd user service, `plc daemon status`, `plc doctor`, and the
# last lines of the logs. At the end, PROBLEMS lists what failed.
#
# Before it prints, the report replaces private values: your home path becomes ~, your user name
# becomes <user>, the host name becomes <host>, e-mail addresses and IP addresses (not 127.x) are
# masked, and token-like values (keys, bearer tokens, long hex or base64 strings) become <redacted>.
# Read the report before you paste it.
set -uo pipefail

PRODUCT="bytezard-lead"
UNIT="bytezard-lead.service"
PROBLEMS=()

problem() { PROBLEMS+=("$*"); }

if [ "$(uname -s)" != "Linux" ]; then
  echo "verify-host.sh is for Linux." >&2
  exit 1
fi

HOME_DIR="${HOME:-}"
USER_NAME="$(id -un 2>/dev/null || true)"
HOST_NAME="$(cat /proc/sys/kernel/hostname 2>/dev/null || uname -n)"

if [ -n "${PLC_DATA_DIR:-}" ]; then
  DATA_DIR="$PLC_DATA_DIR"
elif [ -n "${XDG_DATA_HOME:-}" ] && [ "${XDG_DATA_HOME#/}" != "$XDG_DATA_HOME" ]; then
  DATA_DIR="$XDG_DATA_HOME/$PRODUCT"
else
  DATA_DIR="$HOME_DIR/.local/share/$PRODUCT"
fi
PLC="$HOME_DIR/.local/bin/plc"

# with_timeout <seconds> <command...>: run with a time limit when `timeout` exists.
with_timeout() {
  local seconds="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$seconds" "$@"; else "$@"; fi
}

# Literal text for a sed pattern (sed -E).
sed_literal() { printf '%s' "$1" | sed -e 's/[]\/$*.^|[(){}+?]/\\&/g'; }

redact() {
  local args=()
  if [ -n "$HOME_DIR" ] && [ "$HOME_DIR" != "/" ]; then args+=(-e "s/$(sed_literal "$HOME_DIR")/~/g"); fi
  if [ -n "$HOST_NAME" ] && [ "${#HOST_NAME}" -ge 3 ]; then args+=(-e "s/$(sed_literal "$HOST_NAME")/<host>/g"); fi
  if [ -n "$USER_NAME" ] && [ "${#USER_NAME}" -ge 3 ]; then args+=(-e "s/(^|[^A-Za-z0-9_.-])$(sed_literal "$USER_NAME")([^A-Za-z0-9_-]|$)/\\1<user>\\2/g"); fi
  sed -E "${args[@]}" \
    -e 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/<email>/g' \
    -e 's/([Bb]earer|[Bb]asic) [A-Za-z0-9._~+\/=-]{16,}/\1 <redacted>/g' \
    -e 's/(([Tt]oken|TOKEN|[Ss]ecret|SECRET|[Pp]assword|PASSWORD|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|[Aa]uthorization|[Cc]ookie|[Pp]airing[_-]?[Cc]ode)[A-Za-z_]*"?[[:space:]]*[:=][[:space:]]*"?)[^"[:space:],}]+/\1<redacted>/g' \
    -e 's/(sk|pk|rk)-[A-Za-z0-9_-]{10,}/<redacted>/g' \
    -e 's/xox[abprs]-[A-Za-z0-9-]+/<redacted>/g' \
    -e 's/gh[opsur]_[A-Za-z0-9]{20,}/<redacted>/g' \
    -e 's/[0-9a-fA-F]{32,}/<redacted>/g' \
    -e 's/[A-Za-z0-9+_-]{40,}={0,2}/<redacted>/g' \
    -e 's/(^|[^0-9.])127\.([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})([^0-9.]|$)/\1LOOPBACK@\2\3/g' \
    -e 's/(^|[^0-9.])0\.0\.0\.0([^0-9.]|$)/\1ANYADDR@\2/g' \
    -e 's/(^|[^0-9.])[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}([^0-9.]|$)/\1<ip>\2/g' \
    -e 's/LOOPBACK@/127./g' \
    -e 's/ANYADDR@/0.0.0.0/g'
}

section() { printf '\n## %s\n' "$1"; }

report() {
  section "system"
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    ( . /etc/os-release; printf 'os: %s (id=%s, id_like=%s, version=%s)\n' "${PRETTY_NAME:-?}" "${ID:-?}" "${ID_LIKE:-}" "${VERSION_ID:-rolling}" )
  else
    echo "os: /etc/os-release is missing"
  fi
  printf 'kernel: %s\n' "$(uname -srm)"
  printf 'session: desktop=%s type=%s\n' "${XDG_CURRENT_DESKTOP:-none}" "${XDG_SESSION_TYPE:-none}"
  printf 'running as root: %s\n' "$([ "$(id -u)" -eq 0 ] && echo yes || echo no)"
  if [ -r /.dockerenv ] || grep -qa container= /proc/1/environ 2>/dev/null; then echo "container: yes"; else echo "container: no"; fi
  printf 'bash: %s\n' "${BASH_VERSION}"

  section "packages"
  local name path version
  for name in bwrap socat rg git curl secret-tool systemctl loginctl; do
    if path="$(command -v "$name" 2>/dev/null)"; then
      case "$name" in
        bwrap) version="$(bwrap --version 2>&1 | head -n 1)" ;;
        socat) version="$(socat -V 2>/dev/null | grep -m 1 'socat version' || true)" ;;
        rg|git|curl|systemctl) version="$("$name" --version 2>&1 | head -n 1)" ;;
        *) version="" ;;
      esac
      printf '%-12s ok      %s %s\n' "$name" "$path" "$version"
    else
      printf '%-12s missing\n' "$name"
      case "$name" in
        bwrap|socat|rg|git|curl) problem "$name is not installed" ;;
      esac
    fi
  done
  local manager=""
  for name in apt-get pacman dnf; do command -v "$name" >/dev/null 2>&1 && { manager="$name"; break; }; done
  printf 'package manager: %s\n' "${manager:-none of apt-get, pacman, dnf}"

  section "user namespaces (bubblewrap)"
  local key file
  for key in kernel/unprivileged_userns_clone kernel/apparmor_restrict_unprivileged_userns user/max_user_namespaces; do
    file="/proc/sys/$key"
    if [ -r "$file" ]; then printf '%s = %s\n' "${key//\//.}" "$(cat "$file")"; fi
  done
  if command -v bwrap >/dev/null 2>&1; then
    local out
    if out="$(bwrap --ro-bind / / --dev /dev --unshare-user --unshare-net -- /bin/true 2>&1)"; then
      echo "basic sandbox (user + network namespace): ok"
    else
      echo "basic sandbox (user + network namespace): failed: $(printf '%s' "$out" | head -n 1)"
      problem "bubblewrap cannot create a user namespace"
    fi
    if out="$(bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent -- /bin/true 2>&1)"; then
      echo "full sandbox (all namespaces + /proc): ok"
    else
      echo "full sandbox (all namespaces + /proc): failed: $(printf '%s' "$out" | head -n 1)"
      problem "bubblewrap cannot create the full sandbox (all namespaces + /proc)"
    fi
  else
    echo "bwrap is missing: no sandbox test"
  fi

  section "secret service"
  printf 'session bus: %s\n' "$([ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] || [ -S "${XDG_RUNTIME_DIR:-/nonexistent}/bus" ] && echo yes || echo no)"
  if command -v busctl >/dev/null 2>&1; then
    if busctl --user list --no-pager 2>/dev/null | grep -q '^org\.freedesktop\.secrets'; then
      echo "org.freedesktop.secrets: present"
    else
      echo "org.freedesktop.secrets: not present (the vault key is kept in a 0600 file; that works)"
    fi
  else
    echo "busctl is missing: Secret Service not checked"
  fi

  section "installation"
  printf 'data dir: %s (%s)\n' "$DATA_DIR" "$([ -d "$DATA_DIR" ] && echo exists || echo missing)"
  if [ -d "$DATA_DIR" ]; then
    printf 'data dir mode: %s\n' "$(stat -c '%a' "$DATA_DIR" 2>/dev/null || echo '?')"
    for file in plc.db config.json; do
      if [ -e "$DATA_DIR/$file" ]; then printf '%s: present, mode %s\n' "$file" "$(stat -c '%a' "$DATA_DIR/$file" 2>/dev/null || echo '?')"; else printf '%s: missing\n' "$file"; fi
    done
  fi
  if [ -L "$DATA_DIR/runtime/current" ]; then
    printf 'runtime/current -> %s\n' "$(readlink "$DATA_DIR/runtime/current")"
  else
    echo "runtime/current: missing"
    problem "no installed version (runtime/current is missing)"
  fi
  if [ -d "$DATA_DIR/runtime/versions" ]; then
    printf 'installed versions: %s\n' "$(ls -1 "$DATA_DIR/runtime/versions" 2>/dev/null | tr '\n' ' ')"
  fi
  if [ -f "$DATA_DIR/runtime/current/release.json" ]; then
    printf 'release.json: %s\n' "$(tr -d '\n' < "$DATA_DIR/runtime/current/release.json" | head -c 400)"
  fi
  if [ -L "$PLC" ]; then printf 'plc link: %s -> %s\n' "$PLC" "$(readlink "$PLC")"; else echo "plc link: missing"; problem "~/.local/bin/plc is missing"; fi
  case ":${PATH:-}:" in *":$HOME_DIR/.local/bin:"*) echo "~/.local/bin on PATH: yes" ;; *) echo "~/.local/bin on PATH: no" ;; esac
  if [ -d "$DATA_DIR/backups" ]; then printf 'ledger backups: %s\n' "$(ls -1 "$DATA_DIR/backups" 2>/dev/null | grep -c '^plc-pre-install-' || true)"; fi

  section "service"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    printf 'systemd user instance: %s\n' "$(systemctl --user is-system-running 2>/dev/null || true)"
    printf '%s enabled: %s\n' "$UNIT" "$(systemctl --user is-enabled "$UNIT" 2>/dev/null || true)"
    local active
    active="$(systemctl --user is-active "$UNIT" 2>/dev/null || true)"
    printf '%s active: %s\n' "$UNIT" "$active"
    [ "$active" = "active" ] || problem "$UNIT is not active ($active)"
    systemctl --user status "$UNIT" --no-pager --lines 0 2>&1 | head -n 12
  else
    echo "no systemd user instance: install.sh starts a background process instead"
  fi
  if command -v loginctl >/dev/null 2>&1 && [ -n "$USER_NAME" ]; then
    printf 'linger: %s\n' "$(loginctl show-user "$USER_NAME" -p Linger --value 2>/dev/null || echo unknown)"
  fi

  section "plc daemon status"
  if [ -x "$PLC" ]; then
    if ! with_timeout 20 "$PLC" daemon status 2>&1; then problem "plc daemon status failed"; fi
  else
    echo "plc is not installed"
  fi

  section "plc doctor"
  if [ -x "$PLC" ]; then
    with_timeout 60 "$PLC" doctor 2>&1 || echo "(plc doctor exited with $?)"
  else
    echo "plc is not installed"
  fi

  section "logs (last lines)"
  if [ -f "$DATA_DIR/supervisor.log" ]; then
    echo "--- supervisor.log"
    tail -n 25 "$DATA_DIR/supervisor.log"
  fi
  local newest
  newest="$(ls -1t "$DATA_DIR/logs" 2>/dev/null | head -n 1 || true)"
  if [ -n "$newest" ] && [ -f "$DATA_DIR/logs/$newest" ]; then
    echo "--- logs/$newest"
    tail -n 40 "$DATA_DIR/logs/$newest"
  fi
  if command -v journalctl >/dev/null 2>&1; then
    echo "--- journalctl --user -u $UNIT"
    journalctl --user -u "$UNIT" -n 20 --no-pager 2>&1 | tail -n 20
  fi

  section "PROBLEMS"
  if [ "${#PROBLEMS[@]}" -eq 0 ]; then
    echo "none"
  else
    printf -- '- %s\n' "${PROBLEMS[@]}"
  fi
}

{
  echo "----- BEGIN plc verify-host report -----"
  printf 'generated: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  report
  echo "----- END plc verify-host report -----"
} 2>&1 | redact
