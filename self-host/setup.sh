#!/usr/bin/env bash
set -euo pipefail

# Automated setup script for self-hosting Afno Workspace E2EE SQLite Sync Backend.
# Usage: ./setup.sh [your-domain.example.com] [https://your-app-origin.example.com]

DOMAIN="${1:-localhost}"
APP_ORIGIN="${2:-https://${DOMAIN}}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "==> Checking prerequisites..."
if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed. Install Docker Engine first: https://docs.docker.com/engine/install/"
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Error: docker compose v2 plugin is required."
  exit 1
fi

gen_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  fi
}

if [[ ! -f .env ]]; then
  echo "==> Creating .env with fresh cryptographically random secrets..."
  SYNC_TOKEN="$(gen_secret)"
  TURN_SECRET="$(gen_secret)"
  cat > .env <<EOF
AFNO_SYNC_TOKEN=${SYNC_TOKEN}
AFNO_REQUIRE_AUTH=true
AFNO_DOMAIN=${DOMAIN}
APP_URL=${APP_ORIGIN}
TURN_STATIC_SECRET=${TURN_SECRET}
PORT=3000
AFNO_DATA_DIR=/data
AFNO_DB_PATH=/data/afno.sqlite
EOF
  chmod 600 .env
  echo "==> Generated .env (chmod 600). Save your AFNO_SYNC_TOKEN securely!"
  echo "    AFNO_SYNC_TOKEN=${SYNC_TOKEN}"
else
  echo "==> Existing .env detected; preserving secrets."
fi

echo "==> Building and starting Afno sync stack..."
docker compose up -d --build

echo "==> Waiting for SQLite health check..."
for i in $(seq 1 20); do
  if docker compose exec -T afno-sync curl -fsS http://127.0.0.1:3000/v1/health >/dev/null 2>&1; then
    echo "==> Healthy! Backend response:"
    docker compose exec -T afno-sync curl -fsS http://127.0.0.1:3000/v1/health
    echo ""
    echo "==> Done. Configure your Afno Workspace Settings -> Self-Hosted Sync Server:"
    echo "    URL: https://${DOMAIN}"
    echo "    Bearer Token: (value of AFNO_SYNC_TOKEN in .env)"
    exit 0
  fi
  sleep 2
done

echo "Warning: Health check did not pass within 40s. Check logs with: docker compose logs -f afno-sync"
exit 1
