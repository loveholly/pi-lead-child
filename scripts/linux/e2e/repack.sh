#!/usr/bin/env bash
# Make another version of a Linux runtime bundle for the upgrade and rollback checks in release-linux.yml.
#
#   repack.sh <bundle.tar.gz> <out dir> <new version> [--break]
#
# It changes only release.json's version. With --break, the supervisor exits at once, so the service never
# starts: install.sh must roll back. The self-check (ops.mjs selfcheck) still passes, as it would for a real
# bundle with a startup bug.
set -euo pipefail
src="$1"; out="$2"; version="$3"; mode="${4:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || { echo "bad version: $version" >&2; exit 2; }
arch="$(basename "$src" | sed -n 's/.*-linux-\([a-z0-9]*\)\.tar\.gz$/\1/p')"
[ -n "$arch" ] || { echo "not a Linux bundle: $src" >&2; exit 2; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tar -xzf "$src" -C "$work"
sed -i "s/^\(  \"version\": \"\)[^\"]*\"/\1$version\"/" "$work/release.json"
grep -q "\"version\": \"$version\"" "$work/release.json"
if [ "$mode" = "--break" ]; then
  printf 'console.error("this bundle is broken on purpose (release-linux rollback check)"); process.exit(3);\n' \
    > "$work/apps/daemon/dist/supervisor.mjs"
fi
mkdir -p "$out"
entries=(./release.json)
while IFS= read -r name; do entries+=("./$name"); done < <(ls -A "$work" | grep -vx release.json | sort)
tar -czf "$out/bytezard-lead-runtime-$version-linux-$arch.tar.gz" -C "$work" "${entries[@]}"
echo "$out/bytezard-lead-runtime-$version-linux-$arch.tar.gz"
