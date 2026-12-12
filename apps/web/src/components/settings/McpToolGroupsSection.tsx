import { useEffect, useRef, useState } from "react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { SettingsSection } from "./settingsLayout";

type Operation = { name: string; gemini: boolean; geminiV2?: boolean };
type Group = { id: string; label: string; description: string; operations: Operation[] };
type Registry = {
  version: number;
  total: number;
  geminiCount: number;
  geminiV2Count?: number;
  groups: Group[];
  selected: string[];
  editable: boolean;
};
type Props = {
  run: (action: string, input?: Record<string, unknown>) => Promise<DesktopAgentManagerResponse>;
  report: (error: unknown) => void;
};

export function McpToolGroupsSection({ run, report }: Props) {
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lock = useRef(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    let active = true,
      polling = false;
    const refresh = async () => {
      if (lock.current || polling) return;
      polling = true;
      try {
        const response = await run("manager", { operation: "native-tool-groups", params: {} });
        if (!response.ok) throw Error("Tool registry unavailable");
        if (active && !lock.current) setRegistry(response.data as Registry);
      } catch {
        if (active) setRegistry(null);
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      active = false;
      live.current = false;
      clearInterval(timer);
    };
  }, [run]);
  const selected = draft ?? registry?.selected ?? [];
  const changed =
    registry !== null &&
    (selected.length !== registry.selected.length ||
      selected.some((id) => !registry.selected.includes(id)));
  const editable = !!registry?.editable && !busy;
  const save = async () => {
    if (!editable || !selected.length || !changed || lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const response = await run("manager", {
        operation: "native-tool-groups-save",
        params: { selected },
      });
      if (!response.ok) throw Error(response.message ?? "Tool group selection refused");
      if (live.current && !response.cancelled) {
        setRegistry(response.data as Registry);
        setDraft(null);
        setMessage(
          "Saved. Start the managed relay, then sync or reconnect the Native Grouped client.",
        );
      }
    } catch (error) {
      if (live.current) report(error);
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };
  const toggle = (id: string, enabled: boolean) => {
    if (!editable) return;
    setDraft((old) => {
      const current = old ?? registry?.selected ?? [];
      return enabled ? [...new Set([...current, id])] : current.filter((item) => item !== id);
    });
  };
  const count =
    registry?.groups
      .filter((g) => selected.includes(g.id))
      .reduce((n, g) => n + g.operations.length, 0) ?? 0;
  const search = query.trim().toLowerCase();
  const visible =
    registry?.groups.filter(
      (g) =>
        !search ||
        g.label.toLowerCase().includes(search) ||
        g.operations.some((o) => o.name.includes(search)),
    ) ?? [];
  return (
    <SettingsSection id="mcp-tool-groups" title="MCP Tool Group Manager">
      <div className="space-y-4 px-3 py-3 sm:px-4">
        {registry ? (
          <>
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded-lg border border-border p-3">
                <p className="text-xs text-muted-foreground">Native Full</p>
                <p className="text-lg font-semibold tabular-nums">{registry.total} tools</p>
              </div>
              <div className="rounded-lg border border-border p-3">
                <p className="text-xs text-muted-foreground">Native Grouped</p>
                <p className="text-lg font-semibold tabular-nums">
                  {selected.length}/{registry.groups.length} groups
                </p>
                <p className="text-xs text-muted-foreground">
                  {count} underlying operations{changed ? " · unsaved" : ""}
                </p>
              </div>
              <div className="rounded-lg border border-border p-3">
                <p className="text-xs text-muted-foreground">Gemini static</p>
                <p className="text-lg font-semibold tabular-nums">
                  {registry.geminiV2Count ?? registry.geminiCount} tools
                </p>
                <p className="text-xs text-muted-foreground">
                  v1: {registry.geminiCount} · v2: {registry.geminiV2Count ?? "unavailable"} · fixed
                  catalogs
                </p>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Select groups for the separate Native Grouped endpoint. Each group can describe and
              call its declared operations using the original SAH permissions. Native Full and
              Gemini stay unchanged. Stop the managed relay before saving; existing grouped clients
              must sync their schemas after a change.
            </p>
            {!registry.editable && (
              <div className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
                Stop managed relay to change the group selection.
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label="Search MCP operations"
                placeholder="Search groups or tool names"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="min-h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-sm"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!editable}
                onClick={() => setDraft(registry.groups.map((g) => g.id))}
              >
                Select all
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!editable || !changed}
                onClick={() => setDraft(null)}
              >
                Reset
              </Button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {visible.map((g) => {
                const geminiCount = g.operations.filter((o) => o.geminiV2 ?? o.gemini).length;
                return (
                  <div key={g.id} className="min-w-0 rounded-lg border border-border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <label className="flex min-w-0 items-center gap-2 text-sm font-medium">
                        <input
                          type="checkbox"
                          aria-label={"Enable " + g.label}
                          className="size-4 shrink-0 accent-primary"
                          checked={selected.includes(g.id)}
                          disabled={!editable}
                          onChange={(e) => toggle(g.id, e.target.checked)}
                        />
                        <span>{g.label}</span>
                      </label>
                      <Badge variant="secondary">{g.operations.length}</Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{g.description}</p>
                    <details className="mt-2 text-xs">
                      <summary className="cursor-pointer text-muted-foreground">
                        Operations{geminiCount > 0 ? " · " + geminiCount + " Gemini" : ""}
                      </summary>
                      <div className="mt-2 space-y-1">
                        {g.operations
                          .filter(
                            (o) =>
                              !search ||
                              g.label.toLowerCase().includes(search) ||
                              o.name.includes(search),
                          )
                          .map((o) => (
                            <div
                              key={o.name}
                              className="flex flex-wrap items-center gap-1.5 break-all"
                            >
                              <code className="min-w-0">{o.name}</code>
                              {o.gemini && <Badge variant="secondary">Gemini v1</Badge>}
                              {o.geminiV2 && <Badge variant="secondary">Gemini v2</Badge>}
                            </div>
                          ))}
                      </div>
                    </details>
                  </div>
                );
              })}
            </div>
            {visible.length === 0 && (
              <p className="text-sm text-muted-foreground">No matching operations.</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={!editable || !changed || !selected.length}
                onClick={() => void save()}
              >
                Save groups
              </Button>
              {!selected.length && (
                <p className="text-xs text-muted-foreground">Select at least one group.</p>
              )}
              {message && (
                <p role="status" className="text-xs text-muted-foreground">
                  {message}
                </p>
              )}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            Tool registry unavailable. Open the Agent Hub desktop app.
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
