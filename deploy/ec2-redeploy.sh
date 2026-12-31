#!/usr/bin/env bash
set -euo pipefail

cd /opt/dishmap
git pull --ff-only origin main
npm ci
npm run build
sudo systemctl restart dishmap
sudo systemctl status dishmap --no-pager

echo "Waiting for DishMap local health endpoint..."
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "Running post-deploy canary smoke probe..."
node /opt/dishmap/server/dist/server/src/eval/canary.js --base-url http://127.0.0.1:3001
