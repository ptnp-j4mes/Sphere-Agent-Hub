// Opt-in larger deterministic workload; the default is a bounded CI smoke.
// All records, credentials and file effects live in a disposable fixture.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import { createHarness } from "./controller.mjs";
import { createStore } from "./store.mjs";

const stress = process.env.T3_P7_STRESS === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timer = async (fn, timeout = 30000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(50);
  }
  throw Error("Fixture timeout");
};
async function fixture(t) {
  const base = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p7-harness-")),
  );
  const folder = NodePath.join(base, "journal"),
    root = NodePath.join(base, "workspace");
  await NodeFSP.mkdir(root);
  await NodeFSP.writeFile(NodePath.join(root, "note.txt"), "deterministic fixture");
  const options = {
    folder,
    runtimeDir: NodePath.join(base, "runtime"),
    authorizeFullAccess: async (id) => id === "p7",
  };
  let h = await createHarness(options);
  t.after(async () => {
    await h?.close();
    await NodeFSP.rm(base, { recursive: true, force: true });
  });
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("p7", "full-access");
  return {
    folder,
    root,
    options,
    get h() {
      return h;
    },
    close: async () => {
      await h?.close();
      h = null;
    },
    restart: async () => {
      h = await createHarness(options);
      await h.setRemote("p7", "full-access");
      return h;
    },
  };
}
const req = (store, id) =>
  store.remote(
    "p7",
    "request-agent",
    {
      goal: "P7 deterministic workflow",
      operation: "workflow_run",
      argumentsJson: JSON.stringify({
        requests: [{ operation: "context_read", arguments: { file: "note.txt" } }],
      }),
      clientRequestId: id,
    },
    "full-access",
  );
const poll = (store, id) => store.remote("p7", "agent-get", { id }, "full-access");
const metric = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const p = (x) => Math.round(sorted[Math.ceil(sorted.length * x) - 1] * 100) / 100;
  return { samples: values.length, p50Ms: p(0.5), p95Ms: p(0.95), maxMs: p(1) };
};
NodeTest.test(
  "P7 deterministic real workflows survive archive pressure and duplicate concurrent submissions",
  { timeout: stress ? 360000 : 30000 },
  async (t) => {
    const f = await fixture(t);
    const n = stress ? 1000 : 24,
      batch = stress ? 16 : 4;
    const receipts = new Map(),
      latency = [];
    const started = performance.now();
    for (let i = 0; i < n; i += batch) {
      const keys = Array.from({ length: Math.min(batch, n - i) }, (_, j) => "p7-job-" + (i + j));
      // Use concurrent retries of an identical key; never mint a fresh ID
      // on an ambiguous response. All accepted jobs must remain retrievable.
      const outcomes = await Promise.allSettled(
        keys.map(async (key) => {
          const start = performance.now();
          const a = await req(f.h.store, key);
          latency.push(performance.now() - start);
          const b = await req(f.h.store, key);
          NodeAssert.equal(a.id, b.id);
          receipts.set(key, a.id);
          return a.id;
        }),
      );
      const failures = outcomes.filter((result) => result.status === "rejected");
      NodeAssert.equal(
        failures.length,
        0,
        "Admission batch " + i + ": " + failures.map((result) => String(result.reason)).join("; "),
      );
      const submitted = outcomes.map((result) => result.value);
      await timer(
        async () => {
          const states = await Promise.all(submitted.map((id) => f.h.store.get(id)));
          for (const j of states)
            NodeAssert.ok(
              !["failed", "blocked", "cancelled"].includes(j.phase),
              JSON.stringify({ id: j.id, phase: j.phase, error: j.error }),
            );
          return states.every((j) => j.phase === "completed");
        },
        stress ? 60000 : 15000,
      );
      if (stress && (i + batch) % 160 === 0) console.info("P7 completed workflows", i + batch);
    }
    NodeAssert.equal(new Set(receipts.values()).size, n);
    for (const [key, id] of receipts) {
      const row = await poll(f.h.store, id);
      NodeAssert.equal(row.phase, "completed");
      NodeAssert.match(row.agentResult.json, /deterministic fixture/);
      NodeAssert.equal(row.agentProgress.length, 1);
      NodeAssert.equal((await req(f.h.store, key)).id, id);
    }
    const capacity = await f.h.store.capacity();
    NodeAssert.equal(capacity.active + capacity.archived, n);
    if (stress) NodeAssert.ok(capacity.archived > 0);
    console.info(
      "P7_JOB_LOAD",
      JSON.stringify({
        completed: n,
        unique: n,
        lost: 0,
        duplicateExecutions: 0,
        elapsedMs: Math.round(performance.now() - started),
        admission: metric(latency),
        capacity,
      }),
    );
  },
);
NodeTest.test(
  "P7 interrupted and never-started receipts recover in a real process restart",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const store = await createStore(f.folder);
    // A fresh controller revokes live grants on close. Seed the synthetic
    // journal with a new explicit fixture grant while no controller exists.
    const config = await store.config();
    const { randomUUID } = await import("node:crypto");
    await store.saveConfig({
      ...config,
      remoteSession: "p7",
      accessMode: "full-access",
      fullAccessGrant: randomUUID(),
    });
    const n = stress ? 100 : 12,
      ids = [];
    for (let i = 0; i < n; i++) ids.push((await req(store, "p7-recovery-" + i)).id);
    const script = `
    import {createStore} from ${JSON.stringify(new URL("./store.mjs", import.meta.url).href)};
    const store=await createStore(${JSON.stringify(f.folder)});
    await store.acquireRuntime();
    const ids=${JSON.stringify(ids)};
    for(const id of ids.slice(0,ids.length/2)){
      const j=await store.get(id);await store.update(j,"running_agent");
    }
    process.exit(91);
  `;
    const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: "ignore",
    });
    const exit = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    NodeAssert.equal(exit, 91);
    const restarted = await f.restart();
    for (let i = 0; i < n; i++) {
      const row = await restarted.store.get(ids[i]);
      NodeAssert.equal(row.phase, "blocked");
      NodeAssert.equal(row.recoveryState, i < n / 2 ? "needs_reconciliation" : "needs_reapproval");
      const prior = await req(restarted.store, "p7-recovery-" + i);
      NodeAssert.equal(prior.id, ids[i]);
      NodeAssert.equal(prior.historical, true);
    }
    NodeAssert.equal((await restarted.store.list()).length, n);
    console.info(
      "P7_RECOVERY",
      JSON.stringify({
        receipts: n,
        processRestarts: 1,
        uncertain: n / 2,
        neverStarted: n / 2,
        lost: 0,
        autoReplayed: 0,
      }),
    );
  },
);

