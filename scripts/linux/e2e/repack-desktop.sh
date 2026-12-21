#!/usr/bin/env bash
# Make another version of the desktop app for the upgrade and rollback checks in release-linux.yml (ticket #810),
# and the manifest that names it next to the runtime bundle that repack.sh made.
#
#   repack-desktop.sh <bytezard-lead-desktop-<v>-linux-<arch>.tar.gz> <out dir> <new version>
#
# The app inside stays the same: install.sh takes the version from the file name. <out dir> must already hold
# bytezard-lead-runtime-<new version>-linux-<arch>.tar.gz (repack.sh). The manifest has the shape of
# manifest-linux-<arch>.json (scripts/desktop/lib/release.ts): pretty-printed, the runtime first, then the desktop app.
set -euo pipefail
src="$1"; out="$2"; version="$3"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || { echo "bad version: $version" >&2; exit 2; }
arch="$(basename "$src" | sed -n 's/^bytezard-lead-desktop-.*-linux-\([a-z0-9]*\)\.tar\.gz$/\1/p')"
[ -n "$arch" ] || { echo "not a Linux desktop app archive: $src" >&2; exit 2; }
runtime="bytezard-lead-runtime-$version-linux-$arch.tar.gz"
desktop="bytezard-lead-desktop-$version-linux-$arch.tar.gz"
[ -f "$out/$runtime" ] || { echo "run repack.sh first: $out/$runtime is missing" >&2; exit 2; }
cp "$src" "$out/$desktop"
entry() { printf '    "file": "%s",\n    "size": %s,\n    "sha256": "%s"\n' "$1" "$(wc -c < "$out/$1" | tr -d ' ')" "$(sha256sum "$out/$1" | cut -d' ' -f1)"; }
{
  printf '{\n  "schema": 1,\n  "product": "bytezard-lead",\n  "version": "%s",\n  "arch": "%s",\n  "runtime": {\n' "$version" "$arch"
  entry "$runtime"
  printf '  },\n  "desktop": {\n'
  entry "$desktop"
  printf '  }\n}\n'
} > "$out/manifest-linux-$arch.json"
echo "$out/$desktop"
echo "$out/manifest-linux-$arch.json"
