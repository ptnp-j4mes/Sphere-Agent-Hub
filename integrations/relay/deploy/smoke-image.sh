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
  -e RELAY_MULTI_USER=1 -e RELAY_USER_PORTAL=1 -e RELAY_CENTRAL_MCP=1 \
  -e RELAY_USER_PORTAL_HOST=ci-access.example.com \
  -e RELAY_LISTEN=0.0.0.0 -e RELAY_MONITOR_PORT=44081 \
  "$image")"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
for attempt in $(seq 1 30); do
  if docker exec "$container" node -e "fetch('http://127.0.0.1:44080/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    docker exec "$container" node -e "require('node:http').get({hostname:'127.0.0.1',port:44080,path:'/readyz',headers:{host:'ci-relay.example.com'}},r=>{console.log('readyz:',r.statusCode);r.resume();process.exitCode=r.statusCode===503?0:1}).on('error',()=>{process.exitCode=1})"
    docker exec "$container" node -e "require('node:http').get({hostname:'127.0.0.1',port:44080,path:'/mcp',headers:{host:'ci-relay.example.com'}},r=>{r.resume();process.exitCode=r.statusCode===401&&r.headers['www-authenticate']?.includes('/.well-known/oauth-protected-resource/mcp')?0:1}).on('error',()=>{process.exitCode=1})"
    docker exec "$container" node -e "require('node:http').get({hostname:'127.0.0.1',port:44080,path:'/.well-known/oauth-protected-resource/mcp',headers:{host:'ci-relay.example.com'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{process.exitCode=r.statusCode===200&&JSON.parse(b).resource==='https://ci-relay.example.com/mcp'?0:1})}).on('error',()=>{process.exitCode=1})"
    sample="$(docker exec "$container" node ops-check.mjs --expected-devices 0)"
    printf '%s\n' "$sample" | docker exec -i "$container" node ops-check.mjs --expected-devices 0 --previous -
    docker exec "$container" node registry-recovery.mjs backup /app/state /tmp/registry-backup
    docker exec "$container" node registry-recovery.mjs verify /tmp/registry-backup
    docker exec "$container" node registry-recovery.mjs restore-reenroll /tmp/registry-backup /tmp/restored-registry
    if docker exec "$container" node ops-check.mjs --expected-devices 1; then
      echo 'Expected the offline-device alert to fail the check' >&2
      exit 1
    else
      [[ "$?" == 2 ]]
    fi
    echo 'PASS: isolated multi-user relay image is healthy and correctly not ready before device enrollment'
    exit 0
  fi
  sleep 1
done
docker logs --tail 40 "$container" || true
exit 1
