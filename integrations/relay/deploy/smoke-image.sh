#!/usr/bin/env bash
# Isolated image validation. Never touches live Compose projects or relay state.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${RELAY_SMOKE_IMAGE:-t3-agent-hub-relay:ci-smoke}"
docker build --tag "$image" "$root"
container="$(docker run -d --rm \
  --read-only --tmpfs /tmp:rw,nosuid,noexec,size=16m \
  --tmpfs /app/state:rw,nosuid,noexec,uid=1000,gid=1000,mode=0700 \
  --cap-drop ALL --security-opt no-new-privileges \
  -e RELAY_PUBLIC_HOST=ci-relay.example.com \
  -e RELAY_MULTI_USER=1 -e RELAY_LISTEN=0.0.0.0 \
  "$image")"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
for attempt in $(seq 1 30); do
  if docker exec "$container" node -e "fetch('http://127.0.0.1:44080/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    docker exec "$container" node -e "require('node:http').get({hostname:'127.0.0.1',port:44080,path:'/readyz',headers:{host:'ci-relay.example.com'}},r=>{console.log('readyz:',r.statusCode);r.resume();process.exitCode=r.statusCode===503?0:1}).on('error',()=>{process.exitCode=1})"
    echo 'PASS: isolated multi-user relay image is healthy and correctly not ready before device enrollment'
    exit 0
  fi
  sleep 1
done
docker logs --tail 40 "$container" || true
exit 1
