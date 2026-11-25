#!/bin/sh
# #541 的实测工具：比较同一个 Node 在不同启动方式下，macOS 的「本地网络」和「其他 App 的数据」两项隐私保护让不让它过。
# 结果和结论记在 docs/desktop/privacy-permissions.md。
#
# 它跑这几种启动方式，每种都连一次局域网（默认网关的 80 端口，或者参数给的主机和端口），并读 Chrome 的
# DevToolsActivePort：
#   here         直接在运行本脚本的 shell 里跑。从 Fairy 的 run_on_host 跑时，这就是现在 daemon 的进程链。
#   bare         LaunchAgent，程序是裸的可执行文件（ad-hoc 签名，没有 Info.plist），AssociatedBundleIdentifiers 指向
#                com.bytezard.plc。和现在运行包的后台服务一样。
#   app          LaunchAgent，程序在一个 .app 包里，Info.plist 带 NSLocalNetworkUsageDescription，plist 写包外的软链接。
#                这是修复后的做法。第一次会弹「允许查找本地网络上的设备」，点「允许」。
#   app-rebuilt  删掉 .app，用同样的字节在同一个位置重建、重签（签名一样），再跑：模拟只换运行包版本的升级。
#   app-moved    把同一个 .app 复制到别的目录再跑：模拟运行包的版本目录变了（versions/<版本>）。
#   app-changed  改 Info.plist 的版本号再重签（签名变了），再跑：模拟 Node 换了版本。
# 跑完以后打印 tccd 和 nehelper 的日志，看是哪一项保护拒的。
#
#   sh scripts/desktop/probe-privacy.sh run [主机] [端口]
#   sh scripts/desktop/probe-privacy.sh remove
#
# 要在沙箱外跑（launchctl、log show 在执行器的沙箱里用不了）。它不碰正在运行的 supervisor。
# 一种方式失败（签名、bootstrap、复制）时打印原因，接着跑下一种，不整个退出；每种方式跑完都 bootout。
#
# 复制程序时不带扩展属性（cp -X，再 xattr -cr）：运行包里的 lead-agent 被 App 设过访达图标（资源分支、FinderInfo），
# 带着它们 codesign 会报「resource fork, Finder information, or similar detritus not allowed」（2026-11-25 第一次实测）。
set -u

PROBE_DIR="$HOME/Library/Application Support/Bytezard Lead Privacy Probe"
DATA_DIR="$HOME/Library/Application Support/Bytezard Lead"
DOMAIN="gui/$(id -u)"
APP="$PROBE_DIR/Bytezard Lead Probe.app"
APP_ID="com.bytezard.plc.probe"
CHROME_DIR="$HOME/Library/Application Support/Google/Chrome"

node_source() {
  if [ -x "$DATA_DIR/runtime/current/bin/lead-agent" ]; then
    echo "$DATA_DIR/runtime/current/bin/lead-agent"
  else
    node -p 'process.execPath'
  fi
}

write_probe_js() {
  cat > "$PROBE_DIR/probe.cjs" <<'EOF'
// 用法：probe.cjs <名字> <结果文件> <主机> <端口>。连不上时每 5 秒再试一次，最多 90 秒：
// TN3179 说，进程在本地网络操作失败以后马上退出，系统就不弹窗。
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [name, out, host, port] = process.argv.slice(2);
const chrome = path.join(process.env.HOME, "Library/Application Support/Google/Chrome");
function chain() {
  const lines = [];
  let pid = process.pid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    try {
      const row = execFileSync("/bin/ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
      const m = /^(\d+)\s+(.*)$/.exec(row);
      if (!m) break;
      lines.push(`${pid} ${m[2]}`);
      pid = Number(m[1]);
    } catch { break; }
  }
  return lines;
}
function connectOnce() {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host, port: Number(port) });
    const done = (result) => { s.destroy(); resolve({ ...result, ms: Date.now() - started }); };
    s.setTimeout(4000, () => done({ code: "TIMEOUT" }));
    s.once("connect", () => done({ code: "CONNECTED" }));
    s.once("error", (e) => done({ code: e.code || String(e) }));
  });
}
function tryFs(fn) { try { fn(); return "OK"; } catch (e) { return e.code || String(e); } }
(async () => {
  const attempts = [];
  const deadline = Date.now() + 90_000;
  for (;;) {
    const r = await connectOnce();
    attempts.push(r);
    if (r.code === "CONNECTED" || r.code === "ECONNREFUSED" || Date.now() > deadline) break;
    await new Promise((res) => setTimeout(res, 5000));
  }
  const result = {
    name, host, port, execPath: process.execPath, chain: chain(),
    network: attempts[attempts.length - 1].code, attempts,
    chromeDir: tryFs(() => fs.readdirSync(chrome)),
    devToolsActivePort: tryFs(() => fs.readFileSync(path.join(chrome, "DevToolsActivePort"))),
    at: new Date().toISOString(),
  };
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
})();
EOF
}

