import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { createStore, atomicJSON } from "./store.mjs";
import { createHarness } from "./controller.mjs";
async function fixture(t) {
  const tmp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-durable-jobs-")),
  );
  const root = NodePath.join(tmp, "workspace"),
    folder = NodePath.join(tmp, "journal");
  await NodeFSP.mkdir(root);
  t.after(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
  const store = await createStore(folder);
  const config = {
    root,
    provider: "mcp-driven",
    model: "mcp-driven",
    profile: NodeCrypto.randomUUID(),
    remoteSession: "a",
    accessMode: "full-access",
    fullAccessGrant: NodeCrypto.randomUUID(),
  };
  await store.saveConfig(config);
  return { tmp, root, folder, store, config };
}
const request = (store, key, overrides = {}) =>
  store.remote(
    "a",
    "request-command",
    {
      goal: "Durable job",
      program: "node",
      args: ["-e", "console.log('fixture')"],
      clientRequestId: key,
      ...overrides,
    },
    "full-access",
  );
NodeTest.test(
  "P3 concurrent submissions and restart return one durable job for a client request ID",
  async (t) => {
    const { store, folder } = await fixture(t);
    const peers = await Promise.all(Array.from({ length: 8 }, () => createStore(folder)));
    const jobs = await Promise.all(peers.map((s) => request(s, "request-1")));
    NodeAssert.equal(new Set(jobs.map((j) => j.id)).size, 1);
    NodeAssert.equal((await store.list()).length, 1);
    const reopened = await createStore(folder);
    NodeAssert.equal((await request(reopened, "request-1")).id, jobs[0].id);
    await NodeAssert.rejects(
      request(reopened, "request-1", { args: ["-e", "console.log('other')"] }),
      /idempotency|request ID/i,
    );
    NodeAssert.equal((await store.list()).length, 1);
  },
);
NodeTest.test(
  "P3 revisions reject stale writes instead of clobbering a later job phase",
  async (t) => {
    const { store } = await fixture(t);
    const j = await request(store, "revision-1");
    const first = await store.get(j.id);
    const second = await store.update(first, "running_command");
    NodeAssert.equal(second.revision, first.revision + 1);
    await NodeAssert.rejects(store.update(first, "completed"), /revision/i);
    NodeAssert.equal((await store.get(j.id)).phase, "running_command");
  },
);
NodeTest.test("P3 queued cancellation is durable and cannot be dispatched", async (t) => {
  const { store } = await fixture(t);
  const j = await request(store, "cancel-1");
  const cancelled = await store.remote("a", "cancel-command", { id: j.id }, "full-access");
  NodeAssert.equal(cancelled.phase, "cancelled");
  NodeAssert.equal((await request(store, "cancel-1")).phase, "cancelled");
});
NodeTest.test(
  "P3 full access regrant exposes only explicit historical status and never replays",
  async (t) => {
    const { store, folder } = await fixture(t);
    const j = await request(store, "restart-1");
    await store.update(await store.get(j.id), "running_command");
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      await h.setRemote("a", "full-access");
      const historic = await h.store.remote(
        "a",
        "command-get",
        { id: j.id, includeHistorical: true },
        "full-access",
      );
      NodeAssert.equal(historic.id, j.id);
      NodeAssert.equal(historic.recoveryState, "needs_reconciliation");
      NodeAssert.equal(historic.historical, true);
      NodeAssert.equal(historic.command, undefined);
      NodeAssert.equal(historic.commandResult, undefined);
      NodeAssert.equal(historic.goal, "Historical job");
      NodeAssert.equal((await request(h.store, "restart-1")).id, j.id);
      NodeAssert.equal((await h.store.get(j.id)).phase, "blocked");
      await h.setRemote("b");
      await NodeAssert.rejects(h.store.remote("b", "get", { id: j.id, includeHistorical: true }));
    } finally {
      await h.close();
    }
  },
);
NodeTest.test(
  "P3 journal pressure archives terminal jobs without losing acknowledged IDs or replay protection",
  async (t) => {
    const { store, folder } = await fixture(t);
    const j = await request(store, "archive-1");
    await store.update(await store.get(j.id), "completed");
    const oldest = await store.get(j.id);
    await atomicJSON(NodePath.join(folder, "jobs", j.id + ".json"), {
      ...oldest,
      updatedAt: "2000-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 255; i++) {
      const id = NodeCrypto.randomUUID();
      await atomicJSON(NodePath.join(folder, "jobs", id + ".json"), {
        ...oldest,
        id,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        requestHash: undefined,
        clientRequestHash: undefined,
      });
    }
    const next = await request(store, "archive-2");
    NodeAssert.notEqual(next.id, j.id);
    NodeAssert.equal((await store.get(j.id)).phase, "completed");
    NodeAssert.equal((await request(store, "archive-1")).id, j.id);
    NodeAssert.equal((await store.list()).length, 256);
  },
);
NodeTest.test("P3 disconnecting a wait does not destroy the acknowledged job", async (t) => {
  const { store } = await fixture(t);
  const j = await request(store, "disconnect-1");
  const abort = new AbortController();
  abort.abort();
  const result = await store.waitForAutomatic("a", j, "full-access", abort.signal, 1000);
  NodeAssert.equal(result.id, j.id);
  NodeAssert.equal((await store.get(j.id)).phase, "queued");
});

NodeTest.test(
  "P3 a live controller excludes another controller and releases its lease on close",
  async (t) => {
    const { folder } = await fixture(t);
    const options = {
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    };
    const first = await createHarness(options);
    let second;
    try {
      await first.setRemote("a", "full-access");
      await NodeAssert.rejects(async () => {
        second = await createHarness(options);
      }, /runtime|lock|EEXIST/i);
      NodeAssert.equal((await first.store.config()).remoteSession, "a");
    } finally {
      await second?.close();
      await first.close();
    }
    const next = await createHarness(options);
    await next.close();
  },
);
NodeTest.test(
  "P3 only an explicitly approved never-started job can resume after restart",
  async (t) => {
    const { store, folder } = await fixture(t);
    const queued = await request(store, "safe-resume");
    const running = await request(store, "unsafe-resume");
    await store.update(await store.get(running.id), "running_command");
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      await h.setRemote("a", "full-access");
      NodeAssert.equal((await h.store.get(queued.id)).recoveryState, "needs_reapproval");
      await NodeAssert.rejects(
        h.resumeUnstarted(running.id, (await h.store.get(running.id)).revision),
        /reconciliation|never.started/i,
      );
      const resumed = await h.resumeUnstarted(queued.id, (await h.store.get(queued.id)).revision);
      NodeAssert.equal(resumed.id, queued.id);
      NodeAssert.equal(resumed.phase, "queued");
      const final = await h.store.waitForAutomatic("a", resumed, "full-access", undefined, 8000);
      NodeAssert.equal(final.phase, "completed", final.error);
      NodeAssert.equal(
        (await h.store.get(queued.id)).events.filter((e) => e.phase === "running_command").length,
        1,
      );
    } finally {
      await h.close();
    }
  },
);

