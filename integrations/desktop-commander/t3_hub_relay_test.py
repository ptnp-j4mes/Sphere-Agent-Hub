"""Native SAH OAuth and MCP smoke test through the real reverse relay."""
import os
from pathlib import Path
import select
import shutil
import subprocess

def start_fixture(launcher, domain, home, gateway_port):
    runtime = Path(__file__).resolve().parent.parent / "relay"
    if not (runtime/"relay-fixture.mjs").exists():
        runtime = launcher.HOME / ".local/share/t3-agent-hub-relay"
    state = home / "relay-state"
    state.mkdir(mode=0o700)
    node=shutil.which("node")
    if not node:
        raise RuntimeError("Node.js required")
    proc=subprocess.Popen([node,str(runtime/"relay-fixture.mjs"),domain,str(state),str(gateway_port)],
        stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,start_new_session=True)
    try:
        if not select.select([proc.stdout],[],[],10)[0]:
            raise RuntimeError("Relay fixture did not become ready")
        line=proc.stdout.readline().strip().split()
        if len(line)!=2 or line[0]!="READY":
            raise RuntimeError("Relay fixture failed")
        return proc,int(line[1])
    except BaseException:
        launcher.stop(proc)
        raise

def run(launcher):
    from t3_hub_ngrok_test import run as oauth_test
    oauth_test(launcher,via_relay=True)
