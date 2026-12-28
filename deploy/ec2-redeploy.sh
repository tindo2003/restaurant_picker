#!/usr/bin/env bash
set -euo pipefail

cd /opt/dishmap
git pull --ff-only origin main
npm ci
npm run build
sudo systemctl restart dishmap
sudo systemctl status dishmap --no-pager
