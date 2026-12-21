#!/usr/bin/env bash
# Update primetime to the code now in this folder: back up, rebuild, restart. Data and settings are kept.
# Usage (as root, from the deploy folder): bash update.sh
set -euo pipefail
cd "$(dirname "$0")"
[ "$(id -u)" -eq 0 ] || { echo "Run this as root (or with sudo)." >&2; exit 1; }

RUNNING="$(docker compose ps --status running --services 2>/dev/null || true)"
if grep -qx primetime <<< "${RUNNING}"; then
  echo "Backing up before the update"
  docker compose exec -T primetime primetime backup --dir /backups --keep 14 --media
fi
docker compose up -d --build
docker image prune -f >/dev/null
sleep 5
docker compose exec -T primetime primetime doctor