NodeTest.test(
  "P7 admission contention queues in process without competing filesystem lock candidates",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const stores = await Promise.all(Array.from({ length: 9 }, () => createStore(f.folder)));
    let release, entered;
    const gate = new Promise((r) => {
      release = r;
    });
    const acquired = new Promise((r) => {
      entered = r;
    });
    const first = stores[0].lock("admission", async () => {
      entered();
      await gate;
    });
    await acquired;
    const order = [],
      waiters = [];
    try {
      for (let i = 1; i < stores.length; i++) {
        waiters.push(
          stores[i].lock("admission", async () => {
            order.push(i);
          }),
        );
        await sleep(12);
      }
      await sleep(75);
      const candidates = (await NodeFSP.readdir(f.folder)).filter((n) =>
        n.startsWith(".lock-candidate-"),
      );
      NodeAssert.equal(
        candidates.length,
        0,
        "Queued same-process callers must not spin on the disk lock",
      );
    } finally {
      release();
      await Promise.allSettled([first, ...waiters]);
    }
    NodeAssert.deepEqual(order, [1, 2, 3, 4, 5, 6, 7, 8]);
  },
);

NodeTest.test(
  "P7 admission timeout refuses expired waiters without executing them or stranding the queue",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const first = await createStore(f.folder),
      second = await createStore(f.folder);
    let release, enter;
    const gate = new Promise((r) => {
        release = r;
      }),
      held = new Promise((r) => {
        enter = r;
      });
    const holder = first.lock("admission", async () => {
      enter();
      await gate;
    });
    await held;
    let ran = false;
    try {
      await NodeAssert.rejects(
        second.lock("admission", async () => {
          ran = true;
        }),
        { code: "EEXIST" },
      );
      NodeAssert.equal(ran, false);
    } finally {
      release();
      await holder;
    }
    await second.lock("admission", async () => {
      ran = true;
    });
    NodeAssert.equal(ran, true);
    NodeAssert.deepEqual(
      (await NodeFSP.readdir(f.folder)).filter(
        (n) => n.includes("admission.lock") || n.startsWith(".lock-candidate-"),
      ),
      [],
    );
  },
);

