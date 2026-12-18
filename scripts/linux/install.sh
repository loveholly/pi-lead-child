#!/usr/bin/env bash
# Install, upgrade or uninstall Bytezard Lead (pi-lead-child) on Linux.
#
#   bash install.sh --archive bytezard-lead-runtime-<version>-linux-<arch>.tar.gz [--manifest manifest-linux-<arch>.json]
#   bash install.sh --repository <owner>/<repo> [--version <x.y.z>]
#   bash install.sh --uninstall
#
# What it does:
#   1. Installs the system packages the sandbox needs (bubblewrap, socat, ripgrep) and git, curl and
#      libsecret's secret-tool. It uses apt-get (Debian, Ubuntu), pacman (Arch, Omarchy) or dnf (Fedora).
#      This is the only place where distributions differ.
#   2. Checks that bubblewrap can create a user namespace, and prints the fix when it cannot.
#   3. Verifies the runtime bundle against its SHA-256 (from the manifest), unpacks it to
#      <data dir>/runtime/versions/<version>/ and runs its self-check.
#   4. Backs up the ledger (plc.db), points <data dir>/runtime/current at the new version and starts the
#      service: a systemd user unit (bytezard-lead.service), or a background process when there is no
#      systemd user instance (containers).
#   5. If the new version does not start, it restores the ledger backup, points current back at the
#      previous version and starts that again.
#   6. Links ~/.local/bin/plc to the installed plc.
#
# The data dir (<data dir> above) is $PLC_DATA_DIR, or $XDG_DATA_HOME/bytezard-lead, or
# ~/.local/share/bytezard-lead. An upgrade keeps everything in it: the ledger, config.json, sessions, logs.
set -euo pipefail

PRODUCT="bytezard-lead"
UNIT="bytezard-lead.service"
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
REPOSITORY_RE='^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$'

say() { printf '[install] %s\n' "$*"; }
warn() { printf '[install] warning: %s\n' "$*" >&2; }
die() { printf '[install] error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage:
  install.sh --archive <runtime.tar.gz> [--manifest <manifest.json>] [options]
  install.sh --repository <owner/repo> [--version <x.y.z>] [options]
  install.sh --uninstall

Options:
  --no-deps      do not install system packages
  --no-service   do not install the systemd user unit; start a background process instead
  --no-linger    do not turn on systemd linger (the service then stops when you log out)
  --yes          do not ask before running the package manager with sudo
  -h, --help     show this help
EOF
}

ARCHIVE=""
MANIFEST=""
REPOSITORY=""
VERSION=""
NO_DEPS=0
NO_SERVICE=0
NO_LINGER=0
ASSUME_YES=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) ARCHIVE="${2:-}"; shift 2 ;;
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --repository) REPOSITORY="${2:-}"; shift 2 ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --no-deps) NO_DEPS=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-linger) NO_LINGER=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

[ "$(uname -s)" = "Linux" ] || die "this script is for Linux. On macOS, install the dmg."
[ "$(id -u)" -ne 0 ] || [ "${PLC_ALLOW_ROOT:-}" = "1" ] || die "run it as your own user, not as root (it uses sudo for packages). Set PLC_ALLOW_ROOT=1 to install for root anyway."

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "unsupported CPU architecture: $(uname -m). Bundles exist for x86_64 and aarch64." ;;
esac

HOME_DIR="${HOME:?HOME is not set}"
if [ -n "${PLC_DATA_DIR:-}" ]; then
  DATA_DIR="$PLC_DATA_DIR"
elif [ -n "${XDG_DATA_HOME:-}" ] && [ "${XDG_DATA_HOME#/}" != "$XDG_DATA_HOME" ]; then
  DATA_DIR="$XDG_DATA_HOME/$PRODUCT"
else
  DATA_DIR="$HOME_DIR/.local/share/$PRODUCT"
fi
INSTALL_ROOT="$DATA_DIR/runtime"
BIN_DIR="$HOME_DIR/.local/bin"

ops() {
  # ops <root> <command> [args...]: run the daemon's ops entry with the bundle's own Node.
  local root="$1"; shift
  "$root/bin/lead-agent" "$root/apps/daemon/dist/ops.mjs" "$@"
}

