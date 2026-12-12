// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real ES256 proof fixtures.
import * as NodeCrypto from "node:crypto";
import {
  computeDpopJwkThumbprint,
  computeDpopAccessTokenHash,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  type AuthCreatePairingCredentialInput,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import * as McpOAuthHttp from "./mcpOAuthHttp.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";

class AuthTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" });
const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
// Each router gets its own database; the capture hands that router's EnvironmentAuth to its test.
const makeLayerRoutes = (capture: (auth: EnvironmentAuth.EnvironmentAuth["Service"]) => void) =>
  Layer.mergeAll(
    Layer.effectDiscard(
      EnvironmentAuth.EnvironmentAuth.pipe(Effect.tap((auth) => Effect.sync(() => capture(auth)))),
    ),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provideMerge(layerEnvironmentAuth),
    Layer.provide(layerConfig),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const ORIGIN = "https://box.example.ts.net";
const REDIRECT = "http://localhost/callback";
const verifier = "a".repeat(43) + "-verifier-for-tests";
/** base64url(SHA-256(verifier)), the S256 challenge for `verifier`. */
const challenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";

/** Requests as they arrive behind an https proxy: plain http with the public Host. */
const at = (path: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1${path}`, {
    ...init,
    headers: { host: "box.example.ts.net", "x-forwarded-proto": "https", ...init?.headers },
  });
const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});

type Handler = (request: Request) => Effect.Effect<Response>;

const withRoutes = <A, E>(
  use: (handler: Handler, auth: EnvironmentAuth.EnvironmentAuth["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const context = Context.make(Crypto.Crypto, crypto);
    let routerAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
    const layerRoutes = makeLayerRoutes((auth) => {
      routerAuth = auth;
    });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (web) =>
        Effect.gen(function* () {
          const handler: Handler = (request) => Effect.promise(() => web.handler(request, context));
          // The router builds its layer on first request; a metadata read warms it.
          yield* handler(at("/.well-known/oauth-authorization-server"));
          return yield* use(handler, routerAuth!);
        }),
      (web) => Effect.promise(() => web.dispose()),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>);

const postJson = (path: string, body: unknown, cookie?: string) =>
  at(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: encodeJson(body),
  });

/** What the approval page posts: the agent's request plus the user's choice. */
const decide = (
  handler: Handler,
  authorization: Record<string, string>,
  decision: Record<string, string>,
  cookie?: string,
) =>
  handler(postJson("/oauth/mcp/decision", { authorization, decision }, cookie)).pipe(
    Effect.flatMap((response) =>
      json<{ redirectTo?: string; message?: string }>(response).pipe(
        Effect.map((payload) => ({ status: response.status, ...payload })),
      ),
    ),
  );

const register = (handler: Handler, redirect = REDIRECT) =>
  handler(
    at("/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeJson({
        client_name: "Claude Code",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );

const registeredClientId = (handler: Handler) =>
  register(handler).pipe(
    Effect.flatMap((response) => json<{ client_id: string }>(response)),
    Effect.map((body) => body.client_id),
  );

const authorizeParams = (clientId: string, redirect = "http://localhost:51234/callback") => ({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "state-1",
  resource: `${ORIGIN}/mcp`,
});

it.live("derives discovery metadata from the origin the client reached", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const resource = yield* handler(at("/.well-known/oauth-protected-resource/mcp"));
      expect(yield* json<unknown>(resource)).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
        resource_name: "Sphere Agent Hub",
      });
      const server = yield* json<unknown>(
        yield* handler(at("/.well-known/oauth-authorization-server")),
      );
      expect(server).toMatchObject({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/mcp/authorize`,
        token_endpoint: `${ORIGIN}/oauth/mcp/token`,
        registration_endpoint: `${ORIGIN}/oauth/mcp/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }),
  ),
);

it.live("registers all six Google callback URIs and refuses unregistered redirects", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const redirects = [
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture",
        "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-fixture",
        "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-fixture",
        "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-fixture",
        "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-fixture",
        "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-fixture",
      ];
      const registered = yield* handler(
        postJson("/oauth/mcp/register", {
          client_name: "Google",
          redirect_uris: redirects,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      );
      expect(registered.status).toBe(201);
      const result = yield* json<{
        client_id: string;
        redirect_uris: string[];
        token_endpoint_auth_method: string;
      }>(registered);
      expect(result.redirect_uris).toEqual(redirects);
      expect(result.token_endpoint_auth_method).toBe("none");
      for (const redirect of redirects) {
        const response = yield* handler(
          at(
            "/oauth/mcp/authorize?" +
              new URLSearchParams(authorizeParams(result.client_id, redirect)).toString(),
          ),
        );
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toContain("/connect-agent?");
      }
      const invalid = yield* handler(
        at(
          "/oauth/mcp/authorize?" +
            new URLSearchParams(
              authorizeParams(result.client_id, redirects[0]! + "-other"),
            ).toString(),
        ),
      );
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get("location")).toBeNull();
      const excessive = yield* handler(
        postJson("/oauth/mcp/register", {
          redirect_uris: [...redirects, "https://chatgpt.com/connector_platform_oauth_redirect"],
        }),
      );
      expect(excessive.status).toBe(400);
      expect(yield* json<unknown>(excessive)).toMatchObject({ error: "invalid_redirect_uri" });
    }),
  ),
);

it.live("registers loopback and https clients and never redirects for an unverified client", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      for (const refused of [
        "http://bot.example/callback",
        "https://user:pass@bot.example/callback",
        "https://bot.example/callback#",
        "http://localhost/callback#",
        "javascript:alert(1)",
      ]) {
        const response = yield* register(handler, refused);
        expect(response.status).toBe(400);
        expect(yield* json<unknown>(response)).toMatchObject({ error: "invalid_redirect_uri" });
      }

      const registered = yield* register(handler);
      expect(registered.status).toBe(201);
      const { client_id: clientId } = (yield* json<unknown>(registered)) as { client_id: string };

      const forged = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(authorizeParams(`${clientId.split(".")[0]}.forged`))}`,
        ),
      );
      expect(forged.status).toBe(400);
      expect(forged.headers.get("location")).toBeNull();

      const unregistered = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(
            authorizeParams(clientId, "http://localhost:51234/elsewhere"),
          )}`,
        ),
      );
      expect(unregistered.status).toBe(400);
      expect(unregistered.headers.get("location")).toBeNull();

      // A valid request is handed to the web app's approval page, query intact.
      const query = new URLSearchParams(authorizeParams(clientId)).toString();
      const handoff = yield* handler(at(`/oauth/mcp/authorize?${query}`));
      expect(handoff.status).toBe(302);
      expect(handoff.headers.get("location")).toBe(`/connect-agent?${query}`);
      const details = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(clientId)),
      ).pipe(Effect.flatMap(json<Record<string, unknown>>));
      expect(details).toEqual({
        clientName: "Claude Code",
        redirectHost: "localhost:51234",
        environmentHost: "box.example.ts.net",
      });

      // The approval endpoints re-check the request: a forged client gets a message, not a URL.
      const forgedDetails = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(`${clientId.split(".")[0]}.forged`)),
      );
      expect(forgedDetails.status).toBe(400);
      expect(yield* json<Record<string, unknown>>(forgedDetails)).not.toHaveProperty("redirectTo");
    }),
  ),
);

it.live("signs in with a pairing code and issues a token only /mcp accepts", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);

      const wrongCode = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: "nope",
      });
      expect(wrongCode.status).toBe(400);
      expect(wrongCode.message).toContain("unknown, expired, or already used");

      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: pairing.credential,
      });
      expect(approved.status).toBe(200);
      const callback = new URL(approved.redirectTo!);
      expect(callback.origin).toBe("http://localhost:51234");
      expect(callback.searchParams.get("state")).toBe("state-1");
      expect(callback.searchParams.get("iss")).toBe(ORIGIN);
      const code = callback.searchParams.get("code")!;

      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        );
      const tokenResponse = yield* exchange(verifier);
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as {
        access_token: string;
        scope: string;
      };
      expect(token.scope).toBe("orchestration:read orchestration:operate");

      // Codes are single use.
      expect((yield* exchange(verifier)).status).toBe(400);

      const client = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(client).toMatchObject({ label: "Claude Code", access: "auto" });

      // The approved resource is not interchangeable with another origin
      // routed to the same local environment.
      const crossOrigin = yield* auth
        .authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", {
              headers: {
                host: "other.example.ts.net",
                authorization: `Bearer ${token.access_token}`,
              },
            }),
          ),
        )
        .pipe(Effect.result);
      expect(crossOrigin._tag).toBe("Failure");
      const stillAuthorized = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(stillAuthorized.sessionId).toBe(client.sessionId);

      // The same token is refused by the rest of the environment.
      const session = yield* handler(
        at("/api/auth/session", { headers: { authorization: `Bearer ${token.access_token}` } }),
      );
      expect(yield* json<unknown>(session)).toMatchObject({ authenticated: false });
      const ticket = yield* handler(
        at("/api/auth/websocket-ticket", {
          method: "POST",
          headers: { authorization: `Bearer ${token.access_token}` },
        }),
      );
      expect(ticket.status).toBe(401);
      yield* auth.revokeSession(client.sessionId);
      const revoked = yield* auth
        .authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
          ),
        )
        .pipe(Effect.result);
      expect(revoked._tag).toBe("Failure");
    }),
  ),
);

it.live("signs in a hosted agent with an https callback that asked for a client secret", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const callbackUrl = "https://bot.example/oauth/callback";
      const registered = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            client_name: "Hosted bot",
            redirect_uris: [callbackUrl],
            token_endpoint_auth_method: "client_secret_post",
          }),
        }),
      );
      expect(registered.status).toBe(201);
      const client = (yield* json<unknown>(registered)) as {
        client_id: string;
        token_endpoint_auth_method: string;
      };
      // Registered as a public client: PKCE, not a secret, proves it at the token endpoint.
      expect(client.token_endpoint_auth_method).toBe("none");

      const params = authorizeParams(client.client_id, callbackUrl);
      const details = yield* handler(postJson("/oauth/mcp/approval", params)).pipe(
        Effect.flatMap(json<Record<string, unknown>>),
      );
      expect(details).toMatchObject({ clientName: "Hosted bot", redirectHost: "bot.example" });

      const pairing = yield* auth.issuePairingCredential();
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const callback = new URL(approved.redirectTo!);
      expect(`${callback.origin}${callback.pathname}`).toBe(callbackUrl);

      const tokenResponse = yield* handler(
        at(
          "/oauth/mcp/token",
          form({
            grant_type: "authorization_code",
            code: callback.searchParams.get("code")!,
            redirect_uri: callbackUrl,
            client_id: client.client_id,
            // Sent by a client that asked for one; there is none to check.
            client_secret: "unused",
            code_verifier: verifier,
          }),
        ),
      );
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as { access_token: string };
      const signedIn = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(signedIn).toMatchObject({ label: "Hosted bot", access: "approval-required" });
    }),
  ),
);

it.live("rejects a wrong PKCE verifier and spends the code", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const code = new URL(approved.redirectTo!).searchParams.get("code")!;
      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
            }),
          ),
        );
      const wrong = yield* exchange("b".repeat(64));
      expect(wrong.status).toBe(400);
      expect(yield* json<unknown>(wrong)).toMatchObject({ error: "invalid_grant" });
      expect((yield* exchange(verifier)).status).toBe(400);
    }),
  ),
);

it.live(
  "denies and refuses codes bound to another client's key or without the scopes it grants",
  () =>
    withRoutes((handler, auth) =>
      Effect.gen(function* () {
        const clientId = yield* registeredClientId(handler);
        const params = authorizeParams(clientId);

        const denied = yield* decide(handler, params, { _tag: "deny" });
        const deniedUrl = new URL(denied.redirectTo!);
        expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
        expect(deniedUrl.searchParams.get("state")).toBe("state-1");

        const approveWith = (code: string) =>
          decide(handler, params, { _tag: "pairing-code", access: "auto", code });

        // A T3 Connect code is bound to a device key: refused, and still usable by its device.
        const bound = yield* auth.createPairingLink({
          proofKeyThumbprint: "device-key-thumbprint",
        });
        expect((yield* approveWith(bound.credential)).status).toBe(400);
        const stillValid = yield* auth
          .exchangeBootstrapCredentialForAccessToken(
            bound.credential,
            undefined,
            { deviceType: "mobile" },
            { proofKeyThumbprint: "device-key-thumbprint" },
          )
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        expect(stillValid).toBe(true);

        const readOnly = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const readOnlyResponse = yield* approveWith(readOnly.credential);
        expect(readOnlyResponse.status).toBe(400);
        expect(readOnlyResponse.message).toContain("cannot grant this access");
        const operator = yield* auth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });
        const operatorFull = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "full-access",
          code: operator.credential,
        });
        expect(operatorFull.status).toBe(400);

        // A read-only code can approve read-only access.
        const readOnlyCode = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const readOnlyApproval = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "read-only",
          code: readOnlyCode.credential,
        });
        expect(readOnlyApproval.status).toBe(200);
        const readOnlyToken = yield* handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code: new URL(readOnlyApproval.redirectTo!).searchParams.get("code")!,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: verifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        ).pipe(Effect.flatMap(json<{ access_token: string; scope: string }>));
        expect(readOnlyToken.scope).toBe("orchestration:read");
        const readOnlyClient = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { headers: { authorization: `Bearer ${readOnlyToken.access_token}` } }),
          ),
        );
        expect(readOnlyClient.access).toBe("read-only");
      }),
    ),
);

it.live("one-click approves only access the browser session holds the scopes for", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const params = authorizeParams(clientId);
      // Signs a browser in through the real route and returns its session cookie.
      const browserCookie = (scopes: NonNullable<AuthCreatePairingCredentialInput["scopes"]>) =>
        Effect.gen(function* () {
          const pairing = yield* auth.issuePairingCredential({ scopes });
          const response = yield* handler(
            at("/api/auth/browser-session", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeJson({ credential: pairing.credential }),
            }),
          );
          return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        });
      const details = (cookie: string) =>
        handler(postJson("/oauth/mcp/approval", params, cookie)).pipe(
          Effect.flatMap(json<{ csrfToken?: string; oneClickAccess?: ReadonlyArray<string> }>),
        );

      const admin = yield* browserCookie([...AuthAdministrativeScopes]);
      const adminDetails = yield* details(admin);
      expect(adminDetails.csrfToken).toEqual(expect.any(String));
      expect(adminDetails.oneClickAccess).toEqual([
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      const changedState = yield* decide(
        handler,
        { ...params, state: "different-state" },
        { _tag: "browser-session", access: "auto", csrfToken: adminDetails.csrfToken! },
        admin,
      );
      expect(changedState.status).toBe(400);
      const changedResource = yield* handler(
        at("/oauth/mcp/decision", {
          method: "POST",
          headers: {
            host: "alternate.example.ts.net",
            "content-type": "application/json",
            cookie: admin,
          },
          body: encodeJson({
            authorization: { ...params, resource: "https://alternate.example.ts.net/mcp" },
            decision: {
              _tag: "browser-session",
              access: "auto",
              csrfToken: adminDetails.csrfToken!,
            },
          }),
        }),
      );
      expect(changedResource.status).toBe(400);
      const oneClick = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: adminDetails.csrfToken! },
        admin,
      );
      expect(new URL(oneClick.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));

      // access:write alone cannot hand an agent thread control it does not hold.
      const accessOnly = yield* browserCookie(["access:read", "access:write"]);
      expect((yield* details(accessOnly)).csrfToken).toBeUndefined();
      const forged = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: "forged" },
        accessOnly,
      );
      expect(forged.status).toBe(400);
      expect(forged.message).toContain("Enter a pairing code instead");

      // A session that can read but not operate threads may approve read-only access only.
      const reader = yield* browserCookie(["access:write", "orchestration:read"]);
      const readerDetails = yield* details(reader);
      expect(readerDetails.csrfToken).toEqual(expect.any(String));
      // The page shows the pairing-code field for anything above read only.
      expect(readerDetails.oneClickAccess).toEqual(["read-only"]);
      const tooBroad = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(tooBroad.status).toBe(400);
      const readOnly = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "read-only", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(new URL(readOnly.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));
    }),
  ),
);

it("matches loopback redirects on everything but the port, and https redirects exactly", () => {
  const matches = McpOAuth.redirectMatches;
  expect(matches("http://localhost/callback", "http://localhost:9/callback")).toBe(true);
  expect(matches("http://127.0.0.1:1/callback", "http://127.0.0.1:2/callback")).toBe(true);
  expect(matches("http://localhost/callback", "http://127.0.0.1/callback")).toBe(false);
  expect(matches("http://localhost/callback", "https://localhost/callback")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb")).toBe(true);
  expect(matches("https://bot.example/cb", "https://bot.example:8443/cb")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb?x=1")).toBe(false);
  expect(matches("https://bot.example/cb", "https://evil.example/cb")).toBe(false);
});

it.live("P2 refuses ambiguous OAuth resource URIs before approval", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      for (const resource of [
        ORIGIN + "/mcp?unexpected=1",
        ORIGIN + "/mcp#",
        ORIGIN + "/mcp/",
        "https://user:password@box.example.ts.net/mcp",
      ]) {
        const response = yield* handler(
          postJson("/oauth/mcp/approval", { ...authorizeParams(clientId), resource }),
        );
        const payload = yield* json<{ redirectTo?: string }>(response);
        expect(new URL(payload.redirectTo!).searchParams.get("error")).toBe("invalid_target");
      }
    }),
  ),
);

it.live(
  "P2 rotates refresh tokens with stable grant ownership, rejects foreign grants and revokes on replay",
  () =>
    withRoutes((handler, auth) =>
      Effect.gen(function* () {
        const clientId = yield* registeredClientId(handler);
        const params = authorizeParams(clientId);
        const pairing = yield* auth.issuePairingCredential();
        const approved = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "read-only",
          code: pairing.credential,
        });
        const exchange = (fields: Record<string, string>) =>
          handler(at("/oauth/mcp/token", form(fields)));
        const initial = yield* exchange({
          grant_type: "authorization_code",
          code: new URL(approved.redirectTo!).searchParams.get("code")!,
          client_id: clientId,
          redirect_uri: params.redirect_uri,
          code_verifier: verifier,
          resource: params.resource,
        });
        expect(initial.status).toBe(200);
        type Tokens = {
          access_token: string;
          refresh_token: string;
          scope: string;
          expires_in: number;
        };
        const first = yield* json<Tokens>(initial);
        expect(first.refresh_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(first.expires_in).toBeLessThanOrEqual(86400);
        const authenticate = (token: string) =>
          auth.authenticateMcpClient(
            HttpServerRequest.fromWeb(
              at("/mcp", { headers: { authorization: "Bearer " + token } }),
            ),
          );
        const owner = yield* authenticate(first.access_token);
        const refresh = (token: string, fields: Record<string, string> = {}) =>
          exchange({
            grant_type: "refresh_token",
            client_id: clientId,
            resource: params.resource,
            refresh_token: token,
            ...fields,
          });
        const foreign = yield* register(handler, "https://foreign.example/cb").pipe(
          Effect.flatMap(json<{ client_id: string }>),
        );
        expect((yield* refresh(first.refresh_token, { client_id: foreign.client_id })).status).toBe(
          400,
        );
        expect(
          (yield* refresh(first.refresh_token, { resource: "https://other.example/mcp" })).status,
        ).toBe(400);
        const rotated = yield* refresh(first.refresh_token);
        expect(rotated.status).toBe(200);
        const second = yield* json<Tokens>(rotated);
        expect(second.refresh_token).not.toBe(first.refresh_token);
        expect(second.access_token).not.toBe(first.access_token);
        expect(second.scope).toBe("orchestration:read");
        expect((yield* authenticate(second.access_token)).sessionId).toBe(owner.sessionId);
        expect((yield* refresh(first.refresh_token)).status).toBe(400);
        expect((yield* authenticate(second.access_token).pipe(Effect.result))._tag).toBe("Failure");
        expect((yield* refresh(second.refresh_token)).status).toBe(400);
      }),
    ),
);

it.live("P2 device-bound grants require the correct proof at exchange, MCP use and refresh", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const keys = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
      const publicJwk = keys.publicKey.export({ format: "jwk" }) as DpopPublicJwk;
      const thumb = computeDpopJwkThumbprint(publicJwk);
      const proof = (url: string, accessToken?: string, key = keys) => {
        const header = Buffer.from(
          encodeJson({
            typ: "dpop+jwt",
            alg: "ES256",
            jwk: key.publicKey.export({ format: "jwk" }),
          }),
        ).toString("base64url");
        const payload = Buffer.from(
          encodeJson({
            htm: "POST",
            htu: url,
            jti: NodeCrypto.randomUUID(),
            iat: Math.floor(now / 1000),
            ...(accessToken ? { ath: computeDpopAccessTokenHash(accessToken) } : {}),
          }),
        ).toString("base64url");
        const signature = NodeCrypto.sign("sha256", Buffer.from(header + "." + payload), {
          key: key.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        return header + "." + payload + "." + signature;
      };
      const clientId = yield* registeredClientId(handler);
      const params = { ...authorizeParams(clientId), dpop_jkt: thumb };
      const exchange = (fields: Record<string, string>, dpop?: string) =>
        handler(
          at("/oauth/mcp/token", {
            ...form(fields),
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              ...(dpop ? { dpop } : {}),
            },
          }),
        );
      const code = () =>
        Effect.gen(function* () {
          const pairing = yield* auth.issuePairingCredential();
          const approved = yield* decide(handler, params, {
            _tag: "pairing-code",
            access: "read-only",
            code: pairing.credential,
          });
          return new URL(approved.redirectTo!).searchParams.get("code")!;
        });
      const grant = (code: string) => ({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: params.redirect_uri,
        code_verifier: verifier,
        resource: params.resource,
      });
      expect((yield* exchange(grant(yield* code()))).status).toBe(400);
      const foreign = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
      expect(
        (yield* exchange(
          grant(yield* code()),
          proof(ORIGIN + "/oauth/mcp/token", undefined, foreign),
        )).status,
      ).toBe(400);
      const issued = yield* exchange(grant(yield* code()), proof(ORIGIN + "/oauth/mcp/token"));
      expect(issued.status).toBe(200);
      const tokens = yield* json<{
        access_token: string;
        refresh_token: string;
        token_type: string;
      }>(issued);
      expect(tokens.token_type).toBe("DPoP");
      const authenticate = (authorization: string, dpop?: string) =>
        auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { method: "POST", headers: { authorization, ...(dpop ? { dpop } : {}) } }),
          ),
        );
      expect((yield* authenticate("Bearer " + tokens.access_token).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const mcpProof = proof(params.resource, tokens.access_token);
      const owner = yield* authenticate("DPoP " + tokens.access_token, mcpProof);
      expect(
        (yield* authenticate("DPoP " + tokens.access_token, mcpProof).pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* authenticate(
          "DPoP " + tokens.access_token,
          proof(params.resource, tokens.access_token, foreign),
        ).pipe(Effect.result))._tag,
      ).toBe("Failure");
      const refresh = {
        grant_type: "refresh_token",
        client_id: clientId,
        resource: params.resource,
        refresh_token: tokens.refresh_token,
      };
      expect((yield* exchange(refresh)).status).toBe(400);
      expect(
        (yield* exchange(refresh, proof(ORIGIN + "/oauth/mcp/token", undefined, foreign))).status,
      ).toBe(400);
      const rotated = yield* exchange(refresh, proof(ORIGIN + "/oauth/mcp/token"));
      expect(rotated.status).toBe(200);
      const next = yield* json<typeof tokens>(rotated);
      expect(next.token_type).toBe("DPoP");
      expect(
        (yield* authenticate(
          "DPoP " + next.access_token,
          proof(params.resource, next.access_token),
        )).sessionId,
      ).toBe(owner.sessionId);
    }),
  ),
);
