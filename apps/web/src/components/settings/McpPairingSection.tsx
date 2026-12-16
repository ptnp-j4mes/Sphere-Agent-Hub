import { useEffect, useRef, useState } from "react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { ensureLocalApi } from "../../localApi";

const hostedDefaultHost = "dev-mcp.biccorp.com";

const profiles = [
  "hosted",
  "native-short",
  "grouped-short",
  "gemini",
  "gemini-v2",
  "native",
  "grouped",
] as const;
type Profile = (typeof profiles)[number];
const urlPreferenceKey = (profile: Profile) => `t3.mcp-pairing.url.v1.${profile}`;
const defaultPaths: Partial<Record<Profile, string>> = {
  "native-short": "/mcp/native",
  "grouped-short": "/mcp/grouped",
  gemini: "/mcp",
  "gemini-v2": "/mcp/v2",
};
function validMcpUrl(value: string): boolean {
  if (value.length > 2048 || !value.startsWith("https://") || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      value === url.origin + url.pathname
    );
  } catch {
    return false;
  }
}
function readSavedUrl(profile: Profile): string {
  try {
    const saved = localStorage.getItem(urlPreferenceKey(profile)) ?? "";
    return validMcpUrl(saved) ? saved : "";
  } catch {
    return "";
  }
}
type Status = {
  paired: boolean;
  phase: string;
  pending: number;
  fullAccessPairing?: boolean;
  host?: string;
  mcpUrl?: string;
  centralMcpUrl?: string;
  managedHost?: string;
  managedPhase?: string;
  autoStart?: boolean;
  allowEnvInFullAccess?: boolean;
  workspaceConfigured?: boolean;
};
type Approval = { code: string; expiresAt: string };
type CentralCheck = { url: string; scopedUrl: string; available: boolean; checkedAt: string };
type Props = {
  run: (action: string, input?: Record<string, unknown>) => Promise<DesktopAgentManagerResponse>;
  report: (error: unknown) => void;
};

