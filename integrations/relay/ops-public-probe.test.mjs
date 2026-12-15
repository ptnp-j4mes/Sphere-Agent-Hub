import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { publicUrls } from "./protocol.mjs";
import { probePublicMcp, probeCentralMcp } from "./ops-public-probe.mjs";
const host = "probe.example.com",
  scope = "/fixture/" + "a".repeat(43),
  urls = publicUrls(host, scope);
const responses = () =>
  new Map([
    [
      urls.metadata,
      {
        status: 200,
        body: JSON.stringify({ resource: urls.resource, authorization_servers: [urls.issuer] }),
      },
    ],
    [
      urls.authorizationMetadata,
      {
        status: 200,
        body: JSON.stringify({
          issuer: urls.issuer,
          authorization_endpoint: urls.issuer + "/oauth/mcp/authorize",
          token_endpoint: urls.issuer + "/oauth/mcp/token",
          registration_endpoint: urls.issuer + "/oauth/mcp/register",
        }),
      },
    ],
    [
      urls.resource,
      {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="' + urls.metadata + '"' },
        body: "Authentication required",
      },
    ],
  ]);
NodeTest.test(
  "P9 external probe checks scoped metadata and auth challenge without credentials or route disclosure",
  async () => {
    const data = responses(),
      calls = [];
    const result = await probePublicMcp(host, scope, async (url) => {
      calls.push(url);
      return data.get(url);
    });
    NodeAssert.equal(result.status, "ok");
    NodeAssert.equal(calls.length, 3);
    NodeAssert.equal(result.authenticatedMcpVerified, false);
    NodeAssert.ok(!JSON.stringify(result).includes(scope));
    NodeAssert.ok(!JSON.stringify(result).includes(host));
  },
);
NodeTest.test(
  "P9 external probe fails closed on wrong issuer, cross-tenant challenge, redirects and unreachable endpoint",
  async () => {
    for (const mutate of [
      (m) =>
        m.set(urls.metadata, {
          status: 200,
          body: '{"resource":"https://evil.example","authorization_servers":[]}',
        }),
      (m) => m.set(urls.authorizationMetadata, { status: 302, body: "redirect" }),
      (m) =>
        m.set(urls.resource, {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="https://evil.example"' },
        }),
      (m) => m.set(urls.resource, { status: 200, body: "unexpected anonymous access" }),
      (m) => m.delete(urls.resource),
    ]) {
      const data = responses();
      mutate(data);
      const result = await probePublicMcp(host, scope, async (url) => {
        const r = data.get(url);
        if (!r) throw Error("fixture unavailable");
        return r;
      });
      NodeAssert.equal(result.status, "failed");
    }
  },
);

NodeTest.test(
  "Central discovery requires the explicit broker marker, not a legacy root",
  async () => {
    const root = publicUrls(host);
    const response = (marker) => async (url) => {
      if (url === root.metadata)
        return {
          status: 200,
          body: JSON.stringify({
            resource: root.resource,
            authorization_servers: [root.issuer],
            ...(marker === undefined ? {} : { sah_central_gateway_version: marker }),
          }),
        };
      if (url === root.authorizationMetadata)
        return {
          status: 200,
          body: JSON.stringify({
            issuer: root.issuer,
            authorization_endpoint: root.issuer + "/oauth/mcp/authorize",
            token_endpoint: root.issuer + "/oauth/mcp/token",
            registration_endpoint: root.issuer + "/oauth/mcp/register",
          }),
        };
      if (url === root.resource)
        return {
          status: 401,
          headers: {
            "www-authenticate": 'Bearer resource_metadata="' + root.metadata + '"',
          },
          body: "",
        };
      throw Error("Unexpected URL");
    };
    for (const marker of [undefined, "1", 0, 2])
      NodeAssert.equal((await probeCentralMcp(host, response(marker))).status, "failed");
    NodeAssert.equal((await probePublicMcp(host, "", response(undefined))).status, "ok");
    const verified = await probeCentralMcp(host, response(1));
    NodeAssert.equal(verified.status, "ok");
    NodeAssert.equal(verified.authenticatedMcpVerified, false);
  },
);
