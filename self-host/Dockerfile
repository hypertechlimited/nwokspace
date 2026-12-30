# Reviewed multi-stage Dockerfile for the authoritative Afno Workspace Express + SQLite backend.
# Build context is the repository root (see self-host/docker-compose.yml).
# Pin base image digest before production release (see docs/STABILIZATION_DECISIONS.md).

FROM node:22-bookworm-slim AS build
WORKDIR /app

# Build tools only in the builder stage for better-sqlite3 native compilation if needed
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build && npm run build:server

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    AFNO_DATA_DIR=/data \
    AFNO_DB_PATH=/data/afno.sqlite \
    AFNO_REQUIRE_AUTH=true \
    AFNO_SQLITE_SYNC=FULL

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server

RUN mkdir -p /data/blobs && chown -R node:node /data /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/v1/health || exit 1

CMD ["node", "dist-server/server.mjs"]
