/** Explicit opt-in live integration smoke. Uses isolated state, public test
 * inputs only and no live user data. Never print upstream result bodies. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness } from "./controller.mjs";
import { defaultExternalConfig } from "./external-mcp.mjs";
if (process.env.T3_LIVE_MCP !== "1")
  throw Error("Set T3_LIVE_MCP=1 to authorize outbound public test requests.");
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-live-mcp-")));
const folder = path.join(tmp, "journal"),
  root = path.join(tmp, "workspace");
await fs.mkdir(root);
let h;
const results = [];
try {
  h = await createHarness({
    folder,
    runtimeDir: path.join(tmp, "model"),
    dcRuntimeDir: await fs.realpath(
      fileURLToPath(new URL("../desktop-commander", import.meta.url)),
    ),
    model: () => {
      throw Error("No model call");
    },
  });
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("live-fixture");
  const ref = process.env.SUPABASE_PROJECT_REF;
  if (ref && process.env.SUPABASE_ACCESS_TOKEN) {
    if (!/^[a-z0-9]{20}$/.test(ref)) throw Error("Invalid Supabase project reference");
    const config = defaultExternalConfig();
    config.servers.supabase = {
      transport: "http",
      url: "https://mcp.supabase.com/mcp?project_ref=" + ref + "&read_only=true&features=database",
      bearerEnv: "SUPABASE_ACCESS_TOKEN",
      allowTools: ["list_tables"],
    };
    await fs.writeFile(path.join(folder, "external-mcp.json"), JSON.stringify(config), {
      mode: 0o600,
    });
  }
  const run = async (server, operation, extra = {}) => {
    const start = Date.now();
    const j = await h.store.remote(
      "live-fixture",
      "request-external",
      { server, operation, goal: "Explicit public integration test", ...extra },
      "approval-required",
    );
    const p = await h.previewExternal(j.id);
    const r = await h.step(j.id, "run_external", p.hash);
    const ok = r.phase === "completed" && !!r.externalResult && !r.externalResult.isError;
    results.push({
      server,
      operation,
      tool: extra.tool ?? null,
      status: ok ? "passed" : r.phase,
      durationMs: Date.now() - start,
    });
    console.log(JSON.stringify(results.at(-1)));
    return ok ? r.externalResult : null;
  };
  await Promise.resolve();
  const f = await run("firecrawl", "discover");
  if (f)
    await run("firecrawl", "call", {
      tool: "firecrawl_scrape",
      argumentsJson: JSON.stringify({ url: "https://example.com", formats: ["markdown"] }),
    });
  const c = await run("context7", "discover");
  if (c)
    await run("context7", "call", {
      tool: "resolve-library-id",
      argumentsJson: JSON.stringify({
        libraryName: "react",
        query: "React useState documentation",
      }),
    });
  if (c)
    await run("context7", "call", {
      tool: "query-docs",
      argumentsJson: JSON.stringify({
        libraryId: "/facebook/react",
        query: "React useState hook, official documentation",
      }),
    });
  if (ref && process.env.SUPABASE_ACCESS_TOKEN) await run("supabase", "discover");
  else
    console.log(
      JSON.stringify({
        server: "supabase",
        status: "skipped",
        reason: "host credential and project reference required",
      }),
    );
  if (results.some((r) => r.status !== "passed")) process.exitCode = 1;
} finally {
  await h?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
