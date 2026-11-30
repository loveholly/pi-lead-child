#!/bin/sh
# #541 的第三次实测：后台服务由 App 用 SMAppService 注册以后（desktop/src/app-service.ts、agent-boot.ts），
# 回答三个问题：
#   1. launchd 拉起 App 的程序、它再拉起运行包的 Node 时，局域网连接和隐私授权算在谁名下；
#   2. ad-hoc 签名、自签名证书签名的 App 能不能用 SMAppService 注册；
#   3. 用同一张证书重签（模拟 App 更新）以后，授权还在不在。
# 它不碰正在运行的 Bytezard Lead：从 /Applications/Bytezard Lead.app 复制出两份测试 App，换成别的 bundle id
# （com.bytezard.plc.probeapp.adhoc、.cert），App 自己的代码换成只会注册、注销的小程序；launchd 拉起的程序和
# 改好的版本一样（App 的程序当 Node 用，再拉起运行包里的 lead-agent），只是跑的是探测脚本，不是 supervisor。
#
#   sh scripts/desktop/probe-app-service.sh run [主机] [端口]
#   sh scripts/desktop/probe-app-service.sh remove
#
# 要在沙箱外跑，人在电脑前：中途 macOS 可能问「查找本地网络上的设备」（点「允许」），可能要在「登录项」里允许
# 后台项目。脚本一种方式失败时打印原因，接着做下一种。
set -u

SRC_APP="/Applications/Bytezard Lead.app"
DIR="$HOME/Library/Application Support/Bytezard Lead App Service Probe"
DATA_DIR="$HOME/Library/Application Support/Bytezard Lead"
DOMAIN="gui/$(id -u)"
CN="Bytezard Lead Probe Signing"

say() { printf '%s\n' "$*"; }
fail() { say "$1: FAILED — $2"; }

target() {
  HOST="${1:-$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')}"
  PORT="${2:-80}"
}

