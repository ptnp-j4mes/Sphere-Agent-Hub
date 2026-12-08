import * as NodeTest from "node:test";
import * as NodeModule from "node:module";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";
import { callbackOK, createNativeGateway } from "./native-gateway.mjs";
const googleHosts = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
];
const redirect = "https://" + googleHosts[0] + "/r/user_bound_custom-mcp-fixture";
const chatgpt = "https://chatgpt.com/connector/oauth/test";
NodeTest.test(
  "VFX integrity failures disable decoration rather than running unverified code",
  async (t) => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-vfx-integrity-"));
    t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
    const modulePath = NodePath.join(dir, "approval-vfx.mjs");
    await NodeFSP.copyFile(new URL("./approval-vfx.mjs", import.meta.url), modulePath);
    const url = NodeURL.pathToFileURL(modulePath).href;
    const missing = await import(url + "?missing");
    NodeAssert.equal(missing.approvalVfxReady, false);
    NodeAssert.equal(missing.approvalVfxDocument("http://127.0.0.1:12345"), null);
    await NodeFSP.writeFile(
      NodePath.join(dir, "sakuga-vfx-core.js.txt"),
      "window.untrusted = true;",
    );
    const altered = await import(url + "?altered");
    NodeAssert.equal(altered.approvalVfxReady, false);
    NodeAssert.equal(altered.approvalVfxDocument("http://127.0.0.1:12345"), null);
  },
);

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
    const localOrigin = "http://127.0.0.1:" + g.approvalPort;
    const scripts = [...local.body.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    NodeAssert.equal(scripts.length, 1);
    const parentScript = scripts[0][1];
    const parentHash = NodeCrypto.createHash("sha256").update(parentScript).digest("base64");
    NodeAssert.ok(
      local.headers["content-security-policy"].includes("script-src 'sha256-" + parentHash + "'"),
    );
    NodeAssert.ok(
      local.headers["content-security-policy"].includes(
        "frame-src " + localOrigin + "/approval-vfx",
      ),
    );
    NodeAssert.match(local.body, /sandbox='allow-scripts' referrerpolicy='no-referrer'/);
    NodeAssert.doesNotMatch(
      local.body,
      /allow-same-origin|allow-forms|allow-popups|allow-top-navigation|window\.SakugaFX/,
    );
    NodeAssert.doesNotMatch(
      parentScript,
      /pairing-code|csrf|ticket|\.value\b|inputEvent|fetch\(|requestSubmit|preventDefault|addEventListener\("message"/,
    );
    NodeAssert.match(parentScript, /postMessage\(\{ type: "t3-approval-vfx", kind \}, "\*"\)/);
    NodeAssert.match(auth.headers["content-security-policy"], /script-src 'none'/);
    NodeAssert.doesNotMatch(auth.body, /<script|<iframe/i);
    const directVfx = await request(g.approvalPort, "/approval-vfx", undefined, true);
    NodeAssert.equal(directVfx.status, 404);
    const publicVfx = await request(g.publicPort, "/approval-vfx");
    NodeAssert.equal(publicVfx.status, 404);
    const iframeHeaders = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
    NodeAssert.equal(
      (await request(g.approvalPort, "/approval-vfx?x=1", undefined, true, iframeHeaders)).status,
      404,
    );
    NodeAssert.equal(
      (
        await request(g.approvalPort, "/approval-vfx", undefined, true, {
          ...iframeHeaders,
          "sec-fetch-site": "cross-site",
        })
      ).status,
      404,
    );
    const vfx = await request(g.approvalPort, "/approval-vfx", undefined, true, iframeHeaders);
    NodeAssert.equal(vfx.status, 200);
    const vfxCsp = vfx.headers["content-security-policy"];
    NodeAssert.match(vfxCsp, /sandbox allow-scripts/);
    NodeAssert.match(vfxCsp, /connect-src 'none'/);
    NodeAssert.match(vfxCsp, /form-action 'none'/);
    NodeAssert.match(vfxCsp, /frame-src 'none'/);
    NodeAssert.ok(vfxCsp.includes("frame-ancestors " + localOrigin));
    NodeAssert.doesNotMatch(vfxCsp, /allow-same-origin|allow-forms|unsafe-eval/);
    const childScripts = [...vfx.body.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    NodeAssert.equal(childScripts.length, 2);
    NodeAssert.equal(
      NodeCrypto.createHash("sha256").update(childScripts[0][1]).digest("hex"),
      "416ba34928fde41aa47011fca8cb1c262da285c7df23a8da305e2bdac0f5eb95",
    );
    for (const [, script] of childScripts) {
      NodeAssert.ok(
        vfxCsp.includes(
          "'sha256-" + NodeCrypto.createHash("sha256").update(script).digest("base64") + "'",
        ),
      );
    }
    for (const secret of [ticket, csrf, redirect, origin + scope, untrustedName]) {
      NodeAssert.ok(!vfx.body.includes(secret));
    }
    NodeAssert.doesNotMatch(vfx.body, /<form|<input|<iframe|<script[^>]+src=/i);
    NodeAssert.ok(
      local.headers["content-security-policy"].includes("style-src 'sha256-" + cssHash + "'"),
    );
    NodeAssert.doesNotMatch(local.headers["content-security-policy"], /unsafe-inline|unsafe-eval/);
    NodeAssert.match(local.headers["content-security-policy"], /frame-ancestors 'none'/);
    NodeAssert.equal(local.headers["x-frame-options"], "DENY");
    NodeAssert.equal(local.headers["cache-control"], "no-store");
    NodeAssert.match(local.headers["permissions-policy"], /camera=\(\)/);
    NodeAssert.doesNotMatch(local.body, /<script[^>]+src=|<link|<object|<embed/i);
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
        const frame = tab
          .frames()
          .find((candidate) => candidate.url() === localOrigin + "/approval-vfx");
        NodeAssert.ok(frame);
        await frame.waitForFunction(() => Boolean(window.SakugaFX));
        NodeAssert.equal(await tab.evaluate(() => typeof window.SakugaFX), "undefined");
        const isolation = await frame.evaluate(() => {
          let parentDomBlocked = false,
            storageBlocked = false;
          try {
            void window.parent.document;
          } catch {
            parentDomBlocked = true;
          }
          try {
            void localStorage.length;
          } catch {
            storageBlocked = true;
          }
          window.testEvents = [];
          window.addEventListener("message", (event) => window.testEvents.push(event.data));
          return {
            origin: window.origin,
            parentDomBlocked,
            storageBlocked,
            referrer: document.referrer,
            forms: document.forms.length,
          };
        });
        NodeAssert.deepEqual(isolation, {
          origin: "null",
          parentDomBlocked: true,
          storageBlocked: true,
          referrer: "",
          forms: 0,
        });
        NodeAssert.equal(
          await tab
            .locator("#approval-vfx")
            .evaluate((element) => getComputedStyle(element).pointerEvents),
          "none",
        );
        await tab.getByRole("radio", { name: /Supervised/ }).check();
        await frame.waitForFunction(
          () => window.testEvents.length === 1 && document.querySelector("canvas.sakuga-fx"),
        );
        NodeAssert.deepEqual(await frame.evaluate(() => window.testEvents), [
          { type: "t3-approval-vfx", kind: "select" },
        ]);
        // The vendor's canvas really drew pixels, rather than only loading.
        await frame.waitForFunction(() => {
          const canvas = document.querySelector("canvas.sakuga-fx");
          if (!canvas || !canvas.width || !canvas.height) return false;
          return canvas
            .getContext("2d")
            .getImageData(0, 0, canvas.width, canvas.height)
            .data.some((value, index) => index % 4 === 3 && value > 0);
        });
        // No password values, key events, or typing cadence reach the frame.
        await tab.locator("input[name=code]").pressSequentially("fixture-code", { delay: 10 });
        NodeAssert.equal(await frame.evaluate(() => window.testEvents.length), 1);
        await tab.locator("input[name=code]").clear();
        // Frame-origin messages cannot authorize or mutate the parent.
        await frame.evaluate(() =>
          window.parent.postMessage(
            { type: "t3-approval-vfx", kind: "approve", code: "forged" },
            "*",
          ),
        );
        NodeAssert.equal(await tab.locator("input[name=code]").inputValue(), "");
        // A real button press can animate, but a canceled pointer gesture
        // must never submit the native approval. Only fixed labels cross.
        const decisionsBefore = seen.length;
        for (const [label, kind] of [
          ["Approve", "press"],
          ["Reject", "reject"],
        ]) {
          const button = tab.getByRole("button", { name: label, exact: true });
          await button.scrollIntoViewIfNeeded();
          const bounds = await button.boundingBox();
          NodeAssert.ok(bounds);
          await tab.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
          await tab.mouse.down();
          await frame.waitForFunction(
            (expected) => window.testEvents.some((event) => event.kind === expected),
            kind,
          );
          await tab.mouse.move(1, 1);
          await tab.mouse.up();
        }
        NodeAssert.deepEqual(await frame.evaluate(() => window.testEvents), [
          { type: "t3-approval-vfx", kind: "select" },
          { type: "t3-approval-vfx", kind: "press" },
          { type: "t3-approval-vfx", kind: "reject" },
        ]);
        NodeAssert.equal(seen.length, decisionsBefore);
        // Browser-enforced connect-src must deny even loopback fetch from the opaque frame.
        const networkBlocked = await frame.evaluate(async (url) => {
          const violation = new Promise((resolve) => {
            document.addEventListener(
              "securitypolicyviolation",
              (event) => resolve(event.effectiveDirective),
              { once: true },
            );
            setTimeout(() => resolve("timeout"), 2000);
          });
          let refused = false;
          try {
            await fetch(url);
          } catch {
            refused = true;
          }
          return { refused, directive: await violation };
        }, localOrigin + "/approval-vfx");
        NodeAssert.deepEqual(networkBlocked, { refused: true, directive: "connect-src" });
        // This intentionally blocked fetch is the only expected CSP violation.
        NodeAssert.ok(errors.some((message) => /connect-src/.test(message)));
        for (const error of errors) {
          if (/content security policy/i.test(error)) {
            NodeAssert.match(error, /connect-src|Fetch API cannot load .* Refused to connect/);
          }
        }
        errors.length = 0;
        console.info(
          "Sakuga isolated canvas, opaque origin, no code events, blocked fetch and canceled presses: PASS",
        );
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
        NodeAssert.equal(await tab.locator(".vfx-stage").isVisible(), false);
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
        // Native rejection works with scripts disabled and the frame blocked.
        const fresh = await request(
          g.publicPort,
          "/oauth/mcp/authorize?" +
            new URLSearchParams({ redirect_uri: redirect, resource: origin + scope }),
        );
        const freshTicket = /ticket=([A-Za-z0-9_-]+)/.exec(fresh.body)[1];
        const fallback = await browser.newPage({ javaScriptEnabled: false });
        await fallback.route("**/approval-vfx", (route) => route.abort());
        await fallback.goto(localOrigin + "/approve?ticket=" + freshTicket);
        const [denied] = await Promise.all([
          fallback.waitForResponse(
            (response) =>
              response.request().method() === "POST" && response.url().endsWith("/approve"),
          ),
          fallback.getByRole("button", { name: "Reject", exact: true }).click(),
        ]);
        NodeAssert.equal(denied.status(), 200);
        NodeAssert.equal(JSON.parse(seen.at(-1).raw).decision._tag, "deny");
        await fallback.close();
        console.info("JavaScript-disabled native reject fallback: PASS");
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
    NodeAssert.match(approved.headers["content-security-policy"], /script-src 'none'/);
    NodeAssert.doesNotMatch(approved.body, /<script|<iframe/i);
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
