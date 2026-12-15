/** Native, local-only DC OAuth enrollment; no remote approval or workspace grant. */
import { config, endpoint } from "./state.mjs";
import { login } from "./oauth.mjs";
import { jsonResponse } from "./client.mjs";

const scopes = {
  "read-only": ["orchestration:read"],
  "approval-required": ["orchestration:read", "orchestration:operate"],
};
const pending = (f) => f?.phase === "starting" || f?.phase === "awaiting-approval";

export function createBridgePairing({
  dir,
  backendEndpoint,
  bearer,
  openAuthorization,
  signIn = login,
}) {
  let flow = null;
  const status = () => ({
    phase: flow?.phase ?? "idle",
    cleanupFailed: !!flow?.cleanupFailed,
  });
  async function request(f, route, payload) {
    if ((await backendEndpoint()) !== f.target) throw Error("Local SAH endpoint changed");
    const token = await bearer();
    if (typeof token !== "string" || !token || /[\r\n]/.test(token))
      throw Error("Local administrator session unavailable");
    const response = await fetch(endpoint(f.target).origin + route, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("SAH refused the local pairing operation");
    }
    return jsonResponse(response, 65536);
  }
  async function revoke(f) {
    const id = f.codeId;
    f.codeId = null;
    if (!id) return;
    try {
      await request(f, "/api/auth/pairing-links/revoke", { id });
    } catch {
      f.cleanupFailed = true;
    }
  }
  async function start(access) {
    if (!Object.hasOwn(scopes, access)) throw Error("Choose Read only or Supervised access");
    if (pending(flow)) throw Error("A DC sign-in is already pending");
    const f = { phase: "starting", controller: new AbortController(), target: null };
    flow = f;
    let resolveReady,
      rejectReady,
      presented = false;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    f.task = (async () => {
      try {
        const c = await config(dir);
        f.target = await backendEndpoint();
        if (!c.enabled || c.url !== f.target)
          throw Error("Enable the current local DC Bridge first");
        f.controller.signal.throwIfAborted();
        await signIn(dir, {
          signal: f.controller.signal,
          onAuthorize: async (value) => {
            const url = new URL(value);
            if (
              url.origin !== endpoint(f.target).origin ||
              url.pathname !== "/oauth/mcp/authorize" ||
              url.searchParams.get("resource") !== f.target ||
              url.username ||
              url.password ||
              url.hash ||
              presented
            )
              throw Error("Unexpected local DC authorization URL");
            f.controller.signal.throwIfAborted();
            await openAuthorization(url.href);
            f.controller.signal.throwIfAborted();
            const data = await request(f, "/api/auth/pairing-token", {
              label: "SAH Desktop Commander Bridge approval",
              scopes: scopes[access],
            });
            if (typeof data?.id === "string" && data.id) f.codeId = data.id;
            if (
              !f.codeId ||
              typeof data?.credential !== "string" ||
              !data.credential ||
              data.credential.length > 512 ||
              typeof data.expiresAt !== "string" ||
              !Number.isFinite(Date.parse(data.expiresAt)) ||
              Date.parse(data.expiresAt) <= Date.now()
            )
              throw Error("Invalid or expired DC pairing code");
            f.controller.signal.throwIfAborted();
            presented = true;
            f.phase = "awaiting-approval";
            resolveReady({ code: data.credential, expiresAt: data.expiresAt });
          },
        });
        if (!presented) throw Error("DC authorization did not start");
        f.phase = "signed-in";
      } catch {
        f.phase = f.controller.signal.aborted ? "cancelled" : "failed";
        rejectReady(
          Error(
            f.phase === "cancelled"
              ? "DC sign-in cancelled"
              : "DC sign-in failed. Check the local gateway and retry.",
          ),
        );
      } finally {
        await revoke(f);
      }
    })();
    return ready;
  }
  async function cancel() {
    const f = flow;
    if (pending(f)) f.controller.abort();
    await f?.task;
    return status();
  }
  return {
    status,
    start,
    cancel,
    active: () => pending(flow),
    waitForCompletion: () => flow?.task,
  };
}
