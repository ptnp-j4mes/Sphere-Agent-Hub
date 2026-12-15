import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { createProfileRuntime } from "./profile-runtime.mjs";

NodeTest.test(
  "one integrated lifecycle starts both profiles on the same supplied backend and routes pairing to the selected controller",
  async () => {
    const events = [],
      backend = async () => "http://127.0.0.1:3773/",
      bearer = async () => "fixture-local-admin";
    let running = false;
    const runtime = createProfileRuntime(
      { baseDir: "/tmp/fixture-t3", backend, bearer },
      {
        createIngress: async ({ host }) => {
          NodeAssert.equal(host, "managed.example.com");
          running = true;
          events.push("ingress:start");
          return {
            host,
            alive: () => running,
            close: async () => {
              running = false;
              events.push("ingress:close");
            },
          };
        },
        createController: async (options) => {
          NodeAssert.equal(options.backend, backend);
          NodeAssert.equal(options.bearer, bearer);
          const profile = options.credentialFolder.endsWith("relay-native-short")
            ? "native-short"
            : options.credentialFolder.endsWith("relay-grouped-short")
              ? "grouped-short"
              : options.credentialFolder.endsWith("relay-gemini-v2")
                ? "gemini-v2"
                : options.rootPublic
                  ? "gemini"
                  : options.credentialFolder.endsWith("relay-grouped")
                    ? "grouped"
                    : "native";
          let phase = "stopped";
          return {
            state: () => ({
              paired: true,
              host: "managed.example.com",
              phase,
              pending: profile === "gemini" ? 1 : 0,
              mcpUrl:
                "https://managed.example.com/" +
                (profile === "native-short"
                  ? "mcp/native"
                  : profile === "grouped-short"
                    ? "mcp/grouped"
                    : profile === "gemini-v2"
                      ? "mcp/v2"
                      : profile === "gemini"
                        ? "mcp"
                        : profile === "grouped"
                          ? "native-grouped-v1/fixture"
                          : "desktop01/fixture"),
            }),
            startOnLaunch: async () => {},
            start: async () => {
              phase = "connected";
              events.push(profile + ":start");
            },
            stop: async () => {
              phase = "stopped";
            },
            close: async () => {
              phase = "stopped";
              events.push(profile + ":close");
            },
            createOAuthCode: async (access) => {
              events.push(profile + ":" + access);
              return { code: profile + "-code" };
            },
          };
        },
        probe: async () => ({ status: "ok" }),
      },
    );
    await runtime.initialize();
    await runtime.startManaged("managed.example.com");
    NodeAssert.equal((await runtime.diagnostics("gemini")).phase, "connected");
    NodeAssert.equal(
      (await runtime.diagnostics("native-short")).mcpUrl,
      "https://managed.example.com/mcp/native",
    );
    NodeAssert.equal(
      (await runtime.diagnostics("grouped-short")).mcpUrl,
      "https://managed.example.com/mcp/grouped",
    );
    NodeAssert.equal(
      (await runtime.createOAuthCode("approval-required", "native-short")).code,
      "native-short-code",
    );
    NodeAssert.equal(
      (await runtime.createOAuthCode("approval-required", "grouped-short")).code,
      "grouped-short-code",
    );
    NodeAssert.equal((await runtime.diagnostics("gemini-v2")).phase, "connected");
    NodeAssert.equal(
      (await runtime.diagnostics("gemini-v2")).mcpUrl,
      "https://managed.example.com/mcp/v2",
    );
    NodeAssert.equal(
      (await runtime.createOAuthCode("approval-required", "gemini-v2")).code,
      "gemini-v2-code",
    );
    NodeAssert.equal((await runtime.diagnostics("grouped")).phase, "connected");
    NodeAssert.equal((await runtime.toolGroups()).editable, false);
    await NodeAssert.rejects(runtime.configureGroups(["workspace"]), /stop/i);
    NodeAssert.equal((await runtime.diagnostics("native")).managedPhase, "connected");
    NodeAssert.equal(
      (await runtime.createOAuthCode("approval-required", "gemini")).code,
      "gemini-code",
    );
    await NodeAssert.rejects(runtime.diagnostics("unknown"), /profile/);
    NodeAssert.ok(
      events.includes("native:start") &&
        events.includes("gemini:start") &&
        events.includes("grouped:start") &&
        events.includes("gemini:approval-required"),
    );
    await runtime.stopManaged();
    NodeAssert.equal((await runtime.diagnostics("native")).managedPhase, "stopped");
    NodeAssert.equal((await runtime.diagnostics("gemini")).phase, "stopped");
    NodeAssert.equal((await runtime.diagnostics("gemini-v2")).phase, "stopped");
    NodeAssert.equal((await runtime.diagnostics("grouped")).phase, "stopped");
    NodeAssert.equal(events.filter((x) => x === "ingress:close").length, 1);
    await runtime.close();
  },
);
NodeTest.test("failed ingress startup closes resources and never reports connected", async () => {
  let closes = 0;
  const runtime = createProfileRuntime(
    { baseDir: "/tmp/fixture-t3", backend: async () => "backend", bearer: async () => "bearer" },
    {
      createIngress: async () => ({
        host: "managed.example.com",
        alive: () => true,
        close: async () => {
          closes++;
        },
      }),
      createController: async () => ({
        state: () => ({ phase: "stopped" }),
        start: async () => {
          throw Error("fixture startup failure");
        },
        stop: async () => {},
        close: async () => {},
      }),
    },
  );
  await NodeAssert.rejects(runtime.startManaged("managed.example.com"), /startup failure/);
  NodeAssert.equal(closes, 1);
  NodeAssert.equal((await runtime.diagnostics("gemini")).managedPhase, "stopped");
  await runtime.close();
});

