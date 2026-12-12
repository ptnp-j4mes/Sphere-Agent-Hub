"""Run the local SAH server behind an authenticated self-hosted reverse relay."""
import getpass
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.request
import urllib.error

from t3_hub_ngrok import Gateway, domain_name, secure_save, PUBLIC_PORT, APPROVAL_PORT

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def relay_state(launcher):
    directory = launcher.HUB / "agent-hub" / "relay"
    launcher.private_dir(directory)
    return directory

def https_call(host, path, data=None):
    url = "https://" + host + path
    payload = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(url, data=payload,
        headers={"Accept":"application/json","Content-Type":"application/json"})
    with OPENER.open(req, timeout=8) as response:
        body = response.read(262145)
        if len(body)>262144:
            raise RuntimeError("Oversized relay response")
        return json.loads(body)

def pair(launcher, host=None):
    if not sys.stdin.isatty():
        raise RuntimeError("Pair in your local interactive Terminal")
    directory = relay_state(launcher)
    file = directory / "credential.json"
    if file.exists():
        raise RuntimeError("A device credential already exists. Revoke the old device on Dev and use relay-forget first.")
    host = domain_name(host or input("Dev MCP hostname (HTTPS): "), allow_custom=True)
    print("Pair only with your organization's trusted Dev relay:", "https://"+host)
    code = getpass.getpass("One-time device enrollment code (hidden): ").strip()
    if len(code)!=43 or not all(c.isascii() and (c.isalnum() or c in "-_") for c in code):
        raise RuntimeError("Invalid enrollment code")
    result = https_call(host,"/device/pair",{"code":code})
    if result.get("host")!=host or not isinstance(result.get("id"),str) or not isinstance(result.get("key"),str) or len(result["key"])!=43:
        raise RuntimeError("Unexpected relay credential")
    secure_save(file,result)
    print("Device paired. Credential stored locally with private permissions.")

def run(launcher, host=None):
    if not sys.stdin.isatty():
        raise RuntimeError("Run this in your local interactive Terminal")
    directory = relay_state(launcher)
    file = directory / "credential.json"
    if not file.exists():
        pair(launcher,host)
    credential = json.loads(launcher.private_read(file))
    configured = domain_name(credential["host"],allow_custom=True)
    if host and domain_name(host,allow_custom=True)!=configured:
        raise RuntimeError("Hostname differs from the enrolled relay")
    runtime = launcher.HOME / ".local/share/t3-agent-hub-relay"
    entry = runtime / "device.mjs"
    node = shutil.which("node")
    if not node or not entry.is_file():
        raise RuntimeError("Install the local relay runtime before starting")
    print("MCP URL: https://"+configured+"/mcp")
    print("Only the existing SAH OAuth/MCP gateway will be exposed.")
    if input("Type start to connect this Mac to the Dev relay: ").strip()!="start":
        return
    launcher.check_port(PUBLIC_PORT)
    launcher.check_port(APPROVAL_PORT)
    server = gateway = agent = None
    try:
        server = launcher.start_server()
        gateway = Gateway(configured,directory,allow_custom_domain=True)
        gateway.start()
        # Keep the normal local SAH OAuth approval screen on loopback.
        env = dict(os.environ)
        for key in list(env):
            if key in ("NODE_OPTIONS","NODE_EXTRA_CA_CERTS","NODE_TLS_REJECT_UNAUTHORIZED","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"):
                env.pop(key,None)
        agent = subprocess.Popen([node,str(entry),str(file),str(PUBLIC_PORT)],env=env,start_new_session=True)
        ready = False
        for _ in range(30):
            if server.poll() is not None or agent.poll() is not None:
                raise RuntimeError("Server or Device Agent stopped")
            try:
                meta = https_call(configured,"/.well-known/oauth-authorization-server")
                ready = meta.get("issuer") == "https://"+configured
            except (OSError,ValueError,urllib.error.URLError):
                pass
            if ready:
                break
            time.sleep(1)
        if not ready:
            raise RuntimeError("Dev relay not ready; check HTTPS, enrollment and Nginx")
        print("\nSphere Agent Hub remote gateway READY: https://"+configured+"/mcp",flush=True)
        print("Keep this terminal open. Ctrl+C stops the agent and local server.",flush=True)
        print("When ChatGPT requests OAuth approval, continue on this Mac and run t3-hub pairing in a second Terminal.",flush=True)
        while server.poll() is None and agent.poll() is None:
            time.sleep(1)
        raise RuntimeError("Server or Device Agent stopped")
    finally:
        launcher.stop(agent)
        if gateway:
            gateway.close()
        launcher.stop(server)

def status(launcher):
    path = launcher.HUB / "agent-hub" / "relay" / "credential.json"
    if not path.exists():
        print("Dev relay: not paired")
        return
    d = json.loads(launcher.private_read(path))
    print("Dev relay configured: https://"+domain_name(d["host"],allow_custom=True)+"/mcp")
    print("Check READY in the remote terminal; configuration alone does not indicate online status.")

def forget(launcher):
    if not sys.stdin.isatty():
        raise RuntimeError("Use your local interactive Terminal")
    path = launcher.HUB / "agent-hub" / "relay" / "credential.json"
    if not path.exists():
        print("No relay credential")
        return
    print("Revoke this device on the Dev server first. This removes only its local credential.")
    if input("Type forget to remove the local credential: ").strip()=="forget":
        path.unlink()
        print("Local device credential removed.")
