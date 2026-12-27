/**
 * @file selfHost.ts
 * @description Generates ready-to-deploy self-hosting configuration files
 * (docker-compose.yml with PocketBase + Coturn + Caddy, and Caddyfile with
 * strict CSP headers) for Phase 4 optional self-hosting on any $5 VPS.
 */

export function generateDockerCompose(domain = 'workspace.example.com'): string {
  return `# nWokspace Self-Hosted Stack (PWA + PocketBase Relay + Coturn TURN + Caddy TLS)
# Deploy with: docker compose up -d
services:
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      - DOMAIN=${domain}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./dist:/srv/nwokspace:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - pocketbase

  pocketbase:
    image: ghcr.io/muchobien/pocketbase:latest
    restart: unless-stopped
    command: ["serve", "--http=0.0.0.0:8090"]
    volumes:
      - pb_data:/pb_data

  coturn:
    image: coturn/coturn:latest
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
  caddy_data:
  caddy_config:
  pb_data:
`;
}

export function generateCaddyfile(domain = 'workspace.example.com'): string {
  return `${domain} {
  encode zstd gzip

  header {
    Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"
    X-Content-Type-Options "nosniff"
    Referrer-Policy "no-referrer"
    Permissions-Policy "camera=(), microphone=(), geolocation=()"
    Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' wss: https:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  }

  handle /api/* {
    reverse_proxy pocketbase:8090
  }

  handle {
    root * /srv/nwokspace
    try_files {path} /index.html
    file_server
  }
}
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