write_scripts() {
  mkdir -p "$DIR"
  # 运行包的 Node 跑这个：连局域网、读 Chrome 的 DevToolsActivePort，写结果。连不上时 5 秒一次，最多 90 秒（系统要时间弹窗）。
  cat > "$DIR/probe.cjs" <<'EOF'
const net = require("node:net"), fs = require("node:fs"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const [name, out, host, port] = process.argv.slice(2);
const chrome = path.join(process.env.HOME, "Library/Application Support/Google/Chrome");
const chain = () => { const l = []; let pid = process.pid; for (let i = 0; i < 8 && pid > 1; i++) { try { const r = execFileSync("/bin/ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim(); const m = /^(\d+)\s+(.*)$/.exec(r); if (!m) break; l.push(`${pid} ${m[2]}`); pid = Number(m[1]); } catch { break; } } return l; };
const once = () => new Promise((res) => { const s = net.connect({ host, port: Number(port) }); const d = (c) => { s.destroy(); res(c); }; s.setTimeout(4000, () => d("TIMEOUT")); s.once("connect", () => d("CONNECTED")); s.once("error", (e) => d(e.code || String(e))); });
const tryFs = (fn) => { try { fn(); return "OK"; } catch (e) { return e.code || String(e); } };
(async () => { const tries = []; const end = Date.now() + 90000; for (;;) { const c = await once(); tries.push(c); if (c === "CONNECTED" || c === "ECONNREFUSED" || Date.now() > end) break; await new Promise((r) => setTimeout(r, 5000)); }
  fs.writeFileSync(out, JSON.stringify({ name, network: tries.at(-1), tries: tries.length, chromeDir: tryFs(() => fs.readdirSync(chrome)), devToolsActivePort: tryFs(() => fs.readFileSync(path.join(chrome, "DevToolsActivePort"))), execPath: process.execPath, chain: chain() }, null, 2)); })();
EOF
}

# 测试 App 的代码：只会注册、注销、查状态，结果写进文件，然后退出。
write_app_code() { # app label
  rm -rf "$1/Contents/Resources/app.asar" "$1/Contents/Resources/app.asar.unpacked" "$1/Contents/Resources/app"
  mkdir -p "$1/Contents/Resources/app"
  cat > "$1/Contents/Resources/app/package.json" <<'EOF'
{ "name": "bytezard-lead-probe", "main": "main.js" }
EOF
  cat > "$1/Contents/Resources/app/main.js" <<EOF
const { app } = require("electron");
const fs = require("node:fs");
const action = process.argv.find((a) => a.startsWith("--probe-action="))?.slice(15) || "status";
const out = process.argv.find((a) => a.startsWith("--probe-out="))?.slice(12);
const options = { type: "agentService", serviceName: "$2.plist" };
app.whenReady().then(() => {
  let error = null;
  try {
    if (action === "register") app.setLoginItemSettings({ ...options, openAtLogin: true });
    if (action === "unregister") app.setLoginItemSettings({ ...options, openAtLogin: false });
  } catch (e) { error = String(e); }
  const status = app.getLoginItemSettings(options).status;
  if (out) fs.writeFileSync(out, JSON.stringify({ action, status, error }));
  app.quit();
});
EOF
  # launchd 拉起的程序：App 的程序当 Node 用，拉起运行包的 Node 跑 probe.cjs（和改好的 agent-boot 一样的进程链）。
  cat > "$1/Contents/Resources/agent-probe.cjs" <<EOF
const { spawn } = require("node:child_process");
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(process.env.PROBE_NODE, [process.env.PROBE_SCRIPT, process.env.PROBE_NAME, process.env.PROBE_OUT, process.env.PROBE_HOST, process.env.PROBE_PORT], { env, stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
EOF
}

write_agent_plist() { # app label name
  mkdir -p "$1/Contents/Library/LaunchAgents"
  cat > "$1/Contents/Library/LaunchAgents/$2.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$2</string>
  <key>BundleProgram</key><string>Contents/MacOS/Bytezard Lead</string>
  <key>ProgramArguments</key>
  <array>
    <string>Bytezard Lead</string>
    <string>-e</string>
    <string>require(require('path').join(process.execPath,'..','..','Resources','agent-probe.cjs'))</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key><string>1</string>
    <key>PROBE_NODE</key><string>$NODE</string>
    <key>PROBE_SCRIPT</key><string>$DIR/probe.cjs</string>
    <key>PROBE_NAME</key><string>$3</string>
    <key>PROBE_OUT</key><string>$DIR/result-$3.json</string>
    <key>PROBE_HOST</key><string>$HOST</string>
    <key>PROBE_PORT</key><string>$PORT</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>$DIR/$3.log</string>
  <key>StandardErrorPath</key><string>$DIR/$3.log</string>
</dict>
</plist>
EOF
}

make_app() { # app bundle-id version name label
  rm -rf "$1"
  ditto --norsrc --noextattr --noqtn "$SRC_APP" "$1" || return 1
  xattr -cr "$1" 2>/dev/null || true
  P="$1/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string "$2" "$P" || return 1
  plutil -replace CFBundleName -string "Bytezard Lead Probe" "$P"
  plutil -replace CFBundleDisplayName -string "Bytezard Lead Probe" "$P" 2>/dev/null || true
  plutil -replace CFBundleVersion -string "$3" "$P"
  plutil -replace LSUIElement -bool true "$P"
  plutil -replace NSLocalNetworkUsageDescription -string "Probe for #541: commands that Bytezard Lead runs for you connect to devices on your local network." "$P"
  plutil -remove ElectronAsarIntegrity "$P" 2>/dev/null || true
  write_app_code "$1" "$5"
  write_agent_plist "$1" "$5" "$4"
}

make_cert() {
  KC="$DIR/probe.keychain-db"
  KCPW="$(openssl rand -hex 16)"
  security delete-keychain "$KC" 2>/dev/null || true
  W="$(mktemp -d)"
  printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=%s\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' "$CN" > "$W/c.cnf"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -config "$W/c.cnf" -keyout "$W/k.pem" -out "$W/c.pem" 2>/dev/null || { rm -rf "$W"; return 1; }
  openssl pkcs12 -export -inkey "$W/k.pem" -in "$W/c.pem" -out "$W/c.p12" -passout pass:probe 2>/dev/null || { rm -rf "$W"; return 1; }
  security create-keychain -p "$KCPW" "$KC" && security set-keychain-settings "$KC" && security unlock-keychain -p "$KCPW" "$KC" \
    && security import "$W/c.p12" -k "$KC" -P probe -T /usr/bin/codesign >/dev/null \
    && security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KCPW" "$KC" >/dev/null
  rc=$?
  rm -rf "$W"
  [ $rc -eq 0 ] || return 1
  HASH="$(security find-identity -p codesigning "$KC" | awk '/\)/{print $2; exit}')"
  [ -n "$HASH" ]
}

sign() { # app identity(- or hash)
  if [ "$2" = "-" ]; then out="$(codesign --force --deep --sign - "$1" 2>&1)"
  else out="$(codesign --force --deep --sign "$2" --keychain "$KC" "$1" 2>&1)"; fi
  [ $? -eq 0 ] || { say "$out" | tail -3 | sed 's/^/    /'; return 1; }
  codesign --verify --deep --strict "$1" 2>&1 | sed 's/^/    verify: /'
  say "    $(codesign -d -r- "$1" 2>&1 | grep designated)"
  say "    cdhash $(codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p')"
}

app_action() { # app action → prints status
  f="$DIR/action.json"; rm -f "$f"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$1" 2>/dev/null || true
  open -W -n "$1" --args "--probe-action=$2" "--probe-out=$f" 2>&1 | sed 's/^/    open: /'
  if [ -f "$f" ]; then cat "$f"; echo; else say "    (no answer from the probe App)"; fi
}

wait_result() { # name
  i=0
  while [ ! -f "$DIR/result-$1.json" ] && [ $i -lt 130 ]; do sleep 1; i=$((i + 1)); done
  if [ -f "$DIR/result-$1.json" ]; then
    "$NODE" -e 'const r=require(process.argv[1]);console.log(`  ${r.name}: network=${r.network} (${r.tries} tries) chromeDir=${r.chromeDir} DevToolsActivePort=${r.devToolsActivePort}`);console.log(`  chain: ${r.chain.join(" <- ")}`)' "$DIR/result-$1.json"
  else
    say "  $1: no result after 130 s"; [ -f "$DIR/$1.log" ] && tail -5 "$DIR/$1.log" | sed 's/^/    /'
  fi
}

variant() { # name bundle-id version identity label
  say "== $1"
  rm -f "$DIR/result-$1.json"
  APP="$DIR/$1/Bytezard Lead Probe.app"
  mkdir -p "$DIR/$1"
  make_app "$APP" "$2" "$3" "$1" "$5" || { fail "$1" "could not copy the App"; return; }
  sign "$APP" "$4" || { fail "$1" "codesign failed"; return; }
  say "  register:"; app_action "$APP" register
  say "  status:"; app_action "$APP" status
  wait_result "$1"
  say "  launchctl: $(launchctl print "$DOMAIN/$5" 2>&1 | grep -E '^\s*(state|program|responsible)' | tr -s ' ' | tr '\n' ';')"
}

run_all() {
  target "$@"
  [ -d "$SRC_APP" ] || { say "$SRC_APP is missing."; exit 1; }
  NODE="$(realpath "$DATA_DIR/runtime/current/bin/lead-agent")"
  write_scripts
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  say "macOS $(sw_vers -productVersion) ($(sw_vers -buildVersion)); target $HOST:$PORT; runtime node $NODE"

  variant adhoc com.bytezard.plc.probeapp.adhoc 1 - com.bytezard.plc.probeapp.adhoc.agent
  say "  unregister:"; app_action "$DIR/adhoc/Bytezard Lead Probe.app" unregister

  if make_cert; then
    say "probe certificate $HASH (in a temporary keychain)"
    say "If macOS asks to find devices on your local network for Bytezard Lead Probe, click Allow."
    variant cert com.bytezard.plc.probeapp.cert 1 "$HASH" com.bytezard.plc.probeapp.cert.agent
    say "  unregister:"; app_action "$DIR/cert/Bytezard Lead Probe.app" unregister
    # 模拟 App 更新：版本号变了、重新签名（同一张证书），同一个位置，再注册。
    variant cert-update com.bytezard.plc.probeapp.cert 2 "$HASH" com.bytezard.plc.probeapp.cert.agent
    say "  unregister:"; app_action "$DIR/cert-update/Bytezard Lead Probe.app" unregister
  else
    fail cert "could not make the probe certificate"
  fi

  say ""
  say "== privacy log since $since"
  if log show --start "$since" --style compact \
      --predicate '(process == "tccd" OR process == "nehelper" OR process == "smd" OR process == "backgroundtaskmanagementd") AND (eventMessage CONTAINS[c] "probeapp" OR eventMessage CONTAINS[c] "Bytezard Lead Probe")' \
      > "$DIR/privacy.log" 2>&1; then
    grep -E 'AUTHREQ_ATTRIBUTION|AUTHREQ_RESULT|code requirement|prompt|allowed|denied|UUID|Populating|register|approval' "$DIR/privacy.log" \
      | sed -E 's/binary_path=[^,]*,//' | cut -c1-330 | tail -70
  else
    say "log show failed:"; tail -5 "$DIR/privacy.log"
  fi
  say "Full log: $DIR/privacy.log"
  say "Clean up with: sh scripts/desktop/probe-app-service.sh remove"
}

remove_all() {
  for name in adhoc cert cert-update; do
    APP="$DIR/$name/Bytezard Lead Probe.app"
    [ -d "$APP" ] && open -W -n "$APP" --args --probe-action=unregister 2>/dev/null
  done
  for id in com.bytezard.plc.probeapp.adhoc com.bytezard.plc.probeapp.cert; do tccutil reset All "$id" >/dev/null 2>&1 || true; done
  security delete-keychain "$DIR/probe.keychain-db" 2>/dev/null || true
  rm -rf "$DIR"
  say "Removed the probe Apps, their background items, the probe keychain and $DIR."
  say "Entries named Bytezard Lead Probe in Privacy & Security > Local Network: select and click - to remove them."
}

case "${1:-}" in
  run) shift; run_all "$@" ;;
  remove) remove_all ;;
  *) say "usage: sh scripts/desktop/probe-app-service.sh run [host] [port] | remove" >&2; exit 2 ;;
esac
