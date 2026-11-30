#!/bin/sh
# #541：按发版流水线（.github/workflows/release-macos.yml）的步骤，用自签名的发版证书连续打两次 App，核对签名身份不变：
#   - 两次的 Authority、TeamIdentifier、签名要求（designated requirement）一样，签名要求里没有 cdhash；
#   - Info.plist 有 NSLocalNetworkUsageDescription；
#   - 后台服务的 plist 在 Contents/Library/LaunchAgents/，启动器在 Contents/Resources/agent-boot.cjs。
# 现在后台服务由 App 主程序拉起（ELECTRON_RUN_AS_NODE），所以主要核对 Bytezard Lead.app 本身；运行包里的 bin/lead-agent
# 也核对一次：App 注册失败、退回旧 plist 时，launchd 直接拉起它（v1.16.3，2026-11-30）。
#
#   sh scripts/desktop/verify-signed-build.sh <证书目录>
#
# 证书目录是 scripts/desktop/make-signing-cert.sh 的输出目录（有 bytezard-lead-signing.p12.base64 和 .password）。
# 要在沙箱外、仓库根目录跑：签名时要建临时 keychain。只打 .app（electron-builder --mac dir），不打 dmg，不安装，
# 不碰正在运行的 Bytezard Lead。第二次打包换一个构建号，模拟下一次发版。不打印证书和口令。
set -u

CERT_DIR="${1:-}"
if [ -z "$CERT_DIR" ] || [ ! -f "$CERT_DIR/bytezard-lead-signing.p12.base64" ] || [ ! -f "$CERT_DIR/bytezard-lead-signing.password" ]; then
  echo "usage: sh scripts/desktop/verify-signed-build.sh <folder made by scripts/desktop/make-signing-cert.sh>" >&2
  exit 2
fi
ROOT="$(git rev-parse --show-toplevel)" || exit 2
cd "$ROOT" || exit 2
REPO="$(git remote get-url origin | sed -E 's#.*github.com[:/]##; s#\.git$##')"
VERSION="$(node -p 'require("./desktop/package.json").version')"
WORK="$(mktemp -d)"
APP="$ROOT/out/desktop/mac-arm64/Bytezard Lead.app"

step() { printf '\n== %s\n' "$*"; }
die() { printf 'FAILED: %s\n' "$*"; exit 1; }

step "build the service and the web pages"
npm run build >/dev/null && npm run build:web >/dev/null || die "npm run build"
step "pack the runtime ($VERSION, $REPO), bin/lead-agent signed with the release certificate"
BYTEZARD_CODESIGN_P12_BASE64="$(cat "$CERT_DIR/bytezard-lead-signing.p12.base64")" \
BYTEZARD_CODESIGN_PASSWORD="$(cat "$CERT_DIR/bytezard-lead-signing.password")" \
BYTEZARD_REQUIRE_CODESIGN=1 \
  node --import tsx scripts/desktop/pack-runtime.ts --arch arm64 --version "$VERSION" --repository "$REPO" >/dev/null || die "pack-runtime"
AGENT="$ROOT/out/runtime/bin/lead-agent"
codesign -dv --verbose=2 "$AGENT" 2>&1 | grep -E '^(Identifier|Authority|Signature)=' | sed 's/^/  lead-agent: /'
codesign -d -r- "$AGENT" 2>&1 | grep designated | sed 's/^/  lead-agent: /'
codesign -dv "$AGENT" 2>&1 | grep -q '^Authority=Bytezard Lead Release Signing' || die "bin/lead-agent is not signed with the release certificate"
step "install the shell dependencies"
(cd desktop && npm ci --no-audit --no-fund >/dev/null) || die "npm ci in desktop"

build_once() { # n build-number
  step "build $1 (build number $2)"
  rm -rf "$ROOT/out/desktop/mac-arm64"
  (
    cd desktop || exit 1
    BYTEZARD_CODESIGN_P12_BASE64="$(cat "$CERT_DIR/bytezard-lead-signing.p12.base64")" \
    BYTEZARD_CODESIGN_PASSWORD="$(cat "$CERT_DIR/bytezard-lead-signing.password")" \
    BYTEZARD_REQUIRE_CODESIGN=1 CSC_IDENTITY_AUTO_DISCOVERY=false \
      npm run dist -- --mac dir --arm64 --publish never "-c.buildVersion=$2" 2>&1 | grep -E "Bytezard Lead:|error|Error" | grep -v "^$"
  )
  [ -d "$APP" ] || die "no App after build $1"
  ditto "$APP" "$WORK/$1.app"
  codesign -dv --verbose=4 "$WORK/$1.app" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Signature|CDHash)=' | sort > "$WORK/$1.sig"
  codesign -d -r- "$WORK/$1.app" 2>&1 | grep designated > "$WORK/$1.req"
  sed 's/^/  /' "$WORK/$1.sig" "$WORK/$1.req"
  codesign --verify --deep --strict "$WORK/$1.app" && echo "  codesign --verify --deep --strict: ok"
}

build_once 1 "$(date -u +%Y%m%d%H%M)01"
build_once 2 "$(date -u +%Y%m%d%H%M)02"

step "compare"
ok=1
for key in Authority TeamIdentifier Identifier; do
  a="$(grep "^$key=" "$WORK/1.sig" | sort | tr '\n' ' ')"; b="$(grep "^$key=" "$WORK/2.sig" | sort | tr '\n' ' ')"
  if [ "$a" = "$b" ]; then echo "  same $key: $a"; else echo "  DIFFERENT $key: [$a] vs [$b]"; ok=0; fi
done
if cmp -s "$WORK/1.req" "$WORK/2.req"; then echo "  same designated requirement"; else echo "  DIFFERENT designated requirement"; ok=0; fi
grep -q "cdhash" "$WORK/1.req" && { echo "  the requirement still names a cdhash (ad-hoc)"; ok=0; }
grep -q "certificate leaf" "$WORK/1.req" || { echo "  the requirement does not name the certificate"; ok=0; }
if [ "$(grep '^CDHash=' "$WORK/1.sig")" = "$(grep '^CDHash=' "$WORK/2.sig")" ]; then echo "  (the two builds have the same cdhash)"; else echo "  the cdhash differs between the builds, as expected"; fi

step "Info.plist and the background service files"
desc="$(plutil -extract NSLocalNetworkUsageDescription raw "$WORK/2.app/Contents/Info.plist" 2>&1)" && echo "  NSLocalNetworkUsageDescription: $desc" || { echo "  NSLocalNetworkUsageDescription is missing"; ok=0; }
plist="$WORK/2.app/Contents/Library/LaunchAgents/com.bytezard.plc.supervisor.plist"
[ -f "$plist" ] && echo "  $(plutil -extract BundleProgram raw "$plist") <- Contents/Library/LaunchAgents/com.bytezard.plc.supervisor.plist" || { echo "  the service plist is missing"; ok=0; }
[ -f "$WORK/2.app/Contents/Resources/agent-boot.cjs" ] && echo "  Contents/Resources/agent-boot.cjs is there" || { echo "  agent-boot.cjs is missing"; ok=0; }

rm -rf "$WORK"
if [ $ok -eq 1 ]; then echo; echo "RESULT: the signing identity is the same in both builds."; else echo; echo "RESULT: FAILED (see above)."; exit 1; fi
