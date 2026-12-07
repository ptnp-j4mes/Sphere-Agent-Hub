#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
desktop="$root/../desktop-commander"
runtime="$HOME/.local/share/t3-agent-hub-relay"
bin="$HOME/.local/bin"
command -v node >/dev/null
command -v npm >/dev/null
test -f "$desktop/t3-hub.py"
umask 077
mkdir -p "$runtime" "$bin"
for name in package.json package-lock.json protocol.mjs registry.mjs registry-sqlite.mjs relay.mjs device.mjs relay-fixture.mjs; do
  install -m 644 "$root/$name" "$runtime/$name"
done
(cd "$runtime" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
for name in t3_hub_ngrok.py t3_hub_ngrok_test.py t3_hub_relay.py t3_hub_relay_test.py; do
  install -m 644 "$desktop/$name" "$bin/$name"
done
install -m 755 "$desktop/t3-hub.py" "$bin/t3-hub"
echo "Installed t3-hub remote. Pair only after Dev relay is deployed."
