"""Exercise DC CLI and direct MCP clients against an isolated, packaged T3 backend.
Test-only OAuth pairing/approval; never uses the live app's home or credentials.
"""
import importlib.util
import json
import os
from pathlib import Path
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import urllib.parse

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent / "desktop-commander"))
spec = importlib.util.spec_from_file_location("launcher", here.parent / "desktop-commander/t3-hub.py")
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)
from t3_hub_ngrok import pairing_command

if os.environ.get("T3_AGENT_HUB_TEST_APP"):
    launcher.APP = Path(os.environ["T3_AGENT_HUB_TEST_APP"]).resolve(strict=True)
    launcher.EXE = launcher.APP / "Contents/MacOS/T3 Agent Hub"
    launcher.ENTRY = launcher.APP / "Contents/Resources/app.asar/apps/server/dist/bin.mjs"
    launcher.RESOURCES = launcher.APP / "Contents/Resources/agent-hub"
old_env = launcher.cli_env

def fixture_env(home):
    env = old_env(home)
    env["T3_HARNESS_MODULE"] = str(launcher.RESOURCES / "harness/store.mjs")
    env["T3_HARNESS_STATE"] = str(home / "agent-hub/harness")
    return env

launcher.cli_env = fixture_env
node = shutil.which("node")
assert node and launcher.EXE.exists(), "Requires Node and a packaged T3 Agent Hub"

with tempfile.TemporaryDirectory(prefix="t3-dc-bridge-live-", dir="/private/tmp") as tmp:
    home = Path(tmp)
    bridge = home / "bridge"
    native = home / "native"
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    proc = launcher.start_server(home, port=port, quiet=True)
    try:
        for folder in (bridge, native):
            subprocess.run([node, "--input-type=module", "-e",
                "import {configure} from './state.mjs';await configure(process.argv[1],true,process.argv[2]);",
                str(folder), origin + "/mcp"], cwd=here, check=True, capture_output=True)
        def sign_in(folder):
            # Approve only this synthetic client with a fresh, scoped test pairing code.
            p = subprocess.Popen([node, str(here / "cli.mjs"), "--state-dir", str(folder), "login"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                assert select.select([p.stdout], [], [], 15)[0], "OAuth CLI startup timeout"
                p.stdout.readline()
                url = p.stdout.readline().strip()
                assert url.startswith(origin + "/oauth/mcp/authorize?")
                params = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
                code = json.loads(subprocess.run(pairing_command(home, launcher.EXE, launcher.ENTRY, launcher.cli_env(home)),
                    env=launcher.cli_env(home), capture_output=True, text=True, check=True).stdout)["credential"]
                approval = launcher.json_request(origin + "/oauth/mcp/decision", {
                    "authorization": params, "decision": {"_tag": "pairing-code", "access": "approval-required", "code": code}
                })
                cb = approval["redirectTo"]
                assert cb.startswith(params["redirect_uri"] + "?")
                launcher.request(cb)
                stdout, stderr = p.communicate(timeout=20)
                assert p.returncode == 0, "OAuth CLI did not complete"
                assert json.loads(stdout)["signedIn"]
            finally:
                if p.poll() is None:
                    p.terminate()
                    p.wait(timeout=5)
        sign_in(bridge)
        sign_in(native)
        rows = json.loads(subprocess.run([str(launcher.EXE), str(launcher.ENTRY), "auth", "session", "list",
            "--base-dir", str(home), "--json"], env=launcher.cli_env(home), capture_output=True, text=True, check=True).stdout)
        ids = [r["sessionId"] for r in rows if r.get("subject") == "mcp-client" and r.get("client", {}).get("label") == "T3 Desktop Commander Bridge"]
        assert len(ids) == 2 and len(set(ids)) == 2, "Expected independent OAuth sessions"
        # Match the synthetic session to the local credential via signed token payload.
        # Do not inspect any live user token or print the fixture credential.
        import base64
        def session(folder):
            token = json.loads((folder / "credential.json").read_text())["token"]
            payload = token.split(".")[0]
            claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
            matches = [i for i in ids if i in claims.values()]
            assert len(matches) == 1
            return matches[0]
        bridge_id, native_id = session(bridge), session(native)
        assert bridge_id != native_id
        def cli(folder, *args, success=True):
            p = subprocess.run([node, str(here / "cli.mjs"), "--state-dir", str(folder), *args],
                capture_output=True, text=True, timeout=40)
            assert (p.returncode == 0) == success, f"Unexpected CLI exit: {p.returncode}"
            return json.loads(p.stdout) if p.stdout.strip() else None
        catalog = cli(bridge, "tools", "list")
        names = {t["name"] for t in catalog["tools"]}
        assert {"t3_harness_list", "t3_dc_read_file", "t3_skills_list", "t3_hooks_status",
                "t3_task_create", "t3_agent_worktree_create", "t3_mcp_list_servers"} <= names
        assert cli(native, "tools", "list")["tools"]
        assert cli(bridge, "call", "t3_harness_list", "{}", success=False)["isError"]
        # Synthetic host-local grant: same journal boundary used by the real app.
        workspace = home / "workspace"
        workspace.mkdir()
        (workspace / "sample.txt").write_text("fixture")
        journal = home / "agent-hub/harness"
        journal.mkdir(mode=0o700, parents=True, exist_ok=True)
        config = journal / "config.json"
        def grant(owner):
            config.write_text(json.dumps({"root": str(workspace.resolve()), "provider": "mcp-driven",
                "model": "chatgpt-mcp", "profile": "fixture", "remoteSession": owner, "accessMode": "approval-required"}))
            config.chmod(0o600)
        grant(bridge_id)
        assert not cli(bridge, "call", "t3_harness_list", "{}").get("isError")
        request = cli(bridge, "call", "t3_harness_request", json.dumps({
            "kind": "analyze", "file": "sample.txt", "goal": "Inspect disposable fixture"
        }))
        queued = request.get("structuredContent") or json.loads(request["content"][0]["text"])
        assert queued["phase"] == "queued"
        jid = json.dumps({"id": queued["id"]})
        assert not cli(bridge, "call", "t3_harness_get", jid).get("isError")
        assert cli(native, "call", "t3_harness_list", "{}", success=False)["isError"]
        grant(native_id)
        assert not cli(native, "call", "t3_harness_list", "{}").get("isError")
        assert cli(native, "call", "t3_harness_get", jid, success=False)["isError"]
        assert cli(bridge, "call", "t3_harness_list", "{}", success=False)["isError"]
        assert (workspace / "sample.txt").read_text() == "fixture"
        print("PASS: real T3 OAuth PKCE, tool discovery, independent sessions, single grant isolation")
        subprocess.run([str(launcher.EXE), str(launcher.ENTRY), "auth", "session", "revoke",
            "--base-dir", str(home), bridge_id], env=launcher.cli_env(home), capture_output=True, text=True, check=True)
        cli(bridge, "tools", "list", success=False)
        assert cli(native, "tools", "list")["tools"]
        print("PASS: revoked bridge rejected; second client still works")
    finally:
        launcher.stop(proc)
