#!/bin/zsh
# start-daemon.sh <group> <worktree> <port> <stable-mode>: runs one isolated dev daemon in the foreground.
# Env: KEEP (pi compaction.keepRecentTokens), VP (provider base URL, default VibeProxy on 8317). SOL_PI = SoL-Pi checkout.
G=$1; W=$2; PORT=$3; MODE=$4
CB=$TMPDIR/cb; D=$CB/d$G; H=$CB/home-$G
mkdir -p $D/agent $H; [ -n "$KEEP" ] && echo "{\"compaction\":{\"keepRecentTokens\":$KEEP}}" > $D/agent/settings.json
cat > $D/config.json <<JSON
{"lead":{"providers":{"vibeproxy":{"baseUrl":"${VP:-http://127.0.0.1:8317/v1}","api":"openai-completions","apiKey":{"value":"local-proxy"},"discover":true}},"models":["vibeproxy/gemini-3.8-flash-high(high)"]}}
JSON
NODEBIN=$HOME/.nvm/versions/node/v24.22.1/bin
cd $W
exec /usr/bin/env -i HOME=$H USER=$USER TMPDIR=$TMPDIR LANG=en_US.UTF-8 PATH=$NODEBIN:/usr/bin:/bin:/usr/sbin:/sbin \
  NODE_OPTIONS=--import=file://$CB/bin/shim.mjs PLC_DEV=1 PLC_DATA_DIR=$D PLC_GATEWAY_PORT=$PORT \
  PLC_SOL_PI_ENTRY=${SOL_PI:-$CB/sol-pi}/src/sol-pi/index.ts PLC_SOL_PI_STABLE_PREFIX=$MODE \
  PLC_LEAD_IDLE_COMPACT_RATIO=0.02 PLC_LEAD_IDLE_PROMOTE_RATIO=0.99 PLC_LEAD_IDLE_GRACE_MS=45000 \
  $NODEBIN/node --import tsx --import file://$CB/bin/shim.mjs $W/apps/daemon/src/main.ts > $CB/daemon-$G.log 2>&1
