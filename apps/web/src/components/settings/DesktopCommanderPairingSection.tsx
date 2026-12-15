import { useEffect, useRef, useState } from "react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type BridgeInfo = {
  enabled: boolean;
  signedIn: boolean;
  endpoint: string | null;
  endpointMatches: boolean;
  command: string;
  pairing?: { phase: string; cleanupFailed: boolean };
};
type Approval = { code: string; expiresAt: string };
type Props = {
  run: (action: string, input?: Record<string, unknown>) => Promise<DesktopAgentManagerResponse>;
  report: (error: unknown) => void;
};

export function DesktopCommanderPairingSection({ run, report }: Props) {
  const [data, setData] = useState<BridgeInfo | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const [access, setAccess] = useState("approval-required");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [testCount, setTestCount] = useState<number | null>(null);
  const lock = useRef(false);
  const phase = data?.pairing?.phase ?? "idle";
  const pending = phase === "starting" || phase === "awaiting-approval";
  const enabled = !!data?.enabled && data.endpointMatches;
  const verified = enabled && data?.signedIn && testCount !== null;

  useEffect(() => {
    let live = true;
    let polling = false;
    const refresh = async () => {
      if (lock.current || polling) return;
      polling = true;
      try {
        const r = await run("manager", { operation: "dc-bridge-status", params: {} });
        if (!r.ok) throw Error(r.message ?? "DC status unavailable");
        if (live && !lock.current) setData(r.data as BridgeInfo);
      } catch {
        if (live && !lock.current) setData(null);
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [run]);

  useEffect(() => {
    if (!pending) setApproval(null);
  }, [pending]);
  useEffect(() => {
    if (!approval) return;
    const timer = setTimeout(
      () => setApproval(null),
      Math.max(0, Date.parse(approval.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [approval]);

  const invoke = async (operation: string, params: Record<string, unknown> = {}) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    setApproval(null);
    setTestCount(null);
    try {
      const r = await run("manager", { operation, params });
      if (!r.ok) throw Error(r.message ?? "DC operation refused");
      if (r.cancelled) return;
      if (operation === "dc-bridge-start-sign-in") {
        const a = r.data as Approval & { bridge: BridgeInfo };
        if (
          !a?.code ||
          a.code.length > 512 ||
          !Number.isFinite(Date.parse(a.expiresAt)) ||
          Date.parse(a.expiresAt) <= Date.now()
        )
          throw Error("Invalid or expired DC pairing code");
        setData(a.bridge);
        setApproval({ code: a.code, expiresAt: a.expiresAt });
      } else if (operation === "dc-bridge-test") {
        const count = (r.data as { toolCount: number }).toolCount;
        if (!Number.isSafeInteger(count) || count < 0)
          throw Error("Invalid tool discovery response");
        setTestCount(count);
      } else {
        setData(r.data as BridgeInfo);
      }
      const status = await run("manager", { operation: "dc-bridge-status", params: {} });
      if (status.ok) setData(status.data as BridgeInfo);
    } catch (error) {
      report(error);
      setMessage(error instanceof Error ? error.message : "DC operation failed");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <SettingsSection id="mcp-access-gateway" title="Desktop Commander · Local pairing">
      <SettingsRow
        title="Local MCP endpoint"
        description={data?.endpoint ?? "Waiting for the local SAH gateway"}
        control={
          <Badge variant={enabled ? "success" : "secondary"}>
            {!data?.enabled ? "Disabled" : !data.endpointMatches ? "Endpoint changed" : "Enabled"}
          </Badge>
        }
      />
      <SettingsRow
        title="OAuth sign-in"
        description="Separate from Hosted MCP. Pair on this Mac, then grant the DC session workspace access in Step 2."
        control={
          <Badge variant={verified ? "success" : pending ? "info" : "secondary"}>
            {pending
              ? "Awaiting approval"
              : !enabled
                ? "Not connected"
                : verified
                  ? "MCP last test passed"
                  : phase === "failed"
                    ? "Sign-in failed / expired"
                    : data?.signedIn
                      ? "Credential saved (test required)"
                      : "Sign-in required"}
          </Badge>
        }
      />
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <label className="block text-xs text-muted-foreground" htmlFor="dc-pairing-scope">
          Approval scope (match the browser)
        </label>
        <select
          id="dc-pairing-scope"
          className="w-full rounded-md border border-input bg-background px-2 py-2 text-sm"
          value={access}
          disabled={busy || pending}
          onChange={(event) => setAccess(event.target.value)}
        >
          <option value="approval-required">Supervised (requires approval)</option>
          <option value="read-only">Read only</option>
        </select>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!data?.endpoint || enabled || busy || pending}
            onClick={() => void invoke("dc-bridge-enable")}
          >
            {data?.enabled ? "Reconfigure bridge" : "Enable bridge"}
          </Button>
          <Button
            size="sm"
            disabled={!enabled || busy || pending}
            onClick={() => void invoke("dc-bridge-start-sign-in", { access })}
          >
            {data?.signedIn ? "Reconnect Desktop Commander" : "Pair Desktop Commander"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!pending || busy}
            onClick={() => void invoke("dc-bridge-cancel-sign-in")}
          >
            Cancel sign-in
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!enabled || busy || pending || !data?.signedIn}
            onClick={() => void invoke("dc-bridge-test")}
          >
            Test DC connection
          </Button>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!data?.enabled || busy || pending}
            onClick={() => void invoke("dc-bridge-disable")}
          >
            Disable bridge
          </Button>
        </div>
        {pending && (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <p className="text-sm font-medium">Local DC sign-in pending</p>
            {approval && (
              <>
                <Input
                  readOnly
                  aria-label="DC one-time pairing code"
                  value={approval.code}
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(approval.code)
                        .then(() =>
                          setMessage("Code copied. Paste only into the local DC approval page."),
                        )
                        .catch(() => setMessage("Clipboard unavailable; copy the code manually."))
                    }
                  >
                    Copy DC code
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setApproval(null)}>
                    Hide code
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Expires {new Date(approval.expiresAt).toLocaleTimeString()}. Never share this code
                  in chat.
                </p>
              </>
            )}
            {!approval && (
              <p className="text-xs text-muted-foreground">
                If you lost the code, cancel and start a fresh sign-in.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              On the browser page named SAH Desktop Commander Bridge, choose the matching scope,
              paste the code and approve. No hosted pairing code is needed.
            </p>
          </div>
        )}
        {enabled && data?.signedIn && phase === "signed-in" && (
          <p role="status" className="text-sm">
            OAuth complete. Select SAH Desktop Commander Bridge in Step 2 and grant the intended
            workspace.
          </p>
        )}
        {phase === "failed" && (
          <p role="status" className="text-sm text-muted-foreground">
            The sign-in did not complete. Reconnect and approve within five minutes.
          </p>
        )}
        {data?.pairing?.cleanupFailed && (
          <p role="alert" className="text-xs text-muted-foreground">
            An unused code could not be revoked. Do not reuse it; let it expire.
          </p>
        )}
        {verified && (
          <p role="status" className="text-sm">
            Last connection test: {testCount} MCP tools discovered. Workspace grants are checked
            separately.
          </p>
        )}
        {message && (
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
        )}
        {enabled && data?.command && (
          <details className="text-xs text-muted-foreground">
            <summary>Terminal fallback</summary>
            <pre className="mt-2 whitespace-pre-wrap break-all">{data.command + " login"}</pre>
            <pre className="mt-2 whitespace-pre-wrap break-all">{data.command + " tools list"}</pre>
          </details>
        )}
      </div>
    </SettingsSection>
  );
}