NodeTest.test(
  "group selection persists privately and is applied on the next managed start",
  async (t) => {
    const fs = await import("node:fs/promises"),
      path = await import("node:path"),
      os = await import("node:os");
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "t3-group-selection-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const seen = [];
    const opts = { baseDir: home, backend: async () => "backend", bearer: async () => "bearer" };
    const dependencies = {
      createIngress: async () => ({
        host: "fixture.example.com",
        alive: () => true,
        close: async () => {},
      }),
      createController: async (o) => {
        const grouped =
          o.credentialFolder.endsWith("relay-grouped") ||
          o.credentialFolder.endsWith("relay-grouped-short");
        if (grouped) seen.push(o.groupIds);
        let phase = "stopped";
        return {
          state: () => ({
            phase,
            mcpUrl:
              "https://fixture.example.com/" +
              (o.rootPublic ? "mcp" : grouped ? "native-grouped-v1/fixture" : "desktop01/fixture"),
          }),
          start: async () => {
            phase = "connected";
          },
          stop: async () => {
            phase = "stopped";
          },
          close: async () => {
            phase = "stopped";
          },
        };
      },
      probe: async () => ({ status: "ok" }),
    };
    const first = createProfileRuntime(opts, dependencies);
    NodeAssert.equal((await first.toolGroups()).selected.length, 15);
    await NodeAssert.rejects(first.configureGroups(undefined), /group/i);
    await first.configureGroups(["task", "workspace"]);
    NodeAssert.deepEqual((await first.toolGroups()).selected, ["workspace", "task"]);
    await NodeAssert.rejects(first.configureGroups(["unknown"]), /group/i);
    await first.close();
    const next = createProfileRuntime(opts, dependencies);
    t.after(() => next.close());
    NodeAssert.deepEqual((await next.toolGroups()).selected, ["workspace", "task"]);
    await next.startManaged("fixture.example.com");
    NodeAssert.equal(seen.length, 2);
    NodeAssert.deepEqual(seen, [
      ["workspace", "task"],
      ["workspace", "task"],
    ]);
    await next.stopManaged();
  },
);

