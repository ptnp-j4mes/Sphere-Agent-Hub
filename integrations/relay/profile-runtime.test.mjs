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
          const profile = options.rootPublic ? "gemini" : "native";
          let phase = "stopped";
          return {
            state: () => ({
              paired: true,
              host: "managed.example.com",
              phase,
              pending: profile === "gemini" ? 1 : 0,
              mcpUrl:
                "https://managed.example.com/" +
                (profile === "gemini" ? "mcp" : "desktop01/fixture"),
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
    NodeAssert.equal((await runtime.diagnostics("native")).managedPhase, "connected");
    NodeAssert.equal(
      (await runtime.createOAuthCode("approval-required", "gemini")).code,
      "gemini-code",
    );
    await NodeAssert.rejects(runtime.diagnostics("unknown"), /profile/);
    NodeAssert.ok(
      events.includes("native:start") &&
        events.includes("gemini:start") &&
        events.includes("gemini:approval-required"),
    );
    await runtime.stopManaged();
    NodeAssert.equal((await runtime.diagnostics("native")).managedPhase, "stopped");
    NodeAssert.equal((await runtime.diagnostics("gemini")).phase, "stopped");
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
