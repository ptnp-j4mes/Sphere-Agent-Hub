import * as NodeTest from "node:test";
import * as NodeModule from "node:module";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { callbackOK, createNativeGateway } from "./native-gateway.mjs";
const googleHosts = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
];
const redirect = "https://" + googleHosts[0] + "/r/user_bound_custom-mcp-fixture";
const chatgpt = "https://chatgpt.com/connector/oauth/test";
NodeTest.test(
  "Gemini official callback hosts and r/a paths are permitted without weakening callback policy",
  () => {
    for (const host of googleHosts)
      for (const prefix of ["r", "a"]) {
        const url = "https://" + host + "/" + prefix + "/user_bound_custom-mcp-fixture";
        NodeAssert.equal(callbackOK(url), true, url);
        NodeAssert.equal(callbackOK(url + "?code=fixture&state=state", true), true);
        NodeAssert.equal(callbackOK(url + "?code=fixture"), false);
      }
    NodeAssert.equal(callbackOK(chatgpt), true);
    for (const bad of [
      "http://" + googleHosts[0] + "/r/x",
      "https://" + googleHosts[0] + ".evil.test/r/x",
      "https://" + googleHosts[0] + "@evil.test/r/x",
      "https://evil.test/r/x",
      "https://" + googleHosts[0] + ":444/r/x",
      "https://" + googleHosts[0] + "/redirect/x",
      "https://" + googleHosts[0] + "/r/",
      "https://" + googleHosts[0] + "/r/../a/x",
      "https://" + googleHosts[0] + "/r/%2e%2e/a/x",
      "https://" + googleHosts[0] + "/r/x%2fy",
      "https://" + googleHosts[0] + "/r/x#",
      "https://" + googleHosts[0] + "/r/x\\y",
      "https://" + googleHosts[0] + "/r/x\n",
    ])
      NodeAssert.equal(callbackOK(bad, true), false, bad);
  },
);
NodeTest.test(
  "Gemini scoped registration, local consent and token exchange forward only the permitted callback",
  async (t) => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gemini-"));
    const host = "gemini-fixture.example.com",
      origin = "https://" + host,
      scope = "/user01/" + "a".repeat(43);
    const seen = [];
    const backend = NodeHttp.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      seen.push({ method: req.method, path: req.url, raw });
      let status = 200,
        data = {};
      const url = new URL(req.url, origin);
      if (url.pathname === "/oauth/mcp/register") {
        status = 201;
        data = { client_id: "fixture" };
      } else if (url.pathname === "/oauth/mcp/authorize") {
        res.writeHead(302, { location: "/connect-agent?fixture=1" });
        res.end();
        return;
      } else if (url.pathname === "/oauth/mcp/approval") {
        data = { clientName: "Gemini fixture", environmentHost: host };
      } else if (url.pathname === "/oauth/mcp/decision") {
        data = {
          redirectTo: redirect + "?code=fixture&state=state&iss=" + encodeURIComponent(origin),
        };
      } else if (url.pathname === "/oauth/mcp/token") {
        data = { token_type: "Bearer", access_token: "fixture-token", expires_in: 60 };
      } else {
        status = 404;
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    });
    await new Promise((r) => backend.listen(0, "127.0.0.1", r));
    const g = await createNativeGateway({
      host,
      scope,
      folder,
      backend: async () => "http://127.0.0.1:" + backend.address().port + "/",
    });
    t.after(async () => {
      await g.close();
      backend.closeAllConnections();
      await new Promise((r) => backend.close(r));
      await NodeFSP.rm(folder, { recursive: true, force: true });
    });
    const request = (port, p, body, local = false) =>
      new Promise((resolve, reject) => {
        const text =
          body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
        const headers = { host: local ? "127.0.0.1:" + port : host };
        if (text !== undefined) {
          headers["content-length"] = Buffer.byteLength(text);
          headers["content-type"] =
            typeof body === "string" ? "application/x-www-form-urlencoded" : "application/json";
        }
        if (local && text !== undefined) headers.origin = "http://127.0.0.1:" + port;
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            path: p,
            headers,
            method: text === undefined ? "GET" : "POST",
          },
          (res) => {
            let body = "";
            res.on("data", (x) => (body += x));
            res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.setTimeout(5000, () => req.destroy(Error("deadline")));
        req.end(text);
      });
    const redirects = googleHosts.flatMap((host) =>
      ["r", "a"].map(
        (prefix) => "https://" + host + "/" + prefix + "/user_bound_custom-mcp-fixture",
      ),
    );
    const reg = await request(g.publicPort, "/oauth/mcp/register", {
      redirect_uris: redirects,
      token_endpoint_auth_method: "none",
    });
    NodeAssert.equal(reg.status, 201);
    NodeAssert.deepEqual(JSON.parse(seen.at(-1).raw).redirect_uris, redirects);
    const before = seen.length;
    for (const invalid of [
      [...redirects, chatgpt],
      [...redirects.slice(0, 5), "https://evil.example/r/x"],
    ]) {
      NodeAssert.equal(
        (await request(g.publicPort, "/oauth/mcp/register", { redirect_uris: invalid })).status,
        400,
      );
    }
    NodeAssert.equal(seen.length, before);
    const denied = await request(g.publicPort, "/oauth/mcp/register", {
      redirect_uris: [redirect + ".evil/../../../../evil"],
    });
    NodeAssert.equal(denied.status, 400);
    const auth = await request(
      g.publicPort,
      "/oauth/mcp/authorize?" +
        new URLSearchParams({ redirect_uri: redirect, resource: origin + scope }),
    );
    NodeAssert.equal(auth.status, 200);
    const ticket = /ticket=([A-Za-z0-9_-]+)/.exec(auth.body)[1];
    const local = await request(g.approvalPort, "/approve?ticket=" + ticket, undefined, true);
    const csrf = /name='csrf' value='([^']+)'/.exec(local.body)[1];
    const form = new URLSearchParams({
      ticket,
      csrf,
      access: "approval-required",
      decision: "approve",
      code: "fixture-code",
    }).toString();
    let approved;
    if (process.env.T3_GEMINI_BROWSER_SMOKE === "1") {
      const require = NodeModule.createRequire(
        new URL("../../apps/desktop/package.json", import.meta.url),
      );
      const { chromium } = require("playwright-core");
      const browser = await chromium.launch({
        executablePath:
          process.env.T3_MANAGER_CHROME ??
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        headless: true,
      });
      try {
        const tab = await browser.newPage();
        await tab.goto("http://127.0.0.1:" + g.approvalPort + "/approve?ticket=" + ticket);
        await tab.locator("select[name=access]").selectOption("approval-required");
        await tab.locator("input[name=code]").fill("fixture-code");
        const [post] = await Promise.all([
          tab.waitForResponse(
            (r) => r.request().method() === "POST" && r.url().endsWith("/approve"),
          ),
          tab.getByRole("button", { name: "Approve", exact: true }).click(),
        ]);
        console.info(
          "Browser consent Origin:",
          await post.request().headerValue("origin"),
          "HTTP",
          post.status(),
        );
        approved = {
          status: post.status(),
          body: await post.text(),
          headers: await post.allHeaders(),
        };
      } finally {
        await browser.close();
      }
    } else {
      approved = await request(g.approvalPort, "/approve", form, true);
    }
    NodeAssert.equal(approved.status, 200);
    // A same-origin form must retain its Origin in real browsers without
    // exposing its ticket as a cross-origin Referer.
    NodeAssert.equal(local.headers["referrer-policy"], "same-origin");
    NodeAssert.match(approved.body, /Continue to Gemini/);
    const link = /href='([^']+)'/.exec(approved.body)[1].replaceAll("&amp;", "&");
    const callback = new URL(link);
    NodeAssert.equal(callback.origin, "https://" + googleHosts[0]);
    NodeAssert.equal(callback.pathname, new URL(redirect).pathname);
    NodeAssert.equal(callback.searchParams.get("iss"), origin + scope);
    NodeAssert.match(approved.headers["content-security-policy"], /form-action 'self'/);
    const token = await request(
      g.publicPort,
      "/oauth/mcp/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: redirect,
        resource: origin + scope,
      }).toString(),
    );
    NodeAssert.equal(token.status, 200);
    NodeAssert.equal(new URLSearchParams(seen.at(-1).raw).get("resource"), origin + "/mcp");
  },
);
