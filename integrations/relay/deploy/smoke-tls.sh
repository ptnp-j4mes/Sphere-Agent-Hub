#!/usr/bin/env bash
# Isolated TLS ingress and persistent enrollment/restart rehearsal.
# No public port, live state, DNS change or production certificate is used.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${RELAY_SMOKE_IMAGE:?Set the tested relay image tag}"
previous="${RELAY_ROLLBACK_IMAGE:-$image}"
nginx_image="${RELAY_NGINX_SMOKE_IMAGE:-nginx:1.27-alpine}"
tmp="$(mktemp -d)"
suffix="$(basename "$tmp" | tr -cd 'a-zA-Z0-9' | tr '[:upper:]' '[:lower:]')"
net="t3-p8-net-$suffix"
registry="t3-p8-registry-$suffix"
client="t3-p8-client-$suffix"
relay_id=""
proxy_id=""
cleanup(){
  if [[ -n "$proxy_id" ]]; then docker rm -f "$proxy_id" >/dev/null 2>&1 || true; fi
  if [[ -n "$relay_id" ]]; then docker rm -f "$relay_id" >/dev/null 2>&1 || true; fi
  docker volume rm "$registry" "$client" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj '/CN=mcp-dev.example.com' -addext 'subjectAltName=DNS:mcp-dev.example.com,DNS:access-dev.example.com' \
  -keyout "$tmp/privkey.pem" -out "$tmp/fullchain.pem" >/dev/null 2>&1
# Only the disposable proxy sees the temporary private key.
{
  printf 'events {}\nhttp {\n'
  sed -e 's@127\.0\.0\.1:44080@relay:44080@g' \
    -e 's@/etc/letsencrypt/live/mcp-dev.example.com/@/tls/@g' \
    -e 's@/etc/letsencrypt/live/access-dev.example.com/@/tls/@g' \
    "$root/deploy/nginx.conf.example" "$root/deploy/nginx.portal.conf.example"
  printf '\n}\n'
} > "$tmp/nginx.conf"
chmod 644 "$tmp/fullchain.pem" "$tmp/nginx.conf"
docker network create --internal "$net" >/dev/null
docker volume create "$registry" >/dev/null
docker volume create "$client" >/dev/null
start(){
  relay_id="$(docker run -d --network "$net" --network-alias relay \
    --read-only --tmpfs /tmp:rw,nosuid,noexec,size=16m --cap-drop ALL \
    --security-opt no-new-privileges --memory 256m --pids-limit 100 \
    -v "$registry:/app/state" -e RELAY_PUBLIC_HOST=mcp-dev.example.com \
    -e RELAY_MULTI_USER=1 -e RELAY_LISTEN=0.0.0.0 \
    -e RELAY_USER_PORTAL="${2:-0}" -e RELAY_USER_PORTAL_HOST=access-dev.example.com "$1")"
  for _ in $(seq 1 30); do
    if docker exec "$relay_id" node -e "fetch('http://127.0.0.1:44080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then break; fi
    sleep 1
  done
  docker exec "$relay_id" node -e "fetch('http://127.0.0.1:44080/healthz').then(r=>process.exit(r.ok?0:1))"
  proxy_id="$(docker run -d --network "$net" --network-alias mcp-dev.example.com --network-alias access-dev.example.com \
    -v "$tmp:/tls:ro" -v "$tmp/nginx.conf:/etc/nginx/nginx.conf:ro" \
    --entrypoint nginx "$nginx_image" -g 'daemon off;')"
  docker exec "$proxy_id" nginx -t
}
run_client(){
  docker run --rm -i --network "$net" --read-only --tmpfs /tmp:rw,nosuid,noexec,size=16m \
    --cap-drop ALL --security-opt no-new-privileges --memory 256m \
    -v "$client:/app/state" -v "$tmp/fullchain.pem:/fixture-cert.pem:ro" \
    -v "$root/device.mjs:/app/device.mjs:ro" \
    -v "$root/ops-public-probe.mjs:/app/ops-public-probe.mjs:ro" \
    -v "$root/deploy/tls-fixture.mjs:/app/tls-fixture.mjs:ro" \
    -e NODE_EXTRA_CA_CERTS=/fixture-cert.pem --entrypoint node "$image" /app/tls-fixture.mjs "$1"
}
start "$image" 1
# Exercise the new portal through actual verified TLS and the production
# Nginx route allowlist, without using production DNS or credentials.
docker run --rm -i --network "$net" --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 128m \
  -v "$tmp/fullchain.pem:/fixture-cert.pem:ro" \
  -e NODE_EXTRA_CA_CERTS=/fixture-cert.pem --entrypoint node "$image" --input-type=module - <<'NODE'
import assert from "node:assert/strict";
const portal = "https://access-dev.example.com";
const mcp = "https://mcp-dev.example.com";
const get = (url) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
const mcpRoot = await get(mcp + "/?next=https://untrusted.example");
assert.equal(mcpRoot.status, 303);
assert.equal(mcpRoot.headers.get("location"), portal + "/portal/login");
assert.equal(mcpRoot.headers.get("cache-control"), "no-store");
assert.equal(mcpRoot.headers.get("set-cookie"), null);
const root = await get(portal + "/");
assert.equal(root.status, 303);
assert.equal(root.headers.get("location"), "/portal");
const login = await get(portal + "/portal/login");
assert.equal(login.status, 200);
assert.match(await login.text(), /Sign in/);
assert.equal(login.headers.get("cache-control"), "no-store");
assert.equal((await get(portal + "/portal/api/me")).status, 401);
assert.equal((await get(portal + "/mcp")).status, 404);
assert.equal((await get(mcp + "/portal/login")).status, 404);
console.log("PASS: isolated access portal origin and HTTPS routes");
NODE
docker exec "$relay_id" node admin.mjs pair p8fixture | run_client pair
docker exec "$relay_id" node admin.mjs pair p8fixturev2 | run_client pair-v2
docker rm -f "$proxy_id" "$relay_id" >/dev/null
proxy_id=""; relay_id=""
start "$previous"
run_client resume </dev/null
if [[ "$previous" != "$image" ]]; then
  docker rm -f "$proxy_id" "$relay_id" >/dev/null
  proxy_id=""; relay_id=""
  start "$image"
fi
run_client resume-v2 </dev/null
echo "PASS: legacy and v2 HTTPS/WSS ingress, exact scopes and persisted enrollment after isolated image replacement"
