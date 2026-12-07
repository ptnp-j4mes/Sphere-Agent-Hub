// Real loopback MCP transport, reverse link and durable controller.
// The parent fixture substitutes only the OAuth authenticator.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRelay } from "../../../../../../integrations/relay/relay.mjs";
import { connectDevice } from "../../../../../../integrations/relay/device.mjs";
import { issue, enroll } from "../../../../../../integrations/relay/registry.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(20);
  }
  throw Error("P7 fixture deadline");
}
const metrics = (samples, failures, elapsed) => {
  const ordered = samples.toSorted((a, b) => a - b);
  const p = (n) => Math.round(ordered[Math.ceil(n * ordered.length) - 1] * 100) / 100;
  return {
    calls: samples.length,
    failures,
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    p99Ms: p(0.99),
    maxMs: p(1),
    elapsedMs: Math.round(elapsed),
    callsPerSecond: Math.round((samples.length * 1000) / elapsed),
  };
};
async function measured(count, concurrency, action) {
  const durations = [];
  let next = 0,
    failures = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, worker) => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        const before = performance.now();
        try {
          await action(i, worker);
        } catch (error) {
          if (failures < 3) console.error("P7 failure", String(error));
          failures++;
        }
        durations.push(performance.now() - before);
      }
    }),
  );
  return metrics(durations, failures, performance.now() - started);
}
function request(port, host, session, version, tool, args) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 900001,
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          host,
          authorization: "Bearer p0.native",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": version,
          "mcp-session-id": session,
          "content-length": Buffer.byteLength(body),
        },
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(Error("P7 HTTP deadline")));
    req.end(body);
  });
}
// Native fetch rewrites Host from the URL. Use real Node HTTP only in
// the relayed test to supply the public virtual host over loopback.
function loopbackFetch(host, port) {
  return (input, init = {}) =>
    new Promise((resolve, reject) => {
      const url = new URL(input);
      NodeAssert.equal(url.hostname, "127.0.0.1");
      NodeAssert.equal(Number(url.port), port);
      const headers = Object.fromEntries(new Headers(init.headers));
      headers.host = host;
      const body = init.body;
      if (typeof body === "string") headers["content-length"] = String(Buffer.byteLength(body));
      const req = NodeHttp.request(
        {
          host: "127.0.0.1",
          port,
          path: url.pathname + url.search,
          method: init.method ?? "GET",
          headers,
          signal: init.signal,
          agent: false,
        },
        (res) => {
          const noBody = [204, 205, 304].includes(res.statusCode);
          if (noBody) res.resume();
          resolve(
            new Response(noBody ? null : NodeStream.Readable.toWeb(res), {
              status: res.statusCode,
              headers: res.headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
}
export async function runP7({
  base,
  root,
  controller,
  backendPort,
  nativeRoute,
  bridge,
  stress = false,
  benchmark = stress,
}) {
  const host = "p7-native-fixture.example.com";
  const state = NodePath.join(base, "p7-relay");
  await NodeFSP.mkdir(state, { mode: 0o700 });
  const makeRelay = (port) => createRelay({ host, state, port, logger: () => {} });
  let relay = await makeRelay(0),
    device;
  const port = relay.port;
  const clients = [];
  const connect = async (relayed, owner = "native") => {
    const client = new Client({ name: "p7-chaos-fixture", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL("http://127.0.0.1:" + (relayed ? port : backendPort) + "/mcp"),
      {
        requestInit: { headers: { authorization: "Bearer p0." + owner } },
        ...(relayed ? { fetch: loopbackFetch(host, port) } : {}),
      },
    );
    clients.push({ client, transport });
    await client.connect(transport);
    return {
      client,
      transport,
      call: (name, args) =>
        client.callTool({ name, arguments: args }, undefined, { timeout: 20000 }),
    };
  };
  const credential = await enroll(state, host, await issue(state, host));
  const attach = () =>
    connectDevice({
      credential,
      localPort: backendPort,
      relayURL: "ws://127.0.0.1:" + port + "/device/connect",
      allowTestLoopback: true,
    });
  const checked = async (route, name, args) => {
    const response = await route.call(name, args);
    NodeAssert.notEqual(response.isError, true, JSON.stringify(response.content));
    NodeAssert.ok(response.structuredContent);
    return response.structuredContent;
  };
  try {
    device = attach();
    await device.ready;
    await controller.setRemote("native", "full-access");
    const remote = await connect(true);
    const args = {
      goal: "P7 lost receipt fixture",
      program: "node",
      args: ["-e", "setTimeout(()=>require('fs').appendFileSync('p7-once.txt','once'),1500)"],
      timeoutMs: 15000,
      clientRequestId: "p7-once",
    };
    // Use raw HTTP only for the interrupted call so SDK automatic stream
    // resumption cannot obscure whether the original response was lost.
    let early;
    const lost = request(
      port,
      host,
      remote.transport.sessionId,
      remote.transport.protocolVersion,
      "t3_commander_start_process",
      args,
    )
      .then(
        (response) => ({ response }),
        (error) => ({ error }),
      )
      .then((result) => {
        early = result;
        return result;
      });
    const job = await until(async () => {
      const current = (await controller.store.list()).find((j) => j.goal === args.goal);
      if (current?.phase === "running_command") return current;
      if (early)
        throw Error(
          "P7 request ended before running: " +
            JSON.stringify({
              phase: current?.phase,
              status: early.response?.status,
              text: early.response?.text?.slice(0, 500),
              error: String(early.error ?? ""),
            }),
        );
      return null;
    });
    await relay.close();
    await device.done;
    const interrupted = await lost;
    NodeAssert.ok(
      interrupted.error ||
        interrupted.response.status === 503 ||
        interrupted.response.status === 504,
      JSON.stringify(interrupted.response),
    );
    relay = await makeRelay(port);
    device = attach();
    await device.ready;
    const reopened = await connect(true);
    const retry = await checked(reopened, "t3_commander_start_process", { ...args, waitMs: 0 });
    NodeAssert.equal(retry.id, job.id);
    const result = await until(async () => {
      const row = await checked(reopened, "t3_commander_read_process_output", { id: job.id });
      return row.phase === "completed" ? row : null;
    });
    NodeAssert.equal(result.id, job.id);
    NodeAssert.equal((await controller.store.list()).filter((j) => j.goal === args.goal).length, 1);
    NodeAssert.equal(await NodeFSP.readFile(NodePath.join(root, "p7-once.txt"), "utf8"), "once");
    console.info(
      "P7_CHAOS",
      JSON.stringify({
        lostReceipt: 1,
        relayRestarts: 1,
        recovered: 1,
        duplicateEffects: 0,
        lostJobs: 0,
      }),
    );
    // Same completed-job status on independent MCP clients; no file work or
    // intentional retry in the measured request loop.
    const local = await Promise.all(Array.from({ length: stress ? 10 : 3 }, () => connect(false)));
    const localMetrics = await measured(stress ? 10000 : 60, local.length, async (_i, w) => {
      const row = await checked(local[w], "t3_commander_read_process_output", { id: job.id });
      NodeAssert.equal(row.phase, "completed");
    });
    console.info("P7_LOCAL_STATUS", JSON.stringify(localMetrics));
    const remoteClients = await Promise.all(
      Array.from({ length: stress ? 6 : 2 }, () => connect(true)),
    );
    // 600/min device limit includes initialize/notifications and earlier polls.
    const relayMetrics = await measured(stress ? 400 : 30, remoteClients.length, async (_i, w) => {
      const row = await checked(remoteClients[w], "t3_commander_read_process_output", {
        id: job.id,
      });
      NodeAssert.equal(row.phase, "completed");
    });
    console.info("P7_RELAY_STATUS", JSON.stringify(relayMetrics));
    NodeAssert.equal(localMetrics.failures, 0);
    NodeAssert.equal(relayMetrics.failures, 0);
    NodeAssert.ok(localMetrics.p95Ms <= 500, "Local status exceeded 500 ms p95");
    NodeAssert.ok(relayMetrics.p95Ms <= 2000, "Relay status exceeded 2 s p95");
    // Measure actual completed, comparable read operations separately. The
    // scheduler is included in Native and Bridge results, unlike Pure STDIO.
    const file = "p7-benchmark.txt",
      content = "P7 benchmark fixture";
    await NodeFSP.writeFile(NodePath.join(root, file), content);
    const read = async (route, name) =>
      measured(benchmark ? 30 : 3, 1, async () => {
        const row = await checked(route, name, { path: file });
        NodeAssert.equal(row.phase, "completed");
        NodeAssert.match(JSON.stringify(row.dcResult), /P7 benchmark fixture/);
      });
    const nativeReads = await read(nativeRoute, "t3_dc_read_file");
    console.info("P7_NATIVE_READ", JSON.stringify(nativeReads));
    await controller.setRemote("bridge", "full-access");
    const bridgeReads = await read(bridge, "t3_dc_read_file");
    console.info("P7_BRIDGE_READ", JSON.stringify(bridgeReads));
    NodeAssert.equal(nativeReads.failures + bridgeReads.failures, 0);
  } finally {
    await Promise.allSettled(
      clients.map(async ({ client, transport }) => {
        // Close the SDK's streams first; do not send termination to a dead relay.
        await client.close();
        await transport.close();
      }),
    );
    device?.close();
    await device?.done;
    await relay.close();
    await controller.setRemote(null);
  }
}