export function McpPairingSection({ run, report }: Props) {
  const [profile, setProfile] = useState<Profile>("hosted");
  const hosted = profile === "hosted";
  const [savedUrl, setSavedUrl] = useState("");
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [host, setHost] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  const [access, setAccess] = useState("read-only");
  const [approval, setApproval] = useState<Approval | null>(null);
  const [centralCheck, setCentralCheck] = useState<CentralCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [allowEnvInFullAccess, setAllowEnvInFullAccess] = useState(false);
  const [workspaceConfigured, setWorkspaceConfigured] = useState(false);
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
        const result = await run("manager", {
          operation: "native-pairing-status",
          params: profile === "native" ? {} : { profile },
        });
        const next = result.data as Status;
        if (active) {
          setStatus(next);
          setHost((old) => old || next.managedHost || next.host || "");
          setAllowEnvInFullAccess(next.allowEnvInFullAccess === true);
          setWorkspaceConfigured(next.workspaceConfigured === true);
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
  }, [run, profile]);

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

  const fullAccessProfile =
    profile === "hosted" ||
    profile === "native-short" ||
    profile === "grouped-short" ||
    profile === "native" ||
    profile === "grouped";
  const fullPairingEligible = fullAccessProfile && status?.fullAccessPairing === true;
  const canCreate =
    !!status?.paired &&
    status.phase === "connected" &&
    status.pending > 0 &&
    (!hosted || validMcpUrl(status.mcpUrl ?? "")) &&
    (access !== "full-access" || fullPairingEligible);
  const invoke = async (operation: string, params: Record<string, unknown> = {}) => {
    if (lock.current) return;
    if (operation === "native-pairing-code" && !canCreate) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    if (operation === "native-pairing-code") setApproval(null);
    try {
      const scoped =
        (operation === "native-pairing-code" || operation === "native-pairing-clear") &&
        profile !== "native"
          ? { ...params, profile }
          : params;
      const result = await run("manager", { operation, params: scoped });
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
      } else if (operation === "native-pairing-clear") {
        if (result.data) setStatus(result.data as Status);
        setApproval(null);
        setMessage("Cleared pending OAuth approvals. Start one fresh sign-in to pair.");
      } else if (operation === "native-managed-start" || operation === "native-managed-stop") {
        const result = await run("manager", {
          operation: "native-pairing-status",
          params: profile === "native" ? {} : { profile },
        });
        if (live.current && result.ok) setStatus(result.data as Status);
      }
    } catch (error) {
      if (live.current) report(error);
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };

  const toggleAllowEnv = async (checked: boolean) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await run("set-full-access-policy", { allowEnv: checked });
      const cfg = (
        result?.state as
          | { config?: { allowEnvInFullAccess?: boolean; root?: string | null } }
          | undefined
      )?.config;
      if (live.current) {
        setAllowEnvInFullAccess(cfg?.allowEnvInFullAccess === true);
        setWorkspaceConfigured(Boolean(cfg?.root));
        setMessage(
          checked
            ? "Remote Full Access can now read and edit .env files in the granted workspace."
            : "Blocked .env files for remote Full Access (local-only; .env.example templates remain readable).",
        );
      }
    } catch (error) {
      report(error);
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

  const path = defaultPaths[profile];
  const prospective =
    path && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host.trim())
      ? `https://${host.trim().toLowerCase()}${path}`
      : "";
  const defaultUrl = hosted
    ? status?.paired && validMcpUrl(status.mcpUrl ?? "")
      ? status.mcpUrl!
      : ""
    : status?.mcpUrl || prospective;
  const centralUrl =
    hosted &&
    status?.paired &&
    defaultUrl &&
    validMcpUrl(status.centralMcpUrl ?? "") &&
    status.centralMcpUrl === new URL(defaultUrl).origin + "/mcp"
      ? status.centralMcpUrl
      : "";
  const currentCentralCheck =
    centralCheck?.url === centralUrl && centralCheck.scopedUrl === defaultUrl ? centralCheck : null;
  const checkCentral = async () => {
    if (!centralUrl || lock.current) return;
    lock.current = true;
    setBusy(true);
    setCentralCheck(null);
    setMessage("");
    try {
      const result = await run("manager", { operation: "native-central-mcp-check", params: {} });
      const data = result.data as Partial<CentralCheck> | undefined;
      if (
        !result.ok ||
        data?.url !== centralUrl ||
        data.scopedUrl !== defaultUrl ||
        typeof data.available !== "boolean" ||
        typeof data.checkedAt !== "string" ||
        !Number.isFinite(Date.parse(data.checkedAt))
      )
        throw Error(result.message ?? "Central MCP discovery unavailable.");
      if (live.current) setCentralCheck(data as CentralCheck);
    } catch (error) {
      if (live.current) report(error);
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };
  const copyCentralUrl = async () => {
    if (!centralUrl || !currentCentralCheck?.available) return;
    try {
      await navigator.clipboard.writeText(centralUrl);
      if (live.current) setMessage("Central MCP URL copied.");
    } catch {
      if (live.current) setMessage("Clipboard unavailable. Copy the Central MCP URL manually.");
    }
  };
  const effectiveUrl = hosted ? defaultUrl : savedUrl || defaultUrl;
  const displayedUrl = urlDraft ?? effectiveUrl;
  const urlDirty = displayedUrl !== effectiveUrl;
  const saveUrl = () => {
    const next = displayedUrl.trim();
    if (!validMcpUrl(next)) return;
    try {
      localStorage.setItem(urlPreferenceKey(profile), next);
      setSavedUrl(next);
      setUrlDraft(null);
      setMessage("MCP URL saved for this profile.");
    } catch {
      setMessage("Could not save MCP URL. Try again.");
    }
  };
  const resetUrl = () => {
    try {
      localStorage.removeItem(urlPreferenceKey(profile));
      setSavedUrl("");
      setUrlDraft(null);
      setMessage("Default MCP URL restored.");
    } catch {
      setMessage("Could not reset MCP URL. Try again.");
    }
  };
  const copyUrl = async () => {
    if (!effectiveUrl || urlDirty) return;
    try {
      await navigator.clipboard.writeText(effectiveUrl);
      if (live.current) setMessage("MCP URL copied.");
    } catch {
      if (live.current) setMessage("Clipboard unavailable. Copy the MCP URL manually.");
    }
  };
  const managed = status?.managedPhase;
  const changeProfile = (next: Profile) => {
    setProfile(next);
    setSavedUrl(next === "hosted" ? "" : readSavedUrl(next));
    setAccess("read-only");
    setUrlDraft(null);
    setHost("");
    setStatus(null);
    setApproval(null);
    setCentralCheck(null);
    setMessage("");
  };
  const openPortal = async (admin = false) => {
    const relayHost = status?.host || hostedDefaultHost;
    // Only launch a fixed path on the configured Hosted Relay.
    if (!/^[a-z0-9.-]+$/.test(relayHost)) return;
    const url = `https://${relayHost}/${admin ? "admin" : ""}`;
    if (!validMcpUrl(url)) return;
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch (error) {
      report(error);
    }
  };
  const pendingCount = status?.pending ?? 0;
  const profileBadgeLabel = fullAccessProfile ? "Full Access capable" : "Static inspection only";
  return (
    <SettingsSection id="mcp-pairing" title="MCP Pairing">
      <div className="space-y-4 px-3 py-3 sm:px-4">
        <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold">Profile &amp; transport</div>
            <Badge variant={fullAccessProfile ? "info" : "secondary"}>{profileBadgeLabel}</Badge>
          </div>
          <label className="block space-y-1.5 text-sm font-medium">
            <span>Connection mode</span>
            <select
              aria-label="MCP connection mode"
              value={hosted ? "hosted" : "ngrok"}
              disabled={busy}
              onChange={(event) =>
                changeProfile(event.target.value === "ngrok" ? "native-short" : "hosted")
              }
              className="min-h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-input/32"
            >
              <option value="hosted">SAH Hosted Relay (recommended)</option>
              <option value="ngrok">Local ngrok relay (alternative)</option>
            </select>
          </label>
          <p className="text-xs text-muted-foreground">
            Switching views does not start or stop a relay. Manage each connection separately.
          </p>
        </div>
        {hosted ? (
          <div className="space-y-3 rounded-xl border border-border bg-card/40 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold">SAH Hosted Relay</div>
                <p className="text-xs text-muted-foreground">
                  Hosted device enrollment, shared Central MCP and legacy scoped OAuth
                </p>
              </div>
              <Badge variant={status?.phase === "connected" ? "success" : "secondary"}>
                {status?.phase === "connected" ? "Connected" : (status?.phase ?? "Checking")}
              </Badge>
            </div>
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Relay hostname</span>
              <Input
                nativeInput
                readOnly
                value={status?.host || hostedDefaultHost}
                aria-label="Hosted relay hostname"
              />
            </label>
            <p className="text-xs text-muted-foreground">
              Sign in in your browser, generate your own enrollment code, then pair this device in
              the local relay panel. Portal sign-in does not grant MCP or workspace access. User
              Management opens the isolated browser portal and requires an Admin account.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => void openPortal()}>
                Open Access Portal
              </Button>
              <Button size="sm" variant="outline" onClick={() => void openPortal(true)}>
                User Management (Admin)
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void invoke("native-pairing-open", { profile: "hosted" })}
              >
                {status?.paired ? "Manage hosted device" : "Pair hosted device"}
              </Button>
            </div>
            <div className="grid grid-cols-3 gap-2 rounded-lg border border-border bg-muted/25 p-2.5 text-xs">
              <div>
                <div className="text-muted-foreground">Device enrollment</div>
                <div className="mt-0.5 font-medium">
                  {status?.paired ? "Enrolled" : "Not enrolled"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Connect on launch</div>
                <div className="mt-0.5 font-medium">
                  {status?.autoStart ? "Enabled" : "Disabled"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Client profile</div>
                <div className="mt-0.5 font-medium">Native Full (scoped)</div>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              New hosted enrollments retain a scoped URL for compatibility. Central MCP uses the
              shared /mcp URL only when the operator enables the broker. Use ngrok mode for its
              separate client profiles.
            </p>
            {status?.paired &&
              defaultUrl &&
              new URL(defaultUrl).pathname.split("/").length !== 4 && (
                <p className="text-xs text-muted-foreground">
                  Legacy enrollment. Your existing URL and OAuth sessions remain valid. To change to
                  the new format, upgrade the relay first, then explicitly revoke and re-enroll.
                </p>
              )}
          </div>
        ) : (
          <div className="space-y-3 rounded-xl border border-border bg-card/40 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold">App-managed ngrok relay</div>
                <p className="text-xs text-muted-foreground">
                  Start all MCP profiles on this backend using your configured ngrok account
                </p>
              </div>
              <Badge variant={managed === "connected" ? "success" : "secondary"}>
                {managed === "connected"
                  ? "Online"
                  : managed === "changing"
                    ? "Starting / stopping"
                    : managed === "failed"
                      ? "Offline"
                      : "Stopped"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              No separate test backend or Terminal required. Stops automatically when the app quits.
            </p>
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Public hostname</span>
              <Input
                nativeInput
                aria-label="Public MCP hostname"
                placeholder="your-domain.ngrok-free.dev"
                value={host}
                disabled={busy || managed === "connected" || managed === "changing"}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setHost(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy || !host.trim() || managed === "connected" || managed === "changing"}
                onClick={() =>
                  void invoke("native-managed-start", { host: host.trim().toLowerCase() })
                }
              >
                Start managed relay
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !(managed === "connected" || managed === "failed")}
                onClick={() => void invoke("native-managed-stop")}
              >
                Stop managed relay
              </Button>
            </div>
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Client profile</span>
              <select
                aria-label="MCP client profile"
                value={profile}
                disabled={busy}
                onChange={(event) => {
                  const next = profiles.find((value) => value === event.target.value);
                  if (!next || next === "hosted") return;
                  changeProfile(next);
                }}
                className="min-h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-input/32"
              >
                <option value="native-short">
                  Native Full — ChatGPT / Claude / Gemini (/mcp/native)
                </option>
                <option value="grouped-short">
                  Native Grouped — compact MCP catalog (/mcp/grouped)
                </option>
                <option value="gemini">Gemini v1 — compatibility (4 tools)</option>
                <option value="gemini-v2">Gemini v2 — static catalog (15 tools)</option>
                <option value="native">Native Full — legacy scoped URL</option>
                <option value="grouped">Native Grouped — legacy scoped URL</option>
              </select>
            </label>
          </div>
        )}
        {hosted && (
          <div className="space-y-3 rounded-xl border border-border bg-card/40 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold">Central MCP</div>
                <p className="text-xs text-muted-foreground">
                  One public URL. Your own account and enrolled device.
                </p>
              </div>
              <Badge variant={currentCentralCheck?.available ? "success" : "secondary"}>
                {!centralUrl
                  ? "Enrollment required"
                  : currentCentralCheck?.available
                    ? "Discovery verified"
                    : currentCentralCheck
                      ? "Not available"
                      : "Not checked"}
              </Badge>
            </div>
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Shared MCP URL</span>
              <Input
                nativeInput
                readOnly
                aria-label="Central MCP URL"
                value={centralUrl}
                placeholder="Available after v2 Hosted device enrollment"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !centralUrl}
                onClick={() => void checkCentral()}
              >
                Check Central MCP
              </Button>
              <Button
                size="sm"
                disabled={busy || !centralUrl || !currentCentralCheck?.available}
                onClick={() => void copyCentralUrl()}
              >
                Copy Central MCP URL
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Verify the shared gateway before connecting a client. Sign in through the Access
              Portal, then approve on this device using Read only or Supervised. Discovery does not
              verify authenticated tool execution. The device must be connected to use MCP.
            </p>
            {currentCentralCheck && (
              <p className="text-xs text-muted-foreground">
                {currentCentralCheck.available
                  ? "Central broker discovery and anonymous access checks passed."
                  : "The broker is disabled, unreachable, or discovery is invalid. Use the scoped URL until the operator resolves this."}
              </p>
            )}
          </div>
        )}
        <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3.5">
          <label className="block space-y-1.5 text-sm font-medium">
            <span>{hosted ? "Scoped MCP URL (compatibility)" : "MCP server URL"}</span>
            <Input
              nativeInput
              aria-label="Profile MCP URL"
              value={displayedUrl}
              placeholder={
                hosted ? "Generated after device enrollment" : "https://your-domain.example/mcp"
              }
              readOnly={hosted}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(event) => {
                if (!hosted) setUrlDraft(event.target.value);
              }}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {!hosted && (
              <Button
                size="sm"
                disabled={busy || !urlDirty || !validMcpUrl(displayedUrl.trim())}
                onClick={saveUrl}
              >
                Save URL
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || urlDirty || !effectiveUrl}
              onClick={() => void copyUrl()}
            >
              Copy MCP URL
            </Button>
            {!hosted && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || (!savedUrl && !urlDirty)}
                onClick={resetUrl}
              >
                Reset default
              </Button>
            )}
          </div>
          {urlDirty && (
            <p className="text-xs text-muted-foreground">
              {validMcpUrl(displayedUrl.trim())
                ? "Unsaved URL changes."
                : "Enter an HTTPS URL without credentials, query or fragment."}
            </p>
          )}
          {savedUrl && savedUrl !== defaultUrl && (
            <p className="text-xs text-muted-foreground">
              Custom copy URL saved locally. Relay and OAuth still use the configured endpoint:{" "}
              {defaultUrl || "not enrolled"}. A custom URL must already be routed to a compatible
              server.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {hosted
              ? "Copy the enrolled URL into your MCP client. Start the hosted connection before beginning OAuth sign-in."
              : profile === "gemini-v2"
                ? "Uses /mcp/v2 with 15 fixed workspace and task inspection operations. Choose Supervised for jobs. Native Grouped remains separate; no generic dispatcher is exposed to Gemini."
                : profile === "gemini"
                  ? "Uses the root /mcp endpoint and a compact tool catalog. Choose Supervised if you need to request source reads."
                  : profile === "grouped" || profile === "grouped-short"
                    ? "Separate Native endpoint with selected tool groups. Describe an operation to get its exact schema; calls use the original permissions. Not for Gemini Connected Apps."
                    : profile === "native-short"
                      ? "Uses /mcp/native on the app-managed relay with the full native catalog. Existing scoped clients remain available under the legacy profile."
                      : "Native clients retain the complete tool catalog and existing scoped endpoint."}
          </p>
        </div>
      </div>
      <SettingsRow
        title={
          hosted
            ? "Hosted device connection"
            : profile === "gemini-v2"
              ? "Gemini v2 connection"
              : profile === "gemini"
                ? "Gemini connection"
                : profile === "grouped" || profile === "grouped-short"
                  ? "Grouped connection"
                  : "Native Relay"
        }
        description={
          status?.phase === "connected"
            ? "Start sign-in in ChatGPT, Claude, or Gemini, then create a code here."
            : hosted
              ? "Pair and start the hosted device in the local relay panel."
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
        description={
          pendingCount > 1
            ? "Multiple pending sign-ins block Full Access. Clear stale requests and start one fresh sign-in."
            : "Only approve the sign-in that you started on this device."
        }
        control={
          <div className="flex items-center gap-2">
            {pendingCount > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void invoke("native-pairing-clear")}
              >
                Clear pending
              </Button>
            )}
            <Badge variant={pendingCount > 1 ? "warning" : canCreate ? "success" : "secondary"}>
              {pendingCount}
            </Badge>
          </div>
        }
      />
      {fullAccessProfile && (
        <SettingsRow
          title="Allow .env files in Full Access"
          description="Off by default so .env secrets stay local-only. Safe templates (.env.example, .env.sample, .env.template) remain readable."
          control={
            <Switch
              aria-label="Allow .env files in Full Access"
              checked={allowEnvInFullAccess}
              disabled={busy || !workspaceConfigured}
              onCheckedChange={(checked) => void toggleAllowEnv(checked)}
            />
          }
        />
      )}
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
            className="min-h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-input/32"
          >
            <option value="read-only">Read only</option>
            <option value="approval-required">Supervised (requires approval)</option>
            {fullAccessProfile && (
              <option value="full-access" disabled={!fullPairingEligible}>
                Full Access (trusted client session)
              </option>
            )}
          </select>
          {fullAccessProfile && !fullPairingEligible && (
            <p className="text-xs font-normal text-muted-foreground">
              {pendingCount > 1
                ? "Multiple pending OAuth sign-ins detected. Clear pending requests and start one fresh sign-in for Full Access."
                : "Full Access requires one pending OAuth sign-in on this endpoint."}
            </p>
          )}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy || !canCreate}
            onClick={() => void invoke("native-pairing-code", { access })}
          >
            Create pairing code
          </Button>
          {(profile === "native" || profile === "native-short") && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || managed === "connected" || managed === "changing"}
              onClick={() => void invoke("native-pairing-open")}
            >
              Open Dev Relay
            </Button>
          )}
        </div>
        {approval && (
          <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <label className="block space-y-1 text-sm font-medium">
              <span>One-time pairing code</span>
              <Input
                nativeInput
                aria-label="One-time pairing code"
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
          Select the same approval scope on the local browser page and paste the code. Finish the
          client sign-in, then load OAuth sessions and grant the selected workspace below. OAuth
          pairing never grants workspace access by itself. Gemini static profiles remain
          inspection-only.
        </p>
      </div>
    </SettingsSection>
  );
}
