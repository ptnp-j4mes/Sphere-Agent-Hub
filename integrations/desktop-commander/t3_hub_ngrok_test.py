"""Exercise the real packaged backend over loopback; never opens ngrok."""
import base64
import hashlib
import http.client
import json
from pathlib import Path
import re
import secrets
import select
import shutil
import subprocess
import tempfile
import urllib.parse

from t3_hub_ngrok import Gateway, callback_ok, domain_name, pairing_command, META, REG, AUTH, TOKEN


def run(launcher, via_relay=False, native=False, harness=False, mcp_driven=False, agent_v2=False, scoped=False):
    domain = "hub-test.example.com" if via_relay or native else "hub-test.ngrok-free.app"
    origin = "https://" + domain
    scope = ""
    issuer = origin
    resource = origin + "/mcp"
    cb = "https://chatgpt.com/connector/oauth/hub_test"
    assert domain_name(origin + "/", allow_custom=via_relay or native) == domain
    for bad in ("https://evil.example", "http://test.ngrok-free.app",
                "test.ngrok-free.app/mcp", "test.ngrok-free.app@evil.example"):
        try:
            domain_name(bad)
        except ValueError:
            pass
        else:
            raise AssertionError("Unsafe domain accepted")
    for bad in ("https://chatgpt.com.evil.com/connector/oauth/test",
                "https://chatgpt.com@evil.com/connector/oauth/test",
                "https://chatgpt.com/connector/oauth/../bad",
                "http://chatgpt.com/connector/oauth/test"):
        assert not callback_ok(bad)
    print("PASS: exact domain and callback validation")

    with tempfile.TemporaryDirectory(prefix="t3-ngrok-test-", dir="/private/tmp") as name:
        home = Path(name)
        state = home / "gateway-test"
        state.mkdir(mode=0o700)
        server = launcher.start_server(home, port=43975, quiet=True)
        gateway = relay_proc = None
        try:
            if native:
                runtime=Path(__file__).resolve().parent.parent / "relay"
                relay_proc=subprocess.Popen([shutil.which("node"),str(runtime/"native-fixture.mjs"),domain,str(home),"43975","scoped" if scoped else "legacy"],
                    stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,start_new_session=True)
                assert select.select([relay_proc.stdout],[],[],15)[0], "Native fixture startup timeout"
                ports=json.loads(relay_proc.stdout.readline())
                scope=ports.get("scope","")
                if scoped:
                    assert re.fullmatch(r"/user01/[A-Za-z0-9_-]{43}",scope)
                    issuer=origin+scope
                    resource=issuer
                public_port=ports["relayPort"]
                local_port=ports["approvalPort"]
                local_origin="http://127.0.0.1:"+str(local_port)
                state=home/"agent-hub"/"relay"
                print("PASS: native desktop controller and reverse WebSocket to real SAH")
            else:
                gateway = Gateway(domain, state, backend_port=43975, public_port=0, approval_port=0, allow_custom_domain=via_relay)
                gateway.start()
                public_port = gateway.public.server_port
                local_port = gateway.local.server_port
                local_origin = gateway.local_origin
                if via_relay:
                    from t3_hub_relay_test import start_fixture
                    relay_proc, public_port = start_fixture(launcher, domain, home, public_port)
                    print("PASS: authenticated reverse WebSocket relay to real SAH")

            def call(method, path, payload=None, headers=None, local=False, host=None, raw=False):
                if scope and not local and not raw:
                    pathname,sep,query=path.partition("?")
                    if pathname=="/mcp":
                        pathname=scope
                    elif pathname in (AUTH,REG,TOKEN):
                        pathname=scope+pathname
                    elif pathname=="/.well-known/oauth-authorization-server":
                        pathname+=scope
                    elif pathname in ("/.well-known/oauth-protected-resource","/.well-known/oauth-protected-resource/mcp"):
                        pathname="/.well-known/oauth-protected-resource"+scope
                    path=pathname+(sep+query if sep else "")
                port = local_port if local else public_port
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
                try:
                    hdr = {"Host": host or (local_origin.split("//",1)[1] if local else domain)}
                    hdr.update(headers or {})
                    if isinstance(payload, dict):
                        payload = json.dumps(payload).encode()
                        hdr["Content-Type"] = "application/json"
                    conn.request(method, path, body=payload, headers=hdr)
                    response = conn.getresponse()
                    return response.status, dict((k.lower(),v) for k,v in response.getheaders()), response.read()
                finally:
                    conn.close()

            for p in META:
                st, _, data = call("GET", p, headers={"X-Forwarded-Proto":"http","X-Forwarded-Host":"evil.example"})
                assert st == 200, (p,st)
                doc = json.loads(data)
                if p.endswith("authorization-server"):
                    assert doc["issuer"] == issuer
                    assert doc["authorization_endpoint"] == issuer + AUTH
                else:
                    assert doc["resource"] == resource
            if scoped:
                assert call("GET","/mcp",raw=True)[0]==404
                assert call("GET",scope+"/mcp",raw=True)[0]==404
                assert call("GET","/.well-known/oauth-authorization-server",raw=True)[0]==404
            print("PASS: pinned public HTTPS issuer and metadata")
            for p in ("/", "/api/settings", "/api/auth/session", "/connect-agent", "/oauth/mcp/approval",
                      "/oauth/mcp/decision", "/assets/main.js", "/mcp/../api", "/%6dcp"):
                assert call("GET", p)[0] in (400,404), p
            assert call("POST", "/oauth/mcp/decision", {})[0] == 404
            assert call("GET", "/mcp", host="evil.example")[0] == 421
            st, hdr, _ = call("POST", "/mcp", {"jsonrpc":"2.0","id":1,"method":"tools/list"})
            assert st == 401 and origin in hdr["www-authenticate"]
            assert call("GET", "/mcp", headers={"Authorization":"Bearer invalid"})[0] == 401
            print("PASS: private routes and unauthorized MCP blocked")
            assert call("POST", REG, {"client_name":"Bad","redirect_uris":["https://evil.example/cb"]})[0] == 400

            st, _, body = call("POST", REG, {"client_name":"SAH ngrok test",
                             "redirect_uris":[cb], "token_endpoint_auth_method":"none"})
            assert st == 201, ("registration",st)
            client_id = json.loads(body)["client_id"]
            verifier = secrets.token_urlsafe(48)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            params = {"response_type":"code","client_id":client_id,"redirect_uri":cb,
                      "code_challenge":challenge,"code_challenge_method":"S256",
                      "state":"test-state","resource":resource}
            st, _, body = call("GET", AUTH+"?"+urllib.parse.urlencode(params))
            assert st == 200, ("authorize",st)
            ticket = re.search(r"ticket=([A-Za-z0-9_-]+)",body.decode()).group(1)
            st, _, body = call("GET", "/approve?ticket="+ticket, local=True)
            assert st == 200, ("local approve",st)
            csrf = re.search(r"""name=["']csrf["'] value=["']([^"']+)["']""",body.decode()).group(1)
            form = {"ticket":ticket,"csrf":csrf,"access":"approval-required" if harness else "read-only","decision":"approve"}
            assert call("POST","/approve",urllib.parse.urlencode(form).encode(),local=True)[0] == 403

            # Generate a restricted one-use credential in the throwaway server.
            result = subprocess.run(pairing_command(home, launcher.EXE, launcher.ENTRY, launcher.cli_env(home)),
                                    env=launcher.cli_env(home),capture_output=True,text=True,check=True)
            code = json.loads(result.stdout)["credential"]
            form["code"] = code
            form_headers = {"Origin":local_origin, "Content-Type":"application/x-www-form-urlencoded"}
            full = dict(form, access="full-access")
            assert call("POST","/approve",urllib.parse.urlencode(full).encode(),form_headers,True)[0] == 400
            st, hdr, _ = call("POST","/approve",urllib.parse.urlencode(form).encode(),form_headers,True)
            assert st == 303, ("decision",st)
            assert call("POST","/approve",urllib.parse.urlencode(form).encode(),form_headers,True)[0] == 403
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(hdr["location"]).query)
            assert q.get("iss") == [issuer] and q.get("state") == ["test-state"]
            token_form = {"grant_type":"authorization_code","code":q["code"][0],"client_id":client_id,
                          "redirect_uri":cb,"code_verifier":verifier,"resource":resource}
            st, _, body = call("POST", TOKEN, urllib.parse.urlencode(token_form).encode(),
                             {"Content-Type":"application/x-www-form-urlencoded"})
            assert st == 200, ("token",st)
            token = json.loads(body)["access_token"]
            headers = {"Authorization":"Bearer "+token,"Accept":"application/json, text/event-stream"}
            init = {"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                    "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}
            st,hdr,body = call("POST","/mcp",init,headers)
            assert st == 200 and b"protocolVersion" in body, ("initialize",st)
            if "mcp-session-id" in hdr:
                headers["Mcp-Session-Id"] = hdr["mcp-session-id"]
            headers["MCP-Protocol-Version"]="2025-06-18"
            call("POST","/mcp",{"jsonrpc":"2.0","method":"notifications/initialized"},headers)
            st,_,body = call("POST","/mcp",{"jsonrpc":"2.0","id":2,"method":"tools/list"},headers)
            assert st == 200 and b"t3_desktop_read_text" in body, ("tools/list",st)
            if agent_v2:
                for tool_name in ("t3_mcp_list_servers","t3_mcp_call","t3_context_collect","t3_context_code_intelligence","t3_skills_list","t3_skills_load","t3_hooks_status","t3_task_create","t3_task_handoff","t3_checkpoint_restore","t3_agent_worktree_create"):
                    assert ('"'+tool_name+'"').encode() in body, ("Missing packaged tool",tool_name)
            print("PASS: real SAH OAuth PKCE approval and MCP tool discovery")
            ledger=state/"token-hashes.json" if not scope else state/("token-hashes-"+hashlib.sha256(scope.encode()).hexdigest()+".json")
            assert token not in ledger.read_text()
            assert ledger.stat().st_mode & 0o077 == 0
            print("PASS: local-only approval, no full-access option, no plaintext token in ledger")
            # The existing SAH authorization boundary rejects revoked tokens.
            sessions = subprocess.run([str(launcher.EXE),str(launcher.ENTRY),"auth","session","list",
                "--base-dir",str(home),"--json"], env=launcher.cli_env(home),
                capture_output=True,text=True,check=True)
            rows = json.loads(sessions.stdout)
            matches = [s for s in rows if s.get("subject")=="mcp-client" and s.get("client",{}).get("label")=="SAH ngrok test"]
            assert len(matches)==1
            if harness:
                assert b"t3_harness_request" in body and b"t3_harness_get" in body
                def rpc_result(raw):
                    text = raw.decode()
                    try:
                        return json.loads(text)["result"]
                    except (ValueError, KeyError):
                        for line in text.splitlines():
                            if line.startswith("data:"):
                                candidate = json.loads(line[5:].strip())
                                if "result" in candidate:
                                    return candidate["result"]
                    raise AssertionError("No MCP response")
                def tool(name, args):
                    status, _, raw = call("POST", "/mcp", {"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":name,"arguments":args}}, headers)
                    assert status == 200
                    return rpc_result(raw)
                req = {"kind":"analyze","file":"sample.json","goal":"Inspect fixture"}
                assert tool("t3_harness_request", req).get("isError") is True
                folder=home/"agent-hub"/"harness"
                folder.mkdir(mode=0o700, parents=True, exist_ok=True)
                workspace=home/"harness-workspace"
                workspace.mkdir(mode=0o700)
                (workspace/"sample.json").write_text('{"value":1}')
                config=folder/"config.json"
                config.write_text(json.dumps({"root":str(workspace.resolve()),"provider":"ollama","model":"fixture","profile":"fixture","remoteSession":matches[0]["sessionId"]}))
                config.chmod(0o600)
                result=tool("t3_harness_request",req)
                assert not result.get("isError"), "Authorized request failed"
                queued=result.get("structuredContent") or json.loads(result["content"][0]["text"])
                assert queued["phase"]=="queued"
                assert "root" not in queued
                listed=tool("t3_harness_list",{})
                assert not listed.get("isError")
                status=tool("t3_harness_get",{"id":queued["id"]})
                assert not status.get("isError")
                assert (workspace/"sample.json").read_text()=='{"value":1}'
                config.write_text(json.dumps({"root":str(workspace.resolve()),"provider":"ollama","model":"fixture","profile":"fixture","remoteSession":None}))
                assert tool("t3_harness_get",{"id":queued["id"]}).get("isError") is True
                print("PASS: actual MCP harness queue, local grant, status and revocation")
                if mcp_driven:
                    # The real packaged controller stands in for clicks on the
                    # trusted local panel. A model invocation fails the test.
                    module=launcher.APP/"Contents/Resources/agent-hub/harness/controller.mjs"
                    js = """
import {pathToFileURL,fileURLToPath} from 'node:url';
const [module,folder,root,session,action,id]=process.argv.slice(1);
const {createHarness}=await import(pathToFileURL(module).href);
const fail=()=>{throw Error('Model or credential call forbidden in MCP Driven');};
const h=await createHarness({folder,runtimeDir:folder+'/missing-sdk',dcRuntimeDir:folder+'/test-runtime',dcArchive:fileURLToPath(new URL('../runtime.tar.gz',pathToFileURL(module))),skillHome:folder+'/fixture-home',model:fail,unseal:fail,seal:fail});
try{
if(action==='configure'){
  await h.configure({root,provider:'mcp-driven'});
  await h.setRemote(session);
  if((await h.status()).config.hasKey)throw Error('Unexpected API key');
}else if(action==='revoke'){
  await h.setRemote(null);
}else if(action==='run_agent'||action==='run_external'){
  const p=await (action==='run_agent'?h.previewAgent(id):h.previewExternal(id));
  console.log((await h.step(id,action,p.hash)).phase);
}else if(action==='share'){
  await h.share(id);console.log('shared');
}else{
  console.log((await h.step(id,action)).phase);
}
}finally{await h.close();}
"""
                    def local(action, job_id=""):
                        proc=subprocess.run([str(launcher.EXE),"--input-type=module","-e",js,str(module),str(folder),str(workspace.resolve()),matches[0]["sessionId"],action,job_id],
                            env=launcher.cli_env(home),capture_output=True,text=True,check=True,timeout=90)
                        return proc.stdout.strip()
                    def data(result):
                        assert not result.get("isError"), "Unexpected MCP tool failure"
                        return result.get("structuredContent") or json.loads(result["content"][0]["text"])
                    local("configure")
                    names=data(tool("t3_harness_browse",{}))
                    assert names["entries"]==[{"path":"sample.json","kind":"file"}]
                    j=data(tool("t3_harness_request",{"kind":"edit","file":"sample.json","goal":"Update fixture value"}))
                    assert j["mode"]=="mcp-driven"
                    jid=j["id"]
                    assert tool("t3_harness_snapshot",{"id":jid}).get("isError") is True
                    assert local("plan",jid)=="awaiting_snapshot_approval"
                    assert tool("t3_harness_snapshot",{"id":jid}).get("isError") is True
                    assert tool("t3_commander_read_lines",{"id":jid,"sourceHash":"0"*64}).get("isError") is True
                    assert tool("t3_commander_search",{"ids":[jid],"query":"value"}).get("isError") is True
                    assert local("release",jid)=="awaiting_remote_plan"
                    snapshot=data(tool("t3_harness_snapshot",{"id":jid}))
                    assert snapshot["text"]=='{"value":1}'
                    # Exercise the actual forked text core through the real MCP
                    # transport, not merely direct JS unit calls.
                    assert tool("t3_commander_read_lines",{"id":jid,"sourceHash":"0"*64}).get("isError") is True
                    window=data(tool("t3_commander_read_lines",{"id":jid,"sourceHash":snapshot["sourceHash"],"offset":0,"length":1}))
                    assert window["text"]==snapshot["text"] and window["totalLines"]==1
                    found=data(tool("t3_commander_search",{"ids":[jid],"query":"value"}))
                    assert found["filesSearched"]==1 and found["matches"][0]["line"]==1
                    assert found["matches"][0]["text"]==snapshot["text"]
                    suggestion=data(tool("t3_commander_suggest_match",{"id":jid,"sourceHash":snapshot["sourceHash"],"query":"value"}))
                    assert suggestion["advisory"] is True and suggestion["similarity"]>=0.8
                    plan={"summary":"Change value","steps":["Replace the value"],"risks":[]}
                    assert data(tool("t3_harness_submit_plan",{"id":jid,"sourceHash":snapshot["sourceHash"],"plan":plan}))["phase"]=="awaiting_plan"
                    assert local("generate",jid)=="awaiting_remote_artifact"
                    snapshot=data(tool("t3_harness_snapshot",{"id":jid}))
                    assert snapshot["plan"]==plan
                    result={"id":jid,"sourceHash":snapshot["sourceHash"],"planHash":snapshot["planHash"],"summary":"Update fixture","edits":[{"oldText":"1","newText":"2"}]}
                    assert data(tool("t3_harness_submit_result",result))["phase"]=="awaiting_review"
                    assert (workspace/"sample.json").read_text()=='{"value":1}'
                    assert local("validate",jid)=="awaiting_apply"
                    assert local("apply",jid)=="completed"
                    assert (workspace/"sample.json").read_text()=='{"value":2}'
                    assert data(tool("t3_harness_get",{"id":jid}))["gate"]["passed"] is True
                    assert tool("t3_commander_search",{"ids":[jid],"query":"value"}).get("isError") is True
                    print("PASS: packaged forked Commander line reads, snapshot search, fuzzy suggestion, approval and stale-hash enforcement")
                    if agent_v2:
                        # Only synthetic source and skills; do not touch real user skills,
                        # production OAuth state, tokens, or current project.
                        def agent(name,args,expected="completed"):
                            j=data(tool(name,args))
                            assert j["phase"]=="queued", (name,j["phase"])
                            assert "agentResult" not in data(tool("t3_agent_get_result",{"id":j["id"]}))
                            assert local("run_agent",j["id"])==expected, name
                            private=data(tool("t3_agent_get_result",{"id":j["id"]}))
                            assert "agentResult" not in private, name
                            if expected!="completed":
                                return private
                            assert local("share",j["id"])=="shared"
                            j=data(tool("t3_agent_get_result",{"id":j["id"]}))
                            assert not j["agentResult"]["isError"],name
                            return json.loads(j["agentResult"]["json"])
                        (workspace/"AGENTS.md").write_text("Synthetic fixture instructions")
                        skill=workspace/".agents"/"skills"/"fixture-skill"
                        skill.mkdir(parents=True)
                        (skill/"SKILL.md").write_text("---\nname: fixture-skill\ndescription: Synthetic smoke-test skill\n---\nFixture skill instructions.")
                        (workspace/"a.ts").write_text("export function fixture() { return 42; }\n")
                        (workspace/"b.ts").write_text("import { fixture } from './a';\nconst n = fixture();\n")
                        ctx=agent("t3_context_collect",{})
                        assert any(r["path"]=="AGENTS.md" for r in ctx["instructions"])
                        skills=agent("t3_skills_search",{"query":"fixture-skill"})
                        picked=next(s for s in skills["skills"] if s["name"]=="fixture-skill")
                        loaded=agent("t3_skills_load",{"id":picked["id"],"sha256":picked["sha256"]})
                        assert "Fixture skill instructions" in loaded["text"]
                        definition=agent("t3_context_code_intelligence",{"file":"b.ts","kind":"definition","line":2,"column":11})
                        assert any(d["file"]=="a.ts" for d in definition["items"])
                        print("PASS: packaged context, TS definition, skill discovery and lazy load over reverse relay")
                        hooks=folder/"agent-hooks.json"
                        hooks.write_text(json.dumps({"workspace":str(workspace.resolve()),"enableCommands":False,"hooks":[{"id":"block-test","event":"PreToolUse","effect":"deny","match":{"tool":"context_search"}}]}))
                        hooks.chmod(0o600)
                        denied=agent("t3_context_search",{"query":"fixture"},expected="blocked")
                        assert denied["hookEvidence"]["prePassed"] is False
                        events=agent("t3_hooks_status",{})
                        assert any(e["hookId"]=="block-test" and not e["passed"] for e in events["events"])
                        task=agent("t3_task_create",{"title":"Fixture","goal":"Track relay test","steps":["Inspect"]})
                        updated=agent("t3_task_update",{"id":task["id"],"expectedRevision":task["revision"],"status":"paused","summary":"Fixture paused","nextAction":"Resume explicitly"})
                        handoff=agent("t3_task_handoff",{"id":task["id"]})
                        assert handoff["task"]["nextAction"]=="Resume explicitly" and updated["revision"]==task["revision"]+1
                        checkpoints=agent("t3_checkpoint_list",{})
                        prior=next(c for c in checkpoints["checkpoints"] if c["sourceJobId"]==jid)
                        restored=agent("t3_checkpoint_restore",{"id":prior["id"],"expectedHashes":[{"file":"sample.json","sha256":hashlib.sha256(b'{"value":2}').hexdigest()}]})
                        assert restored["ok"] and (workspace/"sample.json").read_text()=='{"value":1}'
                        print("PASS: packaged hooks, durable SQLite task handoff and hash-guarded checkpoint restore over reverse relay")
                        servers=data(tool("t3_mcp_list_servers",{}))
                        assert {"firecrawl","context7","sequential-thinking","memory"} <= {s["name"] for s in servers["servers"]}
                        # Bundled local memory uses the shipped archive, no network
                        # or external API key. Every call runs in a separate
                        # controller process to verify persisted scoped memory.
                        def external(name,args):
                            j=data(tool(name,args)); assert j["phase"]=="queued",name
                            assert local("run_external",j["id"])=="completed",name
                            assert "externalResult" not in data(tool("t3_mcp_get_result",{"id":j["id"]}))
                            assert local("share",j["id"])=="shared"
                            return data(tool("t3_mcp_get_result",{"id":j["id"]}))["externalResult"]
                        found=external("t3_mcp_discover",{"server":"memory"})
                        assert "read_graph" in found["structuredJson"]
                        external("t3_mcp_call",{"server":"memory","tool":"create_entities","argumentsJson":json.dumps({"entities":[{"name":"fixture-memory","entityType":"test","observations":["Synthetic relay fixture"]}]})})
                        graph=external("t3_mcp_call",{"server":"memory","tool":"read_graph","argumentsJson":"{}"})
                        assert "fixture-memory" in graph["text"] or "fixture-memory" in graph["structuredJson"]
                        print("PASS: packaged native MCP archive, local Memory discovery and persisted state over reverse relay")
                    local("revoke")
                    assert tool("t3_harness_get",{"id":jid}).get("isError") is True
                    print("PASS: packaged MCP Driven browse, consent, snapshot, plan, exact edit, syntax gate, apply, revoke; no model or credential")
            subprocess.run([str(launcher.EXE),str(launcher.ENTRY),"auth","session","revoke",
                "--base-dir",str(home),matches[0]["sessionId"]],env=launcher.cli_env(home),
                capture_output=True,text=True,check=True)
            assert call("POST","/mcp",init,headers)[0] == 401
            print("PASS: native session revocation")
        finally:
            launcher.stop(relay_proc)
            if gateway:
                gateway.close()
            launcher.stop(server)
