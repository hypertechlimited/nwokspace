#!/usr/bin/env bash
# End-to-end Docker self-host smoke test for nWokspace / Afno Workspace.
# Proves: clean image build, operational /v1/health, fail-closed auth (401),
# authenticated blob/share/delta persistence, coordinated SQLite + blob backup,
# tampered-backup fail-closed verification, clean-host restore, and byte-identical reads.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/afno-selfhost-smoke.XXXXXX")"
CONTAINER_PRIMARY="afno-smoke-primary-$$"
CONTAINER_RESTORED="afno-smoke-restored-$$"
IMAGE_TAG="afno-sync:smoke-$$"
PORT_PRIMARY="${AFNO_SMOKE_PORT_PRIMARY:-18787}"
PORT_RESTORED="${AFNO_SMOKE_PORT_RESTORED:-18788}"

# Generate disposable 256-bit token (never printed)
SYNC_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
VAULT_ID="vault-smoke-01"
BLOB_ID="blob-smoke-01"
SHARE_ID="share-smoke-$(node -e "console.log(require('node:crypto').randomBytes(6).toString('hex'))")"
DELTA_ID="delta-smoke-01"

cleanup() {
  local rc=$?
  if [[ "$rc" -ne 0 ]]; then
    echo "=== Primary container logs ===" >&2
    docker logs "$CONTAINER_PRIMARY" >&2 2>&1 || true
    echo "=== Restored container logs ===" >&2
    docker logs "$CONTAINER_RESTORED" >&2 2>&1 || true
  fi
  docker rm -f "$CONTAINER_PRIMARY" "$CONTAINER_RESTORED" >/dev/null 2>&1 || true
  docker image rm -f "$IMAGE_TAG" >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR" >/dev/null 2>&1 || true
  exit "$rc"
}
trap cleanup EXIT

wait_for_health() {
  local url="$1"
  local tries=30
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "ERROR: timed out waiting for $url" >&2
  return 1
}

echo "==> [1/9] Validating self-host Compose configuration"
if docker compose version >/dev/null 2>&1; then
  docker compose --env-file "$ROOT_DIR/self-host/.env.example" -f "$ROOT_DIR/self-host/docker-compose.yml" config -q
elif command -v docker-compose >/dev/null 2>&1; then
  docker-compose --env-file "$ROOT_DIR/self-host/.env.example" -f "$ROOT_DIR/self-host/docker-compose.yml" config -q
else
  echo "WARNING: Docker Compose unavailable; skipping compose configuration validation" >&2
fi

echo "==> [2/9] Building production image ($IMAGE_TAG)"
docker build -f "$ROOT_DIR/self-host/Dockerfile" -t "$IMAGE_TAG" "$ROOT_DIR"

mkdir -p "$TMP_DIR/data/blobs" "$TMP_DIR/backup" "$TMP_DIR/backup-tampered" "$TMP_DIR/restored"
# Container runs as non-root `node` (uid 1000)
chmod -R 777 "$TMP_DIR/data" "$TMP_DIR/backup" "$TMP_DIR/backup-tampered" "$TMP_DIR/restored"

echo "==> [3/9] Starting primary self-host container on 127.0.0.1:$PORT_PRIMARY"
docker run -d --name "$CONTAINER_PRIMARY" \
  -p "127.0.0.1:${PORT_PRIMARY}:3000" \
  -e "NODE_ENV=production" \
  -e "PORT=3000" \
  -e "AFNO_DATA_DIR=/data" \
  -e "AFNO_DB_PATH=/data/afno.sqlite" \
  -e "AFNO_REQUIRE_AUTH=true" \
  -e "AFNO_SQLITE_SYNC=FULL" \
  -e "AFNO_SYNC_TOKEN=${SYNC_TOKEN}" \
  -v "$TMP_DIR/data:/data" \
  "$IMAGE_TAG" >/dev/null

wait_for_health "http://127.0.0.1:${PORT_PRIMARY}/v1/health"
HEALTH_JSON="$(curl -fsS "http://127.0.0.1:${PORT_PRIMARY}/v1/health")"
node -e '
  const h = JSON.parse(process.argv[1]);
  if (!h.ok || h.storage !== "sqlite" || h.authRequired !== true) {
    console.error("Unexpected health payload:", h);
    process.exit(1);
  }
  if ("zeroKnowledge" in h) {
    console.error("Health endpoint must not emit unproven zeroKnowledge boolean");
    process.exit(1);
  }
  console.log("health ok:", { service: h.service, storage: h.storage, authRequired: h.authRequired, sync: h.synchronousMode });
' "$HEALTH_JSON"

echo "==> [4/9] Verifying fail-closed authentication (401 without token)"
UNAUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT_PRIMARY}/v1/devices")"
if [[ "$UNAUTH_CODE" != "401" ]]; then
  echo "ERROR: expected 401 on unauthenticated /v1/devices, got $UNAUTH_CODE" >&2
  exit 1
fi
echo "unauthenticated rejected (401)"

echo "==> [5/9] Writing authenticated encrypted blob, share, and sync delta"
BLOB_DATA_B64="$(node -e "console.log(Buffer.from('afno-smoke-encrypted-blob-payload-v1').toString('base64'))")"
BLOB_SHA256="$(node -e "console.log(require('node:crypto').createHash('sha256').update(Buffer.from(process.argv[1],'base64')).digest('hex'))" "$BLOB_DATA_B64")"
IV_B64="$(node -e "console.log(require('node:crypto').randomBytes(12).toString('base64'))")"
CT_B64="$(node -e "console.log(Buffer.from('afno-smoke-ciphertext-payload').toString('base64'))")"