NodeTest.test("hosted enrollment stays independent of the managed ngrok lifecycle", async () => {
  const observed = [];
  const runtime = createProfileRuntime(
    { baseDir: "/tmp/fixture-t3", backend: async () => "backend", bearer: async () => "bearer" },
    {
      createIngress: async ({ host }) => ({ host, alive: () => true, close: async () => {} }),
      createController: async (options) => {
        const hosted = options.credentialFolder.endsWith("relay-hosted");
        NodeAssert.equal(options.dedicatedOnly, hosted);
        const label = hosted ? "hosted" : "ngrok";
        let phase = "stopped";
        return {
          state: () => ({
            paired: hosted,
            host: hosted ? "dev-mcp.example.com" : "ngrok.example.com",
            phase,
            pending: 1,
            mcpUrl: hosted
              ? "https://dev-mcp.example.com/user01/fixture"
              : "https://ngrok.example.com/mcp",
          }),
          startOnLaunch: async () => {
            if (hosted) {
              phase = "connected";
              observed.push("hosted:auto-start");
            }
          },
          start: async () => {
            phase = "connected";
            observed.push(label + ":start");
          },
          stop: async () => {
            phase = "stopped";
            observed.push(label + ":stop");
          },
          close: async () => {
            phase = "stopped";
            observed.push(label + ":close");
          },
          createOAuthCode: async () => ({ code: label + "-code" }),
        };
      },
      probe: async () => ({ status: "ok" }),
    },
  );
  await runtime.initialize();
  NodeAssert.equal((await runtime.diagnostics("hosted")).phase, "connected");
  await runtime.startManaged("ngrok.example.com");
  NodeAssert.equal(
    (await runtime.diagnostics("hosted")).mcpUrl,
    "https://dev-mcp.example.com/user01/fixture",
  );
  NodeAssert.equal((await runtime.createOAuthCode("read-only", "hosted")).code, "hosted-code");
  await runtime.stopManaged();
  NodeAssert.equal((await runtime.diagnostics("hosted")).phase, "connected");
  NodeAssert.deepEqual(
    observed.filter((x) => x.startsWith("hosted:")),
    ["hosted:auto-start"],
  );
  await runtime.close();
  NodeAssert.ok(observed.includes("hosted:close"));
});

NodeTest.test(
  "Central discovery uses only the currently enrolled Hosted device and rejects stale results",
  async () => {
    const host = "central.example.com",
      scope = "/mcp/member01/" + "a".repeat(43);
    let state = { paired: true, host, deviceId: "device-a", mcpUrl: "https://" + host + scope };
    let observed = [],
      mutate = false;
    const runtime = createProfileRuntime(
      { baseDir: "/tmp/fixture-central" },
      {
        createController: async (opts) => {
          NodeAssert.equal(opts.dedicatedOnly, true);
          return { state: () => ({ ...state }), close: async () => {} };
        },
        centralProbe: async (target) => {
          observed.push(target);
          if (mutate) state = { ...state, deviceId: "device-b" };
          return { status: "ok", observedAt: "2026-12-15T00:00:00.000Z" };
        },
      },
    );
    try {
      NodeAssert.equal(
        (await runtime.diagnostics("hosted")).centralMcpUrl,
        "https://" + host + "/mcp",
      );
      NodeAssert.equal((await runtime.checkCentralMcp()).available, true);
      NodeAssert.deepEqual(observed, [host]);
      mutate = true;
      await NodeAssert.rejects(runtime.checkCentralMcp(), /enrollment changed/);
      state = { ...state, mcpUrl: "https://" + host + "/member01/" + "b".repeat(43) };
      NodeAssert.equal((await runtime.diagnostics("hosted")).centralMcpUrl, "");
      await NodeAssert.rejects(runtime.checkCentralMcp(), /canonical/);
      NodeAssert.deepEqual(observed, [host, host]);
    } finally {
      await runtime.close();
    }
  },
);
