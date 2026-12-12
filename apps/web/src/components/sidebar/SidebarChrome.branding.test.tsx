// @effect-diagnostics nodeBuiltinImport:off -- Static source regression test for layout clipping.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";

import { SidebarBrandWidthProbe } from "./SidebarChrome";
import * as NodeFS from "node:fs";
const headerSource = NodeFS.readFileSync(new URL("./SidebarChrome.tsx", import.meta.url), "utf8");

describe("sidebar brand", () => {
  it("allocates enough height for the two-line SAH brand", () => {
    expect(headerSource).toContain("flex h-10 min-w-0 flex-1");
    expect(headerSource).toContain("hidden h-10 w-fit");
    expect(headerSource).not.toContain("flex h-8 min-w-0 flex-1 flex-wrap");
  });

  it("measures the SAH wordmark and icon at their natural width", () => {
    const html = renderToStaticMarkup(<SidebarBrandWidthProbe onWidthChange={() => {}} />);
    expect(html).toMatch(/inline-flex[^"]*w-max[^"]*items-center/);
    expect(html).toContain("/apple-touch-icon.png");
    expect(html).toMatch(/size-7[^"]*shrink-0/);
    expect(html).toContain(">Sphere</span>");
    expect(html).toContain(">Agent Hub</span>");
    expect(html).not.toContain("T3 Code");
  });
});
