// @effect-diagnostics nodeBuiltinImport:off -- Static source regression test for layout clipping.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";

import { SidebarBrandWidthProbe } from "./SidebarChrome";
import * as NodeFS from "node:fs";
const headerSource = NodeFS.readFileSync(new URL("./SidebarChrome.tsx", import.meta.url), "utf8");

describe("sidebar brand", () => {
  it("allocates enough height for the 2-line brand without clipping its SVG", () => {
    expect(headerSource).toContain("flex h-10 min-w-0 flex-1");
    expect(headerSource).toContain("hidden h-10 w-fit");
    expect(headerSource).not.toContain("flex h-8 min-w-0 flex-1 flex-wrap");
  });

  it("preserves the original wordmark aspect and natural width when a subtitle is present", () => {
    const html = renderToStaticMarkup(<SidebarBrandWidthProbe onWidthChange={() => {}} />);
    expect(html).toMatch(/inline-flex[^"]*flex-col[^"]*items-start/);
    expect(html).toMatch(/inline-flex[^"]*w-max[^"]*flex-none[^"]*items-baseline/);
    expect(html).toContain('viewBox="15.5309 37 94.3941 56.96"');
  });

  it("includes the Pi4k customization credit in the brand measured for the responsive sidebar", () => {
    const html = renderToStaticMarkup(<SidebarBrandWidthProbe onWidthChange={() => {}} />);
    expect(html).toContain("Customize by Pi4k");
  });
});