if [ "$UNINSTALL" = "1" ]; then
  if [ -x "$INSTALL_ROOT/current/bin/lead-agent" ]; then
    ops "$INSTALL_ROOT/current" uninstall || warn "ops uninstall failed; continuing"
  fi
  rm -f "$BIN_DIR/plc"
  say "uninstalled. Your data is still in $DATA_DIR; delete that folder to remove it."
  exit 0
fi

# ── 1. system packages ──
SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi

missing_commands() {
  local missing=""
  for pair in bwrap:bubblewrap socat:socat rg:ripgrep git:git curl:curl; do
    command -v "${pair%%:*}" >/dev/null 2>&1 || missing="$missing ${pair#*:}"
  done
  printf '%s' "$missing"
}

install_packages() {
  local packages
  if command -v apt-get >/dev/null 2>&1; then
    packages="bubblewrap socat ripgrep git curl ca-certificates libsecret-tools"
    say "installing with apt-get: $packages"
    [ "$ASSUME_YES" = "1" ] || [ -z "$SUDO" ] || say "sudo may ask for your password"
    $SUDO apt-get update -q
    # shellcheck disable=SC2086
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -q --no-install-recommends $packages
  elif command -v pacman >/dev/null 2>&1; then
    packages="bubblewrap socat ripgrep git curl ca-certificates libsecret"
    say "installing with pacman: $packages"
    # shellcheck disable=SC2086
    $SUDO pacman -S --needed --noconfirm $packages
  elif command -v dnf >/dev/null 2>&1; then
    packages="bubblewrap socat ripgrep git curl ca-certificates libsecret"
    say "installing with dnf: $packages"
    # shellcheck disable=SC2086
    $SUDO dnf install -y $packages
  else
    die "no apt-get, pacman or dnf found. Install these yourself, then run again with --no-deps: bubblewrap socat ripgrep git curl (and libsecret's secret-tool)."
  fi
}

if [ "$NO_DEPS" = "0" ]; then
  missing="$(missing_commands)"
  if [ -n "$missing" ] || ! command -v secret-tool >/dev/null 2>&1; then
    if [ -n "$SUDO" ] && ! command -v sudo >/dev/null 2>&1; then
      die "sudo is not installed. Install these packages as root, then run again with --no-deps:$missing"
    fi
    install_packages
  else
    say "system packages are already installed"
  fi
fi
missing="$(missing_commands)"
case "$missing" in
  *bubblewrap*|*socat*|*ripgrep*) warn "still missing:$missing. Commands that need the sandbox will fail with this reason until you install them." ;;
esac

# ── 2. can bubblewrap isolate? ──
if command -v bwrap >/dev/null 2>&1; then
  if bwrap --ro-bind / / --dev /dev --unshare-user --unshare-net -- /bin/true 2>/dev/null; then
    say "bubblewrap can create a sandbox"
  else
    warn "bubblewrap cannot create a user namespace on this system. Sandboxed commands will fail (they never run unsandboxed)."
    warn "On Ubuntu 23.10 and later, AppArmor blocks this by default. Fix (needs admin rights):"
    warn "  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"
    warn "  echo kernel.apparmor_restrict_unprivileged_userns=0 | sudo tee /etc/sysctl.d/60-bytezard-lead-userns.conf"
    warn "In a container, run it with user namespaces allowed (for example docker run --security-opt seccomp=unconfined)."
  fi
fi

# ── 3. the runtime bundle ──
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

manifest_value() {
  # manifest_value <file> <key>: the first string value of "key" in a pretty-printed manifest.
  sed -n "s/^ *\"$2\": \"\\([^\"]*\\)\".*/\\1/p" "$1" | head -n 1
}

