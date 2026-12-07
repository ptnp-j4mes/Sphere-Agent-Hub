import { useEffect, useRef, useState } from "react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Status = { paired: boolean; phase: string; pending: number };
type Approval = { code: string; expiresAt: string };
type Props = {
  run: (action: string, input?: Record<string, unknown>) => Promise<DesktopAgentManagerResponse>;
  report: (error: unknown) => void;
};

export function McpPairingSection({ run, report }: Props) {
  const [status, setStatus] = useState<Status | null>(null);
  const [access, setAccess] = useState("read-only");
  const [approval, setApproval] = useState<Approval | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lock = useRef(false);
  const live = useRef(false);

  useEffect(() => {
    live.current = true;
    let active = true;
    let polling = false;
    const refresh = async () => {
      if (polling || lock.current) return;
      polling = true;
      try {
        const result = await run("manager", { operation: "native-pairing-status", params: {} });
        const next = result.data as Status;
        if (active) {
          setStatus(next);
          if (next.phase !== "connected" || next.pending < 1) setApproval(null);
        }
      } catch {
        if (active) {
          setStatus(null);
          setApproval(null);
        }
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1500);
    return () => {
      active = false;
      live.current = false;
      clearInterval(timer);
    };
  }, [run]);

  useEffect(() => {
    if (!approval) return;
    const timer = setTimeout(
      () => {
        setApproval(null);
        setMessage("Pairing code expired. Start a new sign-in if needed.");
      },
      Math.max(0, Date.parse(approval.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [approval]);

  const canCreate = !!status?.paired && status.phase === "connected" && status.pending > 0;
  const invoke = async (operation: string, params: Record<string, unknown> = {}) => {
    if (lock.current) return;
    if (operation === "native-pairing-code" && !canCreate) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    if (operation === "native-pairing-code") setApproval(null);
    try {
      const result = await run("manager", { operation, params });
      if (!result.ok) throw Error(result.message ?? "Local pairing operation refused.");
      if (!live.current || result.cancelled) return;
      if (operation === "native-pairing-code") {
        const data = result.data as Partial<Approval> | undefined;
        if (
          typeof data?.code !== "string" ||
          !data.code ||
          data.code.length > 512 ||
          typeof data.expiresAt !== "string" ||
          !Number.isFinite(Date.parse(data.expiresAt)) ||
          Date.parse(data.expiresAt) <= Date.now()
        )
          throw Error("Invalid or expired pairing code.");
        setApproval({ code: data.code, expiresAt: data.expiresAt });
      }
    } catch (error) {
      if (live.current) report(error);
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };

  const copy = async () => {
    if (!approval || Date.parse(approval.expiresAt) <= Date.now()) return;
    try {
      await navigator.clipboard.writeText(approval.code);
      if (live.current) setMessage("Code copied. Paste it only into your local approval page.");
    } catch {
      if (live.current) setMessage("Clipboard unavailable. Select and copy the code manually.");
    }
  };

  return (
    <SettingsSection id="mcp-pairing" title="MCP Pairing">
      <SettingsRow
        title="Native Relay"
        description={
          status?.phase === "connected"
            ? "Start sign-in in ChatGPT or Gemini, then create a code here."
            : "Enroll and start the Native Relay before connecting an external MCP client."
        }
        control={
          <Badge variant={status?.phase === "connected" ? "success" : "secondary"}>
            {status?.phase === "connected" ? "Connected" : (status?.phase ?? "Unavailable")}
          </Badge>
        }
      />
      <SettingsRow
        title="Pending OAuth approvals"
        description="Only approve the sign-in that you started on this device."
        control={
          <Badge variant={canCreate ? "success" : "secondary"}>{status?.pending ?? 0}</Badge>
        }
      />
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <label className="block min-w-0 space-y-1.5 text-sm font-medium">
          <span>Approval scope</span>
          <select
            aria-label="Pairing approval scope"
            value={access}
            disabled={busy}
            onChange={(event) => {
              setAccess(event.target.value);
              setApproval(null);
              setMessage("");
            }}
            className="min-h-8 w-full rounded-lg border border-input bg-background px-2 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-input/32"
          >
            <option value="read-only">Read only</option>
            <option value="approval-required">Supervised (requires approval)</option>
          </select>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy || !canCreate}
            onClick={() => void invoke("native-pairing-code", { access })}
          >
            Create pairing code
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void invoke("native-pairing-open")}
          >
            Open Dev Relay
          </Button>
        </div>
        {approval && (
          <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <label className="block space-y-1 text-sm font-medium">
              <span>One-time pairing code</span>
              <Input
                nativeInput
                readOnly
                value={approval.code}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="text-xs text-muted-foreground">
              Expires at {new Date(approval.expiresAt).toLocaleTimeString()}. Do not share this
              code.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => void copy()}>
                Copy code
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setApproval(null);
                  setMessage("");
                }}
              >
                Hide code
              </Button>
            </div>
          </div>
        )}
        {message && (
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Paste the code into the local approval page, finish the client sign-in, then load OAuth
          sessions and grant the selected workspace below. Pairing does not grant workspace access
          or Full Access.
        </p>
      </div>
    </SettingsSection>
  );
}
