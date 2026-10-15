import { describe, expect, it } from "vite-plus/test";
import { preferredCodexOnboardingMode } from "./CodexSetupSection.logic";

describe("preferredCodexOnboardingMode", () => {
  it("prefers existing CLI on first run when a working authenticated provider is detected", () => {
    expect(
      preferredCodexOnboardingMode(
        {},
        { installed: true, auth: { status: "authenticated" }, status: "ready" },
      ),
    ).toBe("existing");
  });
  it("keeps explicitly selected managed sign-in intact", () => {
    expect(
      preferredCodexOnboardingMode(
        { setupMode: "managed" },
        { installed: true, auth: { status: "authenticated" }, status: "ready" },
      ),
    ).toBe("managed");
  });
  it("does not auto-select CLI for an unauthenticated provider", () => {
    expect(
      preferredCodexOnboardingMode(
        {},
        { installed: true, auth: { status: "unauthenticated" }, status: "error" },
      ),
    ).toBe("managed");
  });
});
