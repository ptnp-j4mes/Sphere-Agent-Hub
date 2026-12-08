import * as NodeTest from "node:test";
import * as NodeModule from "node:module";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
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
    const untrustedName = `\u202E\u200BGemini <script>alert(1)</script> ' " &`;
    let directCallback = null;
    let decisionCallback = redirect;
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
        res.writeHead(302, { location: directCallback ?? "/connect-agent?fixture=1" });
        res.end();
        return;
      } else if (url.pathname === "/oauth/mcp/approval") {
        data = { clientName: untrustedName, environmentHost: host };
      } else if (url.pathname === "/oauth/mcp/decision") {
        data = {
          redirectTo:
            decisionCallback + "?code=fixture&state=state&iss=" + encodeURIComponent(origin),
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
    const request = (port, p, body, local = false, overrides = {}) =>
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
        Object.assign(headers, overrides);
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
    const css = /<style>([\s\S]*?)<\/style>/.exec(local.body)[1];
    const cssHash = NodeCrypto.createHash("sha256").update(css).digest("base64");
    NodeAssert.match(local.headers["content-security-policy"], /script-src 'none'/);
    NodeAssert.ok(
      local.headers["content-security-policy"].includes("style-src 'sha256-" + cssHash + "'"),
    );
    NodeAssert.doesNotMatch(local.headers["content-security-policy"], /unsafe-inline|unsafe-eval/);
    NodeAssert.match(local.headers["content-security-policy"], /frame-ancestors 'none'/);
    NodeAssert.equal(local.headers["x-frame-options"], "DENY");
    NodeAssert.equal(local.headers["cache-control"], "no-store");
    NodeAssert.match(local.headers["permissions-policy"], /camera=\(\)/);
    NodeAssert.doesNotMatch(local.body, /<script|<iframe|<link/i);
    NodeAssert.match(local.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    NodeAssert.match(local.body, /self-declared, not verified/);
    NodeAssert.ok(!local.body.includes("\u202E") && !local.body.includes("\u200B"));
    NodeAssert.match(local.body, /name='access' value='read-only' checked/);
    NodeAssert.doesNotMatch(local.body, /value='full-access'/);
    NodeAssert.match(local.body, /type='password' name='code'/);
    NodeAssert.match(local.body, /formnovalidate>Reject/);
    NodeAssert.match(local.body, /prefers-reduced-motion/);
    const form = new URLSearchParams({
      ticket,
      csrf,
      access: "approval-required",
      decision: "approve",
      code: "fixture-code",
    }).toString();
    // Forged requests cannot reach the backend decision endpoint.
    const beforeForged = seen.length;
    for (const [payload, headers, status] of [
      [form, { origin: "https://attacker.invalid" }, 403],
      [form, { "content-type": "text/plain" }, 415],
      [form + "&unexpected=1", {}, 400],
      [form + "&access=full-access", {}, 400],
      [
        new URLSearchParams({
          ticket,
          csrf: "wrong",
          decision: "approve",
          access: "read-only",
          code: "fixture-code",
        }).toString(),
        {},
        403,
      ],
    ]) {
      const result = await request(g.approvalPort, "/approve", payload, true, headers);
      NodeAssert.equal(result.status, status);
    }
    NodeAssert.equal(seen.length, beforeForged);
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
        const errors = [];
        const approvalUrl = "http://127.0.0.1:" + g.approvalPort + "/approve?ticket=" + ticket;
        const observe = (tab) =>
          tab.on("console", (message) => {
            if (message.type() === "error") errors.push(message.text());
          });
        let tab = await browser.newPage();
        observe(tab);
        await tab.goto(approvalUrl);
        await tab.getByRole("radio", { name: /Supervised/ }).check();
        NodeAssert.equal(
          await tab.locator("input[name=access]:checked").inputValue(),
          "approval-required",
        );
        NodeAssert.equal(
          await tab.locator("main").evaluate((el) => getComputedStyle(el).borderTopLeftRadius),
          "26px",
        );
        if (process.env.T3_APPROVAL_SCREENSHOT) {
          await tab.screenshot({ path: process.env.T3_APPROVAL_SCREENSHOT, fullPage: true });
        }
        await tab.close();
        tab = await browser.newPage({
          viewport: { width: 390, height: 844 },
          reducedMotion: "reduce",
        });
        observe(tab);
        await tab.goto(approvalUrl);
        NodeAssert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        NodeAssert.equal(
          await tab.locator(".spark").evaluate((el) => getComputedStyle(el).animationName),
          "none",
        );
        await tab.getByRole("radio", { name: /Supervised/ }).check();
        if (process.env.T3_APPROVAL_SCREENSHOT) {
          await tab.screenshot({
            path: process.env.T3_APPROVAL_SCREENSHOT.replace(/\.png$/, "-mobile.png"),
            fullPage: true,
          });
        }
        NodeAssert.deepEqual(
          errors.filter((message) => /content security policy/i.test(message)),
          [],
        );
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
    const beforeReplay = seen.length;
    NodeAssert.equal((await request(g.approvalPort, "/approve", form, true)).status, 403);
    NodeAssert.equal(seen.length, beforeReplay);

    // Even an otherwise allowlisted callback cannot replace the original URI.
    for (const [original, replacement] of [
      [redirect, chatgpt],
      [chatgpt, redirect],
      [chatgpt, "https://chatgpt.com/connector/oauth/another"],
    ]) {
      const authPath =
        "/oauth/mcp/authorize?" +
        new URLSearchParams({ redirect_uri: original, resource: origin + scope });
      directCallback = replacement + "?code=fixture&iss=" + encodeURIComponent(origin);
      const direct = await request(g.publicPort, authPath);
      NodeAssert.equal(direct.status, 400);
      NodeAssert.equal(direct.headers.location, undefined);
      directCallback = null;
      const fresh = await request(g.publicPort, authPath);
      const freshTicket = /ticket=([A-Za-z0-9_-]+)/.exec(fresh.body)[1];
      const freshLocal = await request(
        g.approvalPort,
        "/approve?ticket=" + freshTicket,
        undefined,
        true,
      );
      const freshCsrf = /name='csrf' value='([^']+)'/.exec(freshLocal.body)[1];
      decisionCallback = replacement;
      const result = await request(
        g.approvalPort,
        "/approve",
        new URLSearchParams({
          ticket: freshTicket,
          csrf: freshCsrf,
          decision: "approve",
          access: "read-only",
          code: "fixture-code",
        }).toString(),
        true,
      );
      NodeAssert.equal(result.status, 400);
      NodeAssert.equal(result.headers.location, undefined);
      NodeAssert.match(result.body, /Approval not completed/);
      NodeAssert.doesNotMatch(result.body, /href=/);
    }
  },
);