plist_for() { # label program associated
  cat > "$HOME/Library/LaunchAgents/$1.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key>
  <array>
    <string>$2</string>
    <string>$PROBE_DIR/probe.cjs</string>
    <string>$1</string>
    <string>$PROBE_DIR/result-$1.json</string>
    <string>$TARGET_HOST</string>
    <string>$TARGET_PORT</string>
  </array>
  <key>AssociatedBundleIdentifiers</key><string>$3</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>$PROBE_DIR/$1.log</string>
  <key>StandardErrorPath</key><string>$PROBE_DIR/$1.log</string>
</dict>
</plist>
EOF
}

fail() { # name reason
  echo "$1: FAILED — $2"
}

# 复制一个程序或 .app，不带扩展属性。
copy_clean() { # source dest
  rm -rf "$2"
  if [ -d "$1" ]; then
    ditto --norsrc --noextattr --noqtn "$1" "$2" || return 1
  else
    cp -X "$1" "$2" || return 1
  fi
  xattr -cr "$2" 2>/dev/null || true
}

sign() { # path identifier
  out="$(codesign --force --sign - --identifier "$2" "$1" 2>&1)" || { echo "$out" | sed 's/^/    /'; return 1; }
  echo "  $(basename "$1") cdhash: $(codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p')"
}

run_agent() { # label program associated
  rm -f "$PROBE_DIR/result-$1.json" "$PROBE_DIR/$1.log"
  launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
  plist_for "$1" "$2" "$3"
  out="$(launchctl bootstrap "$DOMAIN" "$HOME/Library/LaunchAgents/$1.plist" 2>&1)"
  if [ $? -ne 0 ]; then
    fail "$1" "launchctl bootstrap: $out"
  else
    i=0
    while [ ! -f "$PROBE_DIR/result-$1.json" ] && [ $i -lt 110 ]; do sleep 1; i=$((i + 1)); done
  fi
  launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$1.plist"
  summarize "$1"
}

summarize() {
  f="$PROBE_DIR/result-$1.json"
  if [ -f "$f" ]; then
    "$NODE" -e 'const r=require(process.argv[1]);console.log(`${r.name.padEnd(34)} network=${r.network} (${r.attempts.length} tries)  chromeDir=${r.chromeDir}  DevToolsActivePort=${r.devToolsActivePort}`);console.log(`  exec: ${r.execPath}`);console.log(`  chain: ${r.chain.join(" <- ")}`)' "$f"
  else
    echo "$1: no result"
    [ -f "$PROBE_DIR/$1.log" ] && tail -5 "$PROBE_DIR/$1.log" | sed 's/^/    /'
  fi
}

build_app() { # version
  rm -rf "$APP"
  mkdir -p "$APP/Contents/MacOS" || return 1
  cp -X "$NODE" "$APP/Contents/MacOS/lead-agent" || return 1
  cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$APP_ID</string>
  <key>CFBundleName</key><string>Bytezard Lead Probe</string>
  <key>CFBundleExecutable</key><string>lead-agent</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$1</string>
  <key>CFBundleVersion</key><string>$1</string>
  <key>LSBackgroundOnly</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Probe for #541: commands that Bytezard Lead runs for you connect to devices on your local network.</string>
</dict>
</plist>
EOF
  xattr -cr "$APP" 2>/dev/null || true
  sign "$APP" "$APP_ID" || return 1
  mkdir -p "$PROBE_DIR/bin"
  ln -sfn "../Bytezard Lead Probe.app/Contents/MacOS/lead-agent" "$PROBE_DIR/bin/Bytezard Lead Probe"
}