if [ -n "$REPOSITORY" ]; then
  [[ "$REPOSITORY" =~ $REPOSITORY_RE ]] || die "--repository must be owner/repo"
  if [ -n "$VERSION" ]; then
    [[ "$VERSION" =~ $VERSION_RE ]] || die "--version must be x.y.z"
    base="https://github.com/$REPOSITORY/releases/download/v$VERSION"
  else
    base="https://github.com/$REPOSITORY/releases/latest/download"
  fi
  say "downloading manifest-linux-$ARCH.json from $base"
  curl -fsSL --proto '=https' -o "$WORK/manifest.json" "$base/manifest-linux-$ARCH.json"
  MANIFEST="$WORK/manifest.json"
  file="$(manifest_value "$MANIFEST" file)"
  case "$file" in "$PRODUCT"-runtime-*-linux-"$ARCH".tar.gz) ;; *) die "the manifest names an unexpected file: $file" ;; esac
  say "downloading $file"
  curl -fSL --proto '=https' -o "$WORK/$file" "$base/$file"
  ARCHIVE="$WORK/$file"
fi

[ -n "$ARCHIVE" ] || { usage >&2; die "give --archive or --repository"; }
[ -f "$ARCHIVE" ] || die "no such file: $ARCHIVE"
case "$(basename "$ARCHIVE")" in
  "$PRODUCT"-runtime-*-linux-"$ARCH".tar.gz) ;;
  "$PRODUCT"-runtime-*-linux-*.tar.gz) die "$(basename "$ARCHIVE") is for another CPU architecture; this machine needs linux-$ARCH" ;;
  *) die "$(basename "$ARCHIVE") is not a Linux runtime bundle ($PRODUCT-runtime-<version>-linux-$ARCH.tar.gz)" ;;
esac

if [ -n "$MANIFEST" ]; then
  expected="$(manifest_value "$MANIFEST" sha256)"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "the manifest has no runtime sha256"
  actual="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
  [ "$actual" = "$expected" ] || die "SHA-256 of $(basename "$ARCHIVE") is $actual, the manifest says $expected"
  say "SHA-256 matches the manifest"
else
  warn "no --manifest given: the bundle's SHA-256 is not checked"
fi

tar -xzf "$ARCHIVE" -C "$WORK" ./release.json
NEW_VERSION="$(manifest_value "$WORK/release.json" version)"
BUNDLE_ARCH="$(manifest_value "$WORK/release.json" arch)"
[[ "$NEW_VERSION" =~ $VERSION_RE ]] || die "the bundle's release.json has no valid version"
[ "$BUNDLE_ARCH" = "$ARCH" ] || die "the bundle is for $BUNDLE_ARCH, this machine is $ARCH"

mkdir -p "$INSTALL_ROOT/versions"
chmod 700 "$DATA_DIR"
NEW_DIR="$INSTALL_ROOT/versions/$NEW_VERSION"
PREVIOUS=""
if [ -L "$INSTALL_ROOT/current" ]; then
  PREVIOUS="$(basename "$(readlink "$INSTALL_ROOT/current")")"
fi

EXTRACTED=0
if [ -d "$NEW_DIR" ] && [ "$PREVIOUS" = "$NEW_VERSION" ]; then
  say "version $NEW_VERSION is already installed; installing the service again"
else
  rm -rf "$NEW_DIR.partial"
  mkdir -p "$NEW_DIR.partial"
  tar -xzf "$ARCHIVE" -C "$NEW_DIR.partial"
  rm -rf "$NEW_DIR"
  mv "$NEW_DIR.partial" "$NEW_DIR"
  EXTRACTED=1
  say "unpacked $NEW_VERSION to $NEW_DIR"
fi

if ! ops "$NEW_DIR" selfcheck >"$WORK/selfcheck.json"; then
  cat "$WORK/selfcheck.json" >&2 || true
  [ "$EXTRACTED" = "0" ] || rm -rf "$NEW_DIR"
  die "the self-check of $NEW_VERSION failed; nothing was changed"
fi
say "self-check passed"

