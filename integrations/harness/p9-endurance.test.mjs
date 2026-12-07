// A multi-stage workload, not a single unbounded command or model job.
// Default CI run is short; set T3_P9_LONG_SECONDS=1800 for the real 30-minute gate.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { createHarness } from "./controller.mjs";
import { createStore } from "./store.mjs";
const seconds = Number(process.env.T3_P9_LONG_SECONDS ?? 1);
if (!Number.isInteger(seconds) || seconds < 1 || seconds > 1800)
  throw Error("T3_P9_LONG_SECONDS must be 1-1800");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stages = 6,
  delay = Math.ceil((seconds * 1000) / stages);
NodeTest.test(
  "P9 sequential finite stages preserve receipts and checkpoints across runtime restart and backup rehearsal",
  { timeout: (seconds + 120) * 1000 },
  async (t) => {
    const base = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p9-endurance-")),
    );
    const folder = NodePath.join(base, "journal"),
      root = NodePath.join(base, "workspace");
    const options = {
      folder,
      runtimeDir: NodePath.join(base, "runtime"),
      authorizeFullAccess: async (id) => id === "p9",
    };
    const checkpoint = NodePath.join(root, "stage.txt");
    await NodeFSP.mkdir(root);
    await NodeFSP.writeFile(checkpoint, "");
    let harness;
    t.after(async () => {
      await harness?.close();
      await NodeFSP.rm(base, { recursive: true, force: true });
    });
    harness = await createHarness(options);
    await harness.configure({ root, provider: "mcp-driven" });
    await harness.setRemote("p9", "full-access");
    const submit = async (h, i) =>
      h.store.remote(
        "p9",
        "request-command",
        {
          goal: "P9 finite stage " + i,
          program: "node",
          args: [
            "-e",
            "const fs=require('fs');const i=Number(process.argv[1]),delay=Number(process.argv[2]);const f='stage.txt';const expected=Array.from({length:i},(_,n)=>String(n)).join(',');if(fs.readFileSync(f,'utf8')!==expected)throw Error('Checkpoint mismatch or replay');setTimeout(()=>{fs.writeFileSync(f,expected+(i?',':'')+i);console.log('stage '+i);},delay);",
            String(i),
            String(delay),
          ],
          timeoutMs: delay + 30000,
          clientRequestId: "p9-stage-" + i,
        },
        "full-access",
      );
    const ids = [],
      started = performance.now();
    for (let i = 0; i < stages; i++) {
      const receipt = await submit(harness, i);
      ids.push(receipt.id);
      const end = performance.now() + delay + 35000;
      let job;
      while (performance.now() < end) {
        job = await harness.store.get(receipt.id);
        if (["completed", "failed", "blocked", "cancelled", "rejected"].includes(job.phase)) break;
        await sleep(100);
      }
      NodeAssert.equal(job?.phase, "completed");
      NodeAssert.equal(job.commandResult.status, "succeeded");
      NodeAssert.equal((await submit(harness, i)).id, receipt.id);
      NodeAssert.equal(
        await NodeFSP.readFile(checkpoint, "utf8"),
        Array.from({ length: i + 1 }, (_, n) => String(n)).join(","),
      );
      if (i === 2) {
        await harness.close();
        harness = null;
        // Copy only quiesced synthetic state. The copied configuration must
        // not have a live grant, and historical receipts must remain inert.
        const copy = NodePath.join(base, "offline-copy");
        await NodeFSP.cp(folder, copy, { recursive: true, errorOnExist: true, force: false });
        const copyStore = await createStore(copy);
        NodeAssert.equal((await copyStore.config()).remoteSession, null);
        NodeAssert.equal((await copyStore.config()).fullAccessGrant, null);
        for (const id of ids) NodeAssert.equal((await copyStore.get(id)).phase, "completed");
        harness = await createHarness(options);
        await harness.setRemote("p9", "full-access");
        for (let n = 0; n < ids.length; n++)
          NodeAssert.equal((await submit(harness, n)).id, ids[n]);
      }
      console.info(
        "P9_STAGE",
        JSON.stringify({
          stage: i + 1,
          total: stages,
          elapsedMs: Math.round(performance.now() - started),
        }),
      );
    }
    NodeAssert.equal(new Set(ids).size, stages);
    NodeAssert.equal((await harness.store.list()).length, stages);
    NodeAssert.equal(await NodeFSP.readFile(checkpoint, "utf8"), "0,1,2,3,4,5");
    const elapsedMs = Math.round(performance.now() - started);
    NodeAssert.ok(elapsedMs >= seconds * 1000);
    console.info(
      "P9_ENDURANCE",
      JSON.stringify({
        requestedSeconds: seconds,
        elapsedMs,
        stages,
        completed: stages,
        restarts: 1,
        offlineCopyVerified: true,
        missingReceipts: 0,
        duplicateEffects: 0,
      }),
    );
  },
);
