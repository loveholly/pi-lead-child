#!/bin/zsh
# run-group.sh <group> <worktree> <daemon-port> <tap-port> <stable-mode>
# Runs one whole group in the foreground: tap, an isolated dev daemon, the driver, then stops both and keeps the
# logs. The sandbox does not let a later command signal these processes, so one command owns them from start to end.
# Env: KEEP (pi compaction.keepRecentTokens, default 4000), MODEL (default deepseek-v4.1-flash), PCK (false turns
#      prompt_cache_key off for the provider),
#      UPSTREAM (required: the gateway origin, without /v1), KEY_ENV (name of the variable that holds the key,
#      read by the tap only), SOL_PI (SoL-Pi checkout).
G=$1; W=$2; PORT=$3; TAP=$4; MODE=$5
HERE=${0:A:h}
CB=$TMPDIR/cb; D=$CB/d$G; H=$CB/home-$G; WORK=$CB/work-$G; OUT=$CB/out-$G
MODEL=${MODEL:-deepseek-v4.1-flash}
NODEBIN=$HOME/.nvm/versions/node/v24.22.1/bin
rm -rf $D $H $WORK $OUT; mkdir -p $D/agent $H $WORK $OUT $CB/bin
cp $HERE/shim.mjs $CB/bin/shim.mjs
echo "{\"compaction\":{\"keepRecentTokens\":${KEEP:-4000}}}" > $D/agent/settings.json
PCKJSON=""; [ -n "$PCK" ] && PCKJSON=",\"promptCacheKey\":$PCK"
# The daemon talks to the local tap; the tap adds the real key. The placeholder below is not a credential.
cat > $D/config.json <<JSON
{"lead":{"providers":{"amgw":{"baseUrl":"http://127.0.0.1:$TAP/v1","api":"openai-completions","apiKey":{"value":"set-by-tap"},"discover":false$PCKJSON,"models":[{"id":"$MODEL"}]}},"models":["amgw/$MODEL"]}}
JSON
python3 $HERE/gen.py $WORK/big1.log $G-1 240
python3 $HERE/gen.py $WORK/big2.log $G-2 240

NODE_USE_ENV_PROXY=1 $NODEBIN/node $HERE/tap.mjs $TAP $OUT ${UPSTREAM:?set UPSTREAM to the gateway origin} > $OUT/tap.out 2>&1 &
TAPPID=$!
( cd $W && exec /usr/bin/env -i HOME=$H USER=$USER TMPDIR=$TMPDIR LANG=en_US.UTF-8 PATH=$NODEBIN:/usr/bin:/bin:/usr/sbin:/sbin \
  NODE_OPTIONS=--import=file://$CB/bin/shim.mjs PLC_DEV=1 PLC_DATA_DIR=$D PLC_GATEWAY_PORT=$PORT \
  PLC_SOL_PI_ENTRY=${SOL_PI:-$CB/sol-pi}/src/sol-pi/index.ts PLC_SOL_PI_STABLE_PREFIX=$MODE \
  PLC_LEAD_IDLE_COMPACT_RATIO=0.02 PLC_LEAD_IDLE_PROMOTE_RATIO=0.99 PLC_LEAD_IDLE_GRACE_MS=45000 \
  $NODEBIN/node --import tsx --import file://$CB/bin/shim.mjs $W/apps/daemon/src/main.ts > $OUT/daemon.log 2>&1 ) &
DPID=$!
cleanup() {
  pkill -TERM -P $DPID 2>/dev/null; kill -TERM $DPID $TAPPID 2>/dev/null; sleep 3
  pkill -KILL -P $DPID 2>/dev/null; kill -KILL $DPID $TAPPID 2>/dev/null
  # pgrep and ps cannot read the process list in this sandbox. The summary child exits on its own after the
  # compaction; the check below only confirms that nothing listens on this group's ports any more.
  for p in $PORT $TAP; do curl -s -m 2 -o /dev/null http://127.0.0.1:$p/ && echo "port $p still open"; done
}
trap cleanup EXIT INT TERM
for i in {1..120}; do curl -s -o /dev/null http://127.0.0.1:$PORT/ && break; sleep 1; done
sleep 5
PATH=$NODEBIN:$PATH node --import tsx $HERE/driver.mts $W $D $PORT $WORK main 2>&1 | tee $OUT/driver.log
cp -R $D/lead-sessions $OUT/ 2>/dev/null
python3 $HERE/usage.py $D > $OUT/usage.txt 2>&1
echo "group $G done"
