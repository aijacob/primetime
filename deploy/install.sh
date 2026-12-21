#!/usr/bin/env bash
# primetime server install for Ubuntu 22.04/24.04 or Debian 12 (Hostinger VPS, Hetzner, DigitalOcean...).
# Run from the deploy folder as root:  bash install.sh
# Safe to run again: it keeps your settings, data and certificates.
set -euo pipefail
cd "$(dirname "$0")"
DEPLOY_DIR="$(pwd)"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die()  { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run this as root (or with sudo)."
[ -f ../Dockerfile ] || die "Run this from the deploy folder inside the unzipped primetime folder."

# 1. Docker
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl >/dev/null
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true

# 2. Settings
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  read -rp "Address for primetime [primetime.oldport.ae]: " DOMAIN
  DOMAIN="${DOMAIN:-primetime.oldport.ae}"
  read -rp "Email for HTTPS certificate notices [aijacob@oldport.ae]: " MAIL
  MAIL="${MAIL:-aijacob@oldport.ae}"
  sed -i "s|^PRIMETIME_DOMAIN=.*|PRIMETIME_DOMAIN=${DOMAIN}|; s|^ACME_EMAIL=.*|ACME_EMAIL=${MAIL}|" .env
fi
set -a
# shellcheck disable=SC1091
. ./.env
set +a
[ -n "${PRIMETIME_DOMAIN:-}" ] || die "PRIMETIME_DOMAIN is empty in deploy/.env"
mkdir -p backups && chmod 700 backups

# 3. DNS must point here before Caddy can get a certificate
say "Checking that ${PRIMETIME_DOMAIN} points at this server"
MY_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
DNS_IPS="$(getent ahostsv4 "${PRIMETIME_DOMAIN}" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
if grep -q " ${MY_IP} " <<< " ${DNS_IPS} "; then
  echo "ok: ${PRIMETIME_DOMAIN} -> ${MY_IP}"
else
  warn "${PRIMETIME_DOMAIN} points to: ${DNS_IPS:-nothing}"
  warn "This server is: ${MY_IP}"
  warn "Set a single A record for ${PRIMETIME_DOMAIN} to ${MY_IP} and remove any other A/AAAA/CNAME records for it."
  warn "Until then HTTPS can't be issued. primetime will still start and Caddy keeps retrying."
  read -rp "Continue anyway? [y/N] " go
  [ "${go:-n}" = "y" ] || [ "${go:-n}" = "Y" ] || exit 1
fi

# 4. Firewall: SSH, HTTP, HTTPS only
if command -v ufw >/dev/null 2>&1 || apt-get install -y -qq ufw >/dev/null 2>&1; then
  SSH_PORT="$(echo "${SSH_CONNECTION:-}" | awk '{print $4}')"
  ufw allow "${SSH_PORT:-22}/tcp" >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw --force enable >/dev/null
  echo "firewall: ports ${SSH_PORT:-22}, 80 and 443 open"
fi

# 5. Build and start
say "Building and starting primetime (the first build takes a few minutes)"
docker compose up -d --build

printf 'waiting for primetime'
for _ in $(seq 1 60); do
  if docker compose exec -T primetime node -e "fetch('http://127.0.0.1:4100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    echo ' ready'; break
  fi
  printf '.'; sleep 2
done

# 6. Owner account (only the first time)
DOCTOR="$(docker compose exec -T primetime primetime doctor 2>/dev/null || true)"
if grep -q 'none yet' <<< "${DOCTOR}"; then
  say "Create your owner account"
  read -rp "Your email (sign-in name) [aijacob@oldport.ae]: " OWNER
  OWNER="${OWNER:-aijacob@oldport.ae}"
  read -rp "Your name [Athul Iyju Jacob]: " OWNER_NAME
  OWNER_NAME="${OWNER_NAME:-Athul Iyju Jacob}"
  read -rp "Brand name [Old Port]: " BRAND
  BRAND="${BRAND:-Old Port}"
  docker compose exec primetime primetime init --email "${OWNER}" --name "${OWNER_NAME}" --tz "${PRIMETIME_TZ:-Asia/Dubai}" --brand "${BRAND}"
fi

# 7. Nightly backups at 03:15 server time, keeping 14
cat > /etc/cron.d/primetime-backup <<EOF
# primetime: nightly copy of the database and its key into ${DEPLOY_DIR}/backups
15 3 * * * root cd ${DEPLOY_DIR} && docker compose exec -T primetime primetime backup --dir /backups --keep 14 >> /var/log/primetime-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/primetime-backup
docker compose exec -T primetime primetime backup --dir /backups --keep 14 >/dev/null && echo "first backup written to ${DEPLOY_DIR}/backups"

# 8. Check from outside
say "Checking https://${PRIMETIME_DOMAIN}"
ok=""
for _ in $(seq 1 30); do
  if curl -fsS --max-time 8 "https://${PRIMETIME_DOMAIN}/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 4
done
if [ -n "$ok" ]; then
  say "primetime is live at https://${PRIMETIME_DOMAIN}"
  echo "Sign in, then turn on two-step sign-in under Your account."
else
  warn "HTTPS isn't answering yet. Usually DNS is still pointing elsewhere."
  warn "Check: docker compose logs caddy --tail 50"
fi
echo
echo "Useful commands (run in ${DEPLOY_DIR}):"
echo "  docker compose logs -f primetime     live log"
echo "  docker compose exec primetime primetime doctor"
echo "  bash update.sh                       after uploading a new version"