async function crashProcess(folder, body) {
  const module = new URL("./store.mjs", import.meta.url).href;
  const script =
    "import {createStore} from " +
    JSON.stringify(module) +
    ";const store=await createStore(" +
    JSON.stringify(folder) +
    ");" +
    body;
  const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: "ignore",
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  NodeAssert.equal(code, 91);
}
NodeTest.test(
  "P3 dead admission lock is reclaimed without restarting a live controller",
  async (t) => {
    const { store, folder } = await fixture(t);
    await crashProcess(folder, 'await store.lock("admission",async()=>{process.exit(91)});');
    const job = await request(store, "admission-crash");
    NodeAssert.equal(job.phase, "queued");
  },
);
NodeTest.test(
  "P3 actual process exit during execution reclaims its worker lease and never replays",
  async (t) => {
    const { store, folder } = await fixture(t);
    const job = await request(store, "worker-crash");
    await crashProcess(
      folder,
      "await store.acquireRuntime();await store.lock(" +
        JSON.stringify(job.id) +
        ",async()=>{const j=await store.get(" +
        JSON.stringify(job.id) +
        ');await store.update(j,"running_command");process.exit(91)});',
    );
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      await h.setRemote("a", "full-access");
      const j = await h.store.get(job.id);
      NodeAssert.equal(j.phase, "blocked");
      NodeAssert.equal(j.recoveryState, "needs_reconciliation");
      NodeAssert.equal((await request(h.store, "worker-crash")).id, job.id);
      await NodeAssert.rejects(h.resumeUnstarted(job.id, j.revision), /reconciliation/);
    } finally {
      await h.close();
    }
  },
);
NodeTest.test(
  "P3 terminal job with unfinished post hook is reconciled rather than left pending",
  async (t) => {
    const { store, folder } = await fixture(t);
    const j = await request(store, "unfinished-hook");
    await store.update(await store.get(j.id), "completed", { postPending: true });
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      const recovered = await h.store.get(j.id);
      NodeAssert.equal(recovered.phase, "blocked");
      NodeAssert.equal(recovered.recoveryState, "needs_reconciliation");
      NodeAssert.equal(recovered.postPending, false);
    } finally {
      await h.close();
    }
  },
);
NodeTest.test(
  "P3 identical submitted plan and artifact are idempotent across workflow stages",
  async (t) => {
    const { store, root } = await fixture(t);
    const source = "original";
    await NodeFSP.writeFile(NodePath.join(root, "note.txt"), source);
    const sourceHash = NodeCrypto.createHash("sha256").update(source).digest("hex");
    const j = await store.remote(
      "a",
      "request",
      { kind: "edit", file: "note.txt", goal: "Edit fixture" },
      "full-access",
    );
    await store.update(await store.get(j.id), "awaiting_remote_plan", {
      originalHash: sourceHash,
      originalText: source,
      snapshotApprovedHash: sourceHash,
    });
    const plan = { summary: "Edit", steps: ["Change"], risks: [] };
    const input = { id: j.id, sourceHash, plan };
    const first = await store.remote("a", "submit-plan", input, "full-access");
    const retry = await store.remote("a", "submit-plan", input, "full-access");
    NodeAssert.equal(retry.revision, first.revision);
    await NodeAssert.rejects(
      store.remote(
        "a",
        "submit-plan",
        { ...input, plan: { ...plan, summary: "Other" } },
        "full-access",
      ),
      /conflict|already/i,
    );
    const pending = await store.get(j.id);
    await store.update(pending, "awaiting_remote_artifact", { approvedPlanHash: pending.planHash });
    const artifact = {
      id: j.id,
      sourceHash,
      planHash: pending.planHash,
      summary: "Changed",
      content: "updated",
    };
    const submitted = await store.remote("a", "submit-result", artifact, "full-access");
    NodeAssert.equal(
      (await store.remote("a", "submit-result", artifact, "full-access")).revision,
      submitted.revision,
    );
    await NodeAssert.rejects(
      store.remote("a", "submit-result", { ...artifact, content: "different" }, "full-access"),
      /conflict|already/i,
    );
  },
);
NodeTest.test(
  "P3 unsuccessful command with possible effects requires reconciliation and is not replayed",
  async (t) => {
    const { folder, root } = await fixture(t);
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      await h.setRemote("a", "full-access");
      const input = {
        args: ["-e", "require('fs').appendFileSync('partial.txt','once');process.exit(1)"],
      };
      const j = await request(h.store, "partial", input);
      const result = await h.store.waitForAutomatic("a", j, "full-access", undefined, 8000);
      NodeAssert.equal(result.phase, "failed");
      NodeAssert.equal(result.recoveryState, "needs_reconciliation");
      NodeAssert.equal((await request(h.store, "partial", input)).id, j.id);
      NodeAssert.equal(await NodeFSP.readFile(NodePath.join(root, "partial.txt"), "utf8"), "once");
    } finally {
      await h.close();
    }
  },
);

NodeTest.test(
  "P3 local review closes uncertainty without reopening or replaying a job",
  async (t) => {
    const { store, folder } = await fixture(t);
    const original = await request(store, "review");
    const h = await createHarness({
      folder,
      runtimeDir: NodePath.join(folder, "sdk"),
      authorizeFullAccess: async (id) => id === "a",
    });
    try {
      await h.setRemote("a", "full-access");
      const pending = await h.store.get(original.id);
      NodeAssert.equal(pending.recoveryState, "needs_reapproval");
      await NodeAssert.rejects(h.acknowledgeRecovery(original.id, pending.revision - 1), /stale/);
      const closed = await h.acknowledgeRecovery(original.id, pending.revision);
      NodeAssert.equal(closed.phase, "blocked");
      NodeAssert.equal(closed.recoveryState, "reviewed_no_replay");
      await NodeAssert.rejects(
        h.resumeUnstarted(closed.id, closed.revision),
        /never-started|reconciliation/,
      );
      NodeAssert.equal((await request(h.store, "review")).id, original.id);
    } finally {
      await h.close();
    }
  },
);
