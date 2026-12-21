#!/usr/bin/env bash
# Install, upgrade or uninstall Bytezard Lead (pi-lead-child) on Linux.
#
#   bash install.sh --archive bytezard-lead-runtime-<version>-linux-<arch>.tar.gz [--manifest manifest-linux-<arch>.json] [--install-deps]
#   bash install.sh --repository <owner>/<repo> [--version <x.y.z>] [--install-deps]
#   bash install.sh --uninstall
#
# What it does:
#   1. Checks the system packages the sandbox needs (bubblewrap, socat, ripgrep, which) and git and curl.
#      If all are there, it does not call sudo. If some are missing, it prints the apt-get (Debian, Ubuntu),
#      pacman (Arch, Omarchy) and dnf (Fedora) commands that install them, and stops. With --install-deps,
#      it runs the package manager itself (with sudo). This is the only place where distributions differ.
#      libsecret's secret-tool is optional: without it, the vault key is kept in a file with mode 0600.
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
  --install-deps  install missing system packages with apt-get, pacman or dnf (uses sudo)
  --no-service    do not install the systemd user unit; start a background process instead
  --no-linger     do not turn on systemd linger (the service then stops when you log out)
  -h, --help      show this help

Without --install-deps, the script never calls sudo. If a package is missing, it prints the
command that installs it and stops.
EOF
}

ARCHIVE=""
MANIFEST=""
REPOSITORY=""
VERSION=""
INSTALL_DEPS=0
NO_SERVICE=0
NO_LINGER=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) ARCHIVE="${2:-}"; shift 2 ;;
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --repository) REPOSITORY="${2:-}"; shift 2 ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --install-deps) INSTALL_DEPS=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-linger) NO_LINGER=1; shift ;;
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
# Command -> package. The package names are the same in apt-get, pacman and dnf, except which: apt-get has it in
# debianutils (always installed there). sandbox-runtime finds bwrap, socat and rg with the which command, so the sandbox
# needs it; the archlinux base image does not have it.
REQUIRED="bwrap:bubblewrap socat:socat rg:ripgrep which:which git:git curl:curl"

missing_packages() {
  local missing=""
  for pair in $REQUIRED; do
    command -v "${pair%%:*}" >/dev/null 2>&1 || missing="$missing ${pair#*:}"
  done
  printf '%s' "${missing# }"
}

package_manager() {
  local manager
  for manager in apt-get pacman dnf; do
    if command -v "$manager" >/dev/null 2>&1; then printf '%s' "$manager"; return 0; fi
  done
  return 1
}

# secret_package <manager>: the package that has secret-tool.
secret_package() {
  case "$1" in apt-get) printf 'libsecret-tools' ;; *) printf 'libsecret' ;; esac
}

# apt_names <packages...>: the package names apt-get uses.
apt_names() {
  local out=() name
  for name in "$@"; do
    case "$name" in which) out+=(debianutils) ;; *) out+=("$name") ;; esac
  done
  printf '%s' "${out[*]}"
}

# install_command <manager> <packages...>: the command line that installs the packages.
install_command() {
  local manager="$1"; shift
  local prefix=""
  [ "$(id -u)" -eq 0 ] || prefix="sudo "
  case "$manager" in
    apt-get) printf '%sapt-get update && %sapt-get install -y --no-install-recommends %s' "$prefix" "$prefix" "$(apt_names "$@")" ;;
    pacman) printf '%spacman -S --needed %s' "$prefix" "$*" ;;
    dnf) printf '%sdnf install -y %s' "$prefix" "$*" ;;
  esac
}

install_packages() {
  # install_packages <manager> <packages...>
  local manager="$1"; shift
  local sudo_cmd=()
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "sudo is not installed. As root, run: $(install_command "$manager" "$@" | sed 's/sudo //g')"
    sudo_cmd=(sudo)
    say "sudo may ask for your password"
  fi
  say "installing with $manager: $*"
  case "$manager" in
    apt-get)
      ${sudo_cmd[@]+"${sudo_cmd[@]}"} apt-get update -q
      # shellcheck disable=SC2046
      ${sudo_cmd[@]+"${sudo_cmd[@]}"} env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends $(apt_names "$@") ;;
    pacman) ${sudo_cmd[@]+"${sudo_cmd[@]}"} pacman -S --needed --noconfirm "$@" ;;
    dnf) ${sudo_cmd[@]+"${sudo_cmd[@]}"} dnf install -y "$@" ;;
  esac
}

missing="$(missing_packages)"
HAVE_SECRET_TOOL=0
command -v secret-tool >/dev/null 2>&1 && HAVE_SECRET_TOOL=1
if [ -z "$missing" ] && { [ "$HAVE_SECRET_TOOL" = "1" ] || [ "$INSTALL_DEPS" = "0" ]; }; then
  say "system packages are already installed"
elif [ "$INSTALL_DEPS" = "1" ]; then
  # With --install-deps: the missing required packages, and libsecret's secret-tool when it is missing.
  MANAGER="$(package_manager || true)"
  [ -n "$MANAGER" ] || die "no apt-get, pacman or dnf found. Install these packages yourself, then run this script again: ${missing:-$(secret_package apt-get) (or libsecret)}"
  # shellcheck disable=SC2206
  wanted=($missing)
  [ -z "$missing" ] || wanted+=(ca-certificates)
  [ "$HAVE_SECRET_TOOL" = "1" ] || wanted+=("$(secret_package "$MANAGER")")
  install_packages "$MANAGER" "${wanted[@]}"
  missing="$(missing_packages)"
  [ -z "$missing" ] || die "still missing after $MANAGER: $missing. Install them, then run this script again."
else
  MANAGER="$(package_manager || true)"
  # shellcheck disable=SC2206
  wanted=($missing ca-certificates)
  printf '[install] error: these packages are missing: %s\n' "$missing" >&2
  printf '[install] Install them with your package manager, then run this script again:\n' >&2
  for manager in apt-get pacman dnf; do
    mark=""
    [ "$manager" != "$MANAGER" ] || mark="   <- this system"
    printf '[install]   %-8s %s%s\n' "$manager:" "$(install_command "$manager" "${wanted[@]}")" "$mark" >&2
  done
  printf '[install] Or run this script again with --install-deps: it runs that command for you (with sudo).\n' >&2
  exit 1
fi

if command -v secret-tool >/dev/null 2>&1; then
  say "secret-tool is installed: the vault key goes to the Secret Service when a desktop session provides one"
else
  say "secret-tool is not installed: the vault key is kept in a file with mode 0600 in $DATA_DIR. That works."
  say "  To use the Secret Service (GNOME Keyring, KWallet) instead, install libsecret-tools (apt-get) or libsecret (pacman, dnf)."
fi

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
