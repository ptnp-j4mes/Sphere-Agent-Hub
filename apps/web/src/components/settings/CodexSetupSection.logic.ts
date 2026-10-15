export function readCodexSetupMode(config: unknown): "managed" | "existing" {
  return config !== null &&
    typeof config === "object" &&
    "setupMode" in config &&
    config.setupMode === "managed"
    ? "managed"
    : "existing";
}

/** Prefer an already connected local Codex CLI without overriding an explicit account choice. */
export function preferredCodexOnboardingMode(
  config: unknown,
  provider:
    | {
        readonly installed: boolean;
        readonly status: string;
        readonly auth: { readonly status: string };
      }
    | undefined,
): "managed" | "existing" {
  if (config !== null && typeof config === "object" && "setupMode" in config) {
    return readCodexSetupMode(config);
  }
  return provider?.installed &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated"
    ? "existing"
    : "managed";
}