curl -fsS -X PUT "http://127.0.0.1:${PORT_PRIMARY}/v1/blobs/${VAULT_ID}/${BLOB_ID}" \
  -H "Authorization: Bearer ${SYNC_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"dataB64\":\"${BLOB_DATA_B64}\",\"sha256\":\"${BLOB_SHA256}\"}" >/dev/null

curl -fsS -X POST "http://127.0.0.1:${PORT_PRIMARY}/v1/shares" \
  -H "Authorization: Bearer ${SYNC_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"id\":\"${SHARE_ID}\",\"resourceKind\":\"doc\",\"ivB64\":\"${IV_B64}\",\"ciphertextB64\":\"${CT_B64}\"}" >/dev/null

curl -fsS -X POST "http://127.0.0.1:${PORT_PRIMARY}/v1/sync/${VAULT_ID}/deltas" \
  -H "Authorization: Bearer ${SYNC_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"deltas\":[{\"id\":\"${DELTA_ID}\",\"kind\":\"doc\",\"deviceId\":\"smoke-dev\",\"ivB64\":\"${IV_B64}\",\"ciphertextB64\":\"${CT_B64}\",\"updatedAt\":$(date +%s000)}]}" >/dev/null

echo "==> [6/9] Creating coordinated SQLite + blob backup"
docker stop "$CONTAINER_PRIMARY" >/dev/null
# Ensure host runner can read SQLite WAL and blobs created by container uid 1000 (`node`)
docker run --rm --user 0:0 -v "$TMP_DIR:/work" "$IMAGE_TAG" chmod -R a+rwX /work/data >/dev/null
(
  cd "$ROOT_DIR"
  AFNO_DATA_DIR="$TMP_DIR/data" AFNO_DB_PATH="$TMP_DIR/data/afno.sqlite" \
    npx tsx scripts/backup.ts --output "$TMP_DIR/backup/gen-01" >/dev/null
)

echo "==> [7/9] Tampered backup test (missing blob must fail closed)"
cp -a "$TMP_DIR/backup/gen-01/." "$TMP_DIR/backup-tampered/gen-01/"
find "$TMP_DIR/backup-tampered/gen-01/blobs" -type f -delete
if (cd "$ROOT_DIR" && npx tsx scripts/restore-verify.ts "$TMP_DIR/backup-tampered/gen-01" >/dev/null 2>&1); then
  echo "ERROR: tampered backup unexpectedly passed restore:verify" >&2
  exit 1
fi
echo "tampered backup rejected (nonzero exit)"

echo "==> [8/9] Verifying clean restore into disposable directory"
(
  cd "$ROOT_DIR"
  npx tsx scripts/restore-verify.ts "$TMP_DIR/backup/gen-01" --restore-to "$TMP_DIR/restored" >/dev/null
)
docker run --rm --user 0:0 -v "$TMP_DIR:/work" "$IMAGE_TAG" chown -R 1000:1000 /work/restored >/dev/null

echo "==> [9/9] Booting fresh container on restored data and asserting byte-identical reads"
docker run -d --name "$CONTAINER_RESTORED" \
  -p "127.0.0.1:${PORT_RESTORED}:3000" \
  -e "NODE_ENV=production" \
  -e "PORT=3000" \
  -e "AFNO_DATA_DIR=/data" \
  -e "AFNO_DB_PATH=/data/afno.sqlite" \
  -e "AFNO_REQUIRE_AUTH=true" \
  -e "AFNO_SQLITE_SYNC=FULL" \
  -e "AFNO_SYNC_TOKEN=${SYNC_TOKEN}" \
  -v "$TMP_DIR/restored:/data" \
  "$IMAGE_TAG" >/dev/null

wait_for_health "http://127.0.0.1:${PORT_RESTORED}/v1/health"

RESTORED_BLOB="$(curl -fsS -H "Authorization: Bearer ${SYNC_TOKEN}" "http://127.0.0.1:${PORT_RESTORED}/v1/blobs/${VAULT_ID}/${BLOB_ID}")"
RESTORED_SHARE="$(curl -fsS "http://127.0.0.1:${PORT_RESTORED}/v1/shares/${SHARE_ID}")"
RESTORED_DELTAS="$(curl -fsS -H "Authorization: Bearer ${SYNC_TOKEN}" "http://127.0.0.1:${PORT_RESTORED}/v1/sync/${VAULT_ID}/deltas?since=0")"

node -e '
  const [blobRaw, expectedBlobB64, shareRaw, expectedCtB64, deltasRaw, expectedDeltaId] = process.argv.slice(1);
  const blob = JSON.parse(blobRaw);
  const share = JSON.parse(shareRaw);
  const deltas = JSON.parse(deltasRaw);

  if (blob.dataB64 !== expectedBlobB64) {
    console.error("Restored blob mismatch");
    process.exit(1);
  }
  if (share.ciphertextB64 !== expectedCtB64) {
    console.error("Restored share mismatch");
    process.exit(1);
  }
  const found = Array.isArray(deltas.deltas) && deltas.deltas.some((d) => d.id === expectedDeltaId && d.ciphertextB64 === expectedCtB64);
  if (!found) {
    console.error("Restored delta missing or mismatched:", deltas);
    process.exit(1);
  }
  console.log("restored blob/share/delta byte-identical");
' "$RESTORED_BLOB" "$BLOB_DATA_B64" "$RESTORED_SHARE" "$CT_B64" "$RESTORED_DELTAS" "$DELTA_ID"

echo "==> Self-host smoke test PASSED"