NodeTest.test(
  "P7 actual runtime process exits after a non-idempotent fixture effect and restart never replays it",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const args = {
      goal: "P7 crash after effect",
      program: "node",
      args: [
        "-e",
        "require('fs').appendFileSync('crash-effect.txt','once');setTimeout(()=>{},2000)",
      ],
      timeoutMs: 8000,
      clientRequestId: "p7-crash-effect",
    };
    const script = `
    import {createHarness} from ${JSON.stringify(new URL("./controller.mjs", import.meta.url).href)};
    import * as fs from "node:fs/promises";
    const options=${JSON.stringify({ folder: f.folder, runtimeDir: f.options.runtimeDir })};
    const h=await createHarness({...options,authorizeFullAccess:async id=>id==="p7"});
    await h.setRemote("p7","full-access");
    const receipt=await h.store.remote("p7","request-command",${JSON.stringify(args)},"full-access");
    const end=Date.now()+6000;
    while(Date.now()<end){
      const job=await h.store.get(receipt.id);
      if(job.phase==="running_command"){
        try{if(await fs.readFile(${JSON.stringify(NodePath.join(f.root, "crash-effect.txt"))},"utf8")==="once")process.exit(91);}catch{}
      }
      await new Promise(r=>setTimeout(r,10));
    }
    await h.close();process.exit(92);
  `;
    const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: "ignore",
    });
    const exit = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    NodeAssert.equal(exit, 91);
    const restarted = await f.restart();
    const receipt = await restarted.store.remote("p7", "request-command", args, "full-access");
    NodeAssert.equal(receipt.historical, true);
    const job = await restarted.store.get(receipt.id);
    NodeAssert.equal(job.phase, "blocked");
    NodeAssert.equal(job.recoveryState, "needs_reconciliation");
    await NodeAssert.rejects(restarted.resumeUnstarted(job.id, job.revision), /reconciliation/);
    // The disposable finite child may finish after the controller exit; no
    // assertion claims rollback or termination of arbitrary external effects.
    await sleep(2300);
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(f.root, "crash-effect.txt"), "utf8"),
      "once",
    );
    NodeAssert.equal((await restarted.store.list()).length, 1);
    console.info(
      "P7_CRASH_EFFECT",
      JSON.stringify({ runtimeProcessExit: 91, receiptRecovered: true, duplicateEffects: 0 }),
    );
  },
);

NodeTest.test(
  "P7 full journal admits a bounded burst with modest disk latency and retains archived receipts",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const store = await createStore(f.folder);
    const { randomUUID } = await import("node:crypto");
    const { atomicJSON } = await import("./store.mjs");
    const config = await store.config();
    await store.saveConfig({
      ...config,
      remoteSession: "p7",
      accessMode: "full-access",
      fullAccessGrant: randomUUID(),
    });
    const original = await req(store, "p7-capacity-original");
    const record = await store.update(await store.get(original.id), "completed");
    const jobs = NodePath.join(f.folder, "jobs");
    await atomicJSON(NodePath.join(jobs, original.id + ".json"), {
      ...record,
      updatedAt: "2000-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 255; i++) {
      const id = randomUUID();
      await atomicJSON(NodePath.join(jobs, id + ".json"), {
        ...record,
        id,
        requestHash: undefined,
      });
    }
    // Simulate modest per-file read latency on this test process only; no
    // production fault injection or change to the 2.5 s admission deadline.
    const realOpen = NodeFSP.default.open;
    const mock = t.mock.method(NodeFSP.default, "open", async (file, ...args) => {
      if (
        typeof file === "string" &&
        file.startsWith(jobs + NodePath.sep) &&
        file.endsWith(".json")
      )
        await sleep(2);
      return realOpen(file, ...args);
    });
    let results;
    try {
      results = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => req(store, "p7-capacity-" + i)),
      );
    } finally {
      mock.mock.restore();
    }
    const failures = results.filter((r) => r.status === "rejected");
    NodeAssert.equal(failures.length, 0, failures.map((r) => String(r.reason)).join("; "));
    NodeAssert.equal(new Set(results.map((r) => r.value.id)).size, 16);
    const capacity = await store.capacity();
    NodeAssert.equal(capacity.active, 256);
    NodeAssert.equal(capacity.archived, 16);
    NodeAssert.equal((await store.get(original.id)).phase, "completed");
    NodeAssert.equal((await req(store, "p7-capacity-original")).id, original.id);
  },
);

NodeTest.test(
  "P7 concurrent journal scan still refuses a mismatched record identity",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await f.close();
    const store = await createStore(f.folder);
    const { randomUUID } = await import("node:crypto");
    const { atomicJSON } = await import("./store.mjs");
    await store.saveConfig({
      ...(await store.config()),
      remoteSession: "p7",
      accessMode: "full-access",
      fullAccessGrant: randomUUID(),
    });
    const original = await req(store, "p7-scan-corrupt");
    const file = NodePath.join(f.folder, "jobs", original.id + ".json");
    await atomicJSON(file, { ...(await store.get(original.id)), id: randomUUID() });
    await NodeAssert.rejects(store.list(), /identity mismatch/);
    await NodeAssert.rejects(req(store, "p7-scan-refused"), /identity mismatch/);
    NodeAssert.equal((await store.capacity()).active, 1);
  },
);
