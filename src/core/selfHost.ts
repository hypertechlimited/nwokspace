/**
 * @file selfHost.ts
 * @description Generates ready-to-deploy self-hosting configuration files for
 * the zero-knowledge Afno Express + SQLite (WAL) + Bearer Token Auth + Caddy TLS
 * + optional Coturn TURN stack.
 */

export function generateDockerCompose(domain = 'sync.example.com'): string {
  return `# Afno Workspace Self-Hosted Stack (Express + SQLite WAL + Caddy TLS + optional Coturn TURN)
# Quick start: ./setup.sh ${domain}
# With TURN relay: docker compose --profile turn up -d --build

services:
  afno-sync:
    build: .
    container_name: afno-sync
    restart: unless-stopped
    env_file:
      - .env
    environment:
      - NODE_ENV=production
      - PORT=3000
      - AFNO_DATA_DIR=/data
      - AFNO_DB_PATH=/data/afno.sqlite
    volumes:
      - afno_data:/data
    expose:
      - "3000"
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3000/v1/health"]
      interval: 30s
      timeout: 5s
      retries: 3

  caddy:
    image: caddy:2-alpine
    container_name: afno-caddy
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      - AFNO_DOMAIN=${domain}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      afno-sync:
        condition: service_healthy

  coturn:
    image: coturn/coturn:4.6-alpine
    container_name: afno-coturn
    profiles: ["turn"]
    restart: unless-stopped
    network_mode: host
    command:
      - -n
      - --log-file=stdout
      - --listening-port=3478
      - --tls-listening-port=5349
      - --realm=${domain}
      - --use-auth-secret
      - --static-auth-secret=\${TURN_STATIC_SECRET}
      - --no-multicast-peers
      - --fingerprint

volumes:
  afno_data:
  caddy_data:
  caddy_config:
`;
}

export function generateCaddyfile(domain = 'sync.example.com'): string {
  return `${domain} {
  encode zstd gzip

  header {
    Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"
    X-Content-Type-Options "nosniff"
    Referrer-Policy "no-referrer"
    Permissions-Policy "geolocation=(self), camera=(self), microphone=(self)"
    Content-Security-Policy "default-src 'none'; frame-ancestors 'none'"
  }

  # WebSocket live delta sync & WebRTC signaling relay
  reverse_proxy /v1/ws afno-sync:3000

  # Zero-knowledge Express + SQLite API
  reverse_proxy /v1/* afno-sync:3000 {
    transport http {
      read_timeout 60s
      write_timeout 60s
    }
  }

  respond 404
}
`;
}

export function generateSelfHostEnvExample(domain = 'sync.example.com', appOrigin = 'https://workspace.example.com'): string {
  return `# Afno Workspace Self-Hosted Sync Server Environment
# Generate secrets securely via: openssl rand -hex 32
AFNO_SYNC_TOKEN=
AFNO_REQUIRE_AUTH=true
AFNO_DOMAIN=${domain}
APP_URL=${appOrigin}
TURN_STATIC_SECRET=
PORT=3000
AFNO_DATA_DIR=/data
AFNO_DB_PATH=/data/afno.sqlite
`;
}

export function generateSetupScript(domain = 'sync.example.com'): string {
  return `#!/usr/bin/env bash
set -euo pipefail
DOMAIN="\${1:-${domain}}"
APP_ORIGIN="\${2:-https://\${DOMAIN}}"
if [[ ! -f .env ]]; then
  SYNC_TOKEN="$(openssl rand -hex 32)"
  TURN_SECRET="$(openssl rand -hex 32)"
  cat > .env <<EOF
AFNO_SYNC_TOKEN=\${SYNC_TOKEN}
AFNO_REQUIRE_AUTH=true
AFNO_DOMAIN=\${DOMAIN}
APP_URL=\${APP_ORIGIN}
TURN_STATIC_SECRET=\${TURN_SECRET}
PORT=3000
AFNO_DATA_DIR=/data
AFNO_DB_PATH=/data/afno.sqlite
EOF
  chmod 600 .env
  echo "Generated .env with AFNO_SYNC_TOKEN=\${SYNC_TOKEN}"
fi
docker compose up -d --build
echo "Health check: docker compose exec afno-sync curl -fsS http://127.0.0.1:3000/v1/health"
`;
}

export function generateDockerfile(): string {
  return `FROM node:22-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production PORT=3000 AFNO_DATA_DIR=/data AFNO_DB_PATH=/data/afno.sqlite
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD curl -fsS http://127.0.0.1:3000/v1/health || exit 1
CMD ["node", "server.mjs"]
`;
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