# ── 4. back up, switch, start ──
BACKUP=""
if [ -f "$DATA_DIR/plc.db" ] && [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$NEW_VERSION" ]; then
  mkdir -p "$DATA_DIR/backups"
  BACKUP="$DATA_DIR/backups/plc-pre-install-$PREVIOUS-to-$NEW_VERSION-$(date -u +%Y%m%dT%H%M%SZ).db"
  # SQLite's online backup, with the bundle's own better-sqlite3. Paths go in the environment, not in the code.
  PLC_SQLITE_MODULE="$NEW_DIR/node_modules/better-sqlite3" PLC_BACKUP_FROM="$DATA_DIR/plc.db" PLC_BACKUP_TO="$BACKUP" \
    "$NEW_DIR/bin/lead-agent" -e '
      const Database = require(process.env.PLC_SQLITE_MODULE);
      const db = new Database(process.env.PLC_BACKUP_FROM, { readonly: true, fileMustExist: true });
      db.backup(process.env.PLC_BACKUP_TO).then(() => db.close(), (error) => { console.error(error.message); process.exit(1); });
    ' || die "could not back up the ledger; nothing was changed"
  chmod 600 "$BACKUP"
  say "backed up the ledger to $BACKUP"
  # Keep the three newest pre-install backups.
  { ls -1t "$DATA_DIR/backups"/plc-pre-install-*.db 2>/dev/null || true; } | tail -n +4 | while IFS= read -r old; do rm -f "$old"; done
fi

switch_current() {
  ln -sfn "versions/$1" "$INSTALL_ROOT/current.new"
  mv -Tf "$INSTALL_ROOT/current.new" "$INSTALL_ROOT/current"
}

stop_service() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet "$UNIT" 2>/dev/null; then
    systemctl --user stop "$UNIT" || true
  fi
  if [ -x "$INSTALL_ROOT/current/bin/lead-agent" ]; then
    ops "$INSTALL_ROOT/current" stop >/dev/null 2>&1 || true
  fi
}

install_args=(install --root "$INSTALL_ROOT/current")
[ "$NO_SERVICE" = "0" ] || install_args+=(--no-service)

switch_current "$NEW_VERSION"
if ops "$INSTALL_ROOT/current" "${install_args[@]}"; then
  say "Bytezard Lead $NEW_VERSION is running"
else
  warn "version $NEW_VERSION did not start. Logs: $DATA_DIR/logs/ and $DATA_DIR/supervisor.log"
  if [ -z "$PREVIOUS" ] || [ ! -d "$INSTALL_ROOT/versions/$PREVIOUS" ] || [ "$PREVIOUS" = "$NEW_VERSION" ]; then
    die "there is no earlier version to go back to"
  fi
  warn "rolling back to $PREVIOUS"
  stop_service
  if [ -n "$BACKUP" ]; then
    rm -f "$DATA_DIR/plc.db-wal" "$DATA_DIR/plc.db-shm"
    cp "$BACKUP" "$DATA_DIR/plc.db"
    chmod 600 "$DATA_DIR/plc.db"
    warn "restored the ledger from $BACKUP"
  fi
  switch_current "$PREVIOUS"
  if ops "$INSTALL_ROOT/current" "${install_args[@]}"; then
    die "rolled back: $PREVIOUS is running again. $NEW_VERSION is left in $NEW_DIR for a look at what went wrong."
  fi
  die "the rollback to $PREVIOUS did not start either. The ledger backup is $BACKUP. Run: plc doctor"
fi

# ── 5. plc on PATH, linger, old versions ──
mkdir -p "$BIN_DIR"
ln -sfn "$INSTALL_ROOT/current/bin/plc" "$BIN_DIR/plc"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add it, for example: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc" ;;
esac

if [ "$NO_SERVICE" = "0" ] && [ "$NO_LINGER" = "0" ] && command -v loginctl >/dev/null 2>&1 \
  && systemctl --user is-active --quiet "$UNIT" 2>/dev/null; then
  user="$(id -un)"
  if [ "$(loginctl show-user "$user" -p Linger --value 2>/dev/null || true)" != "yes" ]; then
    if loginctl enable-linger "$user" 2>/dev/null; then
      say "turned on linger: the service keeps running after you log out and starts at boot"
    else
      warn "could not turn on linger. The service stops when you log out. To keep it running: sudo loginctl enable-linger $user"
    fi
  fi
fi

for dir in "$INSTALL_ROOT"/versions/*; do
  [ -d "$dir" ] || continue
  name="$(basename "$dir")"
  case "$name" in "$NEW_VERSION"|"$PREVIOUS") continue ;; esac
  rm -rf "$dir"
done

say "done. Next: plc daemon status (shows the gateway address to pair your phone), plc doctor"
