// External unauthenticated readiness probe; never requests an OAuth grant,
// follows a redirect, sends a credential, or executes a tool.
import * as NodeHttps from "node:https";
import * as NodeURL from "node:url";
import { publicUrls } from "./protocol.mjs";
const MAX = 64 * 1024;
function get(url) {
  return new Promise((resolve, reject) => {
    const req = NodeHttps.get(
      url,
      {
        rejectUnauthorized: true,
        agent: false,
        headers: { accept: "application/json, text/event-stream" },
        signal: AbortSignal.timeout(8000),
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX) {
            res.destroy(Error("Probe response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("aborted", () => reject(Error("Probe aborted")));
      },
    );
    req.on("error", reject);
  });
}
export async function probePublicMcp(host, scope = "", request = get, requireCentral = false) {
  const urls = publicUrls(host, scope);
  const checks = [
    [
      "protected_resource",
      urls.metadata,
      (r) => {
        const d = JSON.parse(r.body);
        return (
          r.status === 200 &&
          d.resource === urls.resource &&
          (!requireCentral || d.sah_central_gateway_version === 1) &&
          JSON.stringify(d.authorization_servers) === JSON.stringify([urls.issuer])
        );
      },
    ],
    [
      "authorization_server",
      urls.authorizationMetadata,
      (r) => {
        const d = JSON.parse(r.body);
        return (
          r.status === 200 &&
          d.issuer === urls.issuer &&
          d.authorization_endpoint === urls.issuer + "/oauth/mcp/authorize" &&
          d.token_endpoint === urls.issuer + "/oauth/mcp/token" &&
          d.registration_endpoint === urls.issuer + "/oauth/mcp/register"
        );
      },
    ],
    [
      "anonymous_refused",
      urls.resource,
      (r) =>
        r.status === 401 &&
        typeof r.headers?.["www-authenticate"] === "string" &&
        r.headers["www-authenticate"].startsWith("Bearer ") &&
        r.headers["www-authenticate"].includes('resource_metadata="' + urls.metadata + '"'),
    ],
  ];
  const results = await Promise.all(
    checks.map(async ([name, url, validate]) => {
      const start = performance.now();
      let status = null,
        passed = false;
      try {
        const r = await request(url);
        status = Number.isInteger(r.status) ? r.status : null;
        passed = validate(r) === true;
      } catch {
        /* no raw error, URL or response in output */
      }
      return { name, status, passed, elapsedMs: Math.round(performance.now() - start) };
    }),
  );
  return {
    version: 1,
    observedAt: new Date().toISOString(),
    status: results.every((r) => r.passed) ? "ok" : "failed",
    authenticatedMcpVerified: false,
    checks: results,
  };
}
// Only the opt-in shared broker advertises this marker. A legacy root endpoint
// can pass ordinary OAuth discovery and must not be mistaken for Central MCP.
export const probeCentralMcp = (host, request = get) => probePublicMcp(host, "", request, true);

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    const [host, scope = "", ...rest] = process.argv.slice(2);
    if (!host || rest.length) throw Error("Invalid arguments");
    const result = await probePublicMcp(host, scope);
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "ok" ? 0 : 2;
  } catch {
    console.log(JSON.stringify({ status: "invalid", authenticatedMcpVerified: false }));
    process.exitCode = 1;
  }
}
