"""Local fixture only: exercise packaged SAH MCP through real reverse relay."""
import importlib.util
import os
import sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/"desktop-commander"))
spec=importlib.util.spec_from_file_location("launcher",root/"desktop-commander"/"t3-hub.py")
launcher=importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)
# A new artifact can be tested without replacing the live installed app.
if os.environ.get("T3_AGENT_HUB_TEST_APP"):
    launcher.APP=Path(os.environ["T3_AGENT_HUB_TEST_APP"]).resolve(strict=True)
    launcher.EXE=launcher.resolve_app_executable(launcher.APP)
    launcher.ENTRY=launcher.APP/"Contents/Resources/app.asar/apps/server/dist/bin.mjs"
    launcher.RESOURCES=launcher.APP/"Contents/Resources/agent-hub"
old=launcher.cli_env
def fixture_env(home=launcher.HUB):
    env=old(home)
    env["T3_HARNESS_MODULE"]=str(launcher.APP/"Contents/Resources/agent-hub/harness/store.mjs")
    env["T3_HARNESS_STATE"]=str(home/"agent-hub"/"harness")
    return env
launcher.cli_env=fixture_env
from t3_hub_ngrok_test import run
run(launcher,native=True,harness=True,mcp_driven=True,agent_v2=True,scoped=os.environ.get("T3_SCOPED_RELAY")=="1")
