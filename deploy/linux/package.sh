#!/bin/sh
# Run from the root of a clean checkout after npm ci, npm run build and npm run build:web.
set -eu
test -f apps/daemon/dist/supervisor.mjs
test -f apps/daemon/dist/web/index.html
export COPYFILE_DISABLE=1
if [ "$(uname)" = Darwin ]; then set -- "$1" --no-xattrs --no-mac-metadata; fi
tar ${2:+"$2"} ${3:+"$3"} --exclude '*.map' --exclude node_modules -czf "$1" \
  package.json package-lock.json patches tsconfig*.json apps/*/package.json packages/*/package.json \
  apps/daemon/dist apps/cli/dist packages/*/src desktop/node-version \
  deploy/linux/README.zh-CN.md deploy/linux/Caddyfile.example deploy/linux/plc.service \
  deploy/linux/operator.mjs deploy/linux/state.mjs deploy/linux/memory.mjs deploy/linux/memory-smoke.mjs \
  deploy/linux/pi-segment.mjs deploy/linux/pi-smoke.mjs deploy/linux/pi-agent.mjs \
  deploy/linux/review.mjs deploy/linux/worker-files.mjs \
  deploy/linux/agent.mjs deploy/linux/fleet-init.mjs deploy/linux/plc-worker.service \
  deploy/linux/smoke.mjs deploy/linux/worker-init.mjs deploy/linux/worker.mjs deploy/linux/workspace.mjs