run_all() {
  TARGET_HOST="${1:-$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')}"
  TARGET_PORT="${2:-80}"
  NODE="$(realpath "$(node_source)")"
  mkdir -p "$PROBE_DIR" "$HOME/Library/LaunchAgents"
  write_probe_js
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  echo "macOS $(sw_vers -productVersion) ($(sw_vers -buildVersion)); target $TARGET_HOST:$TARGET_PORT; node $NODE"
  echo "node xattrs: $(xattr "$NODE" 2>&1 | tr '\n' ' ')"
  echo "Chrome dir attributes:"; ls -ldeO@ "$CHROME_DIR" 2>&1 | sed 's/^/  /'
  echo

  echo "== here"
  "$NODE" "$PROBE_DIR/probe.cjs" here "$PROBE_DIR/result-here.json" "$TARGET_HOST" "$TARGET_PORT" || fail here "probe exited $?"
  summarize here

  echo "== bare"
  mkdir -p "$PROBE_DIR/bare"
  if copy_clean "$NODE" "$PROBE_DIR/bare/lead-probe" && sign "$PROBE_DIR/bare/lead-probe" com.bytezard.plc.probe.bare; then
    run_agent com.bytezard.plc.probe.bare "$PROBE_DIR/bare/lead-probe" com.bytezard.plc
  else
    fail bare "could not copy or sign the bare program"
  fi

  echo "== app (if macOS asks to find devices on your local network, click Allow)"
  if build_app 1; then
    run_agent com.bytezard.plc.probe.app "$PROBE_DIR/bin/Bytezard Lead Probe" "$APP_ID"
    echo "== app-rebuilt (same bytes, same place)"
    if build_app 1; then
      run_agent com.bytezard.plc.probe.app-rebuilt "$PROBE_DIR/bin/Bytezard Lead Probe" "$APP_ID"
    else
      fail app-rebuilt "could not rebuild the app"
    fi
    echo "== app-moved (same bytes, another folder)"
    mkdir -p "$PROBE_DIR/moved"
    if copy_clean "$APP" "$PROBE_DIR/moved/Bytezard Lead Probe.app"; then
      echo "  moved cdhash: $(codesign -dvvv "$PROBE_DIR/moved/Bytezard Lead Probe.app" 2>&1 | sed -n 's/^CDHash=//p')"
      run_agent com.bytezard.plc.probe.app-moved "$PROBE_DIR/moved/Bytezard Lead Probe.app/Contents/MacOS/lead-agent" "$APP_ID"
    else
      fail app-moved "could not copy the app"
    fi
    echo "== app-changed (new version string, new signature)"
    if build_app 2; then
      run_agent com.bytezard.plc.probe.app-changed "$PROBE_DIR/bin/Bytezard Lead Probe" "$APP_ID"
    else
      fail app-changed "could not rebuild the app"
    fi
  else
    fail app "could not build the app; skipped app, app-rebuilt, app-moved, app-changed"
  fi

  echo
  echo "== privacy log since $since (tccd, nehelper)"
  if log show --start "$since" --style compact \
    --predicate '(process == "tccd" OR process == "nehelper") AND (eventMessage CONTAINS[c] "probe" OR eventMessage CONTAINS[c] "lead-agent" OR eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "AppData" OR eventMessage CONTAINS[c] "LocalNetwork")' \
    > "$PROBE_DIR/privacy.log" 2>&1; then
    grep -E 'AUTHREQ_RESULT|AUTHREQ_ATTRIBUTION|kTCCService|denied|deny|allow|prompt' "$PROBE_DIR/privacy.log" | cut -c1-400 | tail -60
  else
    echo "log show failed:"; tail -5 "$PROBE_DIR/privacy.log" | sed 's/^/  /'
  fi
  echo "Full log: $PROBE_DIR/privacy.log"
  echo "Done. Clean up with: sh scripts/desktop/probe-privacy.sh remove"
}

remove_all() {
  for l in bare app app-rebuilt app-moved app-changed; do
    launchctl bootout "$DOMAIN/com.bytezard.plc.probe.$l" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/com.bytezard.plc.probe.$l.plist"
  done
  rm -rf "$PROBE_DIR"
  echo "Removed the probe agents and $PROBE_DIR."
}

case "${1:-}" in
  run) shift; run_all "$@" ;;
  remove) remove_all ;;
  *) echo "usage: sh scripts/desktop/probe-privacy.sh run [host] [port] | remove" >&2; exit 2 ;;
esac
