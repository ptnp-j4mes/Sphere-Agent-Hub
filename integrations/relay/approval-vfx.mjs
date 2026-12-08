// The exact upstream core is inert text on disk, never imported or executed
// by Node or by the credential-bearing approval document.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

export const VFX_PATH = "/approval-vfx";
const UPSTREAM_SHA256 = "416ba34928fde41aa47011fca8cb1c262da285c7df23a8da305e2bdac0f5eb95";
const hash = (source) =>
  "'sha256-" + NodeCrypto.createHash("sha256").update(source).digest("base64") + "'";
let core = "";
try {
  const bytes = NodeFS.readFileSync(new URL("./sakuga-vfx-core.js.txt", import.meta.url));
  if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") === UPSTREAM_SHA256) {
    core = bytes.toString("utf8");
  }
} catch {
  // Optional presentation only. Missing or tampered assets disable VFX,
  // not the native approval form or its security controls.
}
export const approvalVfxReady = core.length > 0 && !/<\/script/i.test(core);

// No event values, coordinates, keystrokes, credentials, URLs, or callbacks
// cross the boundary. This first-party script is hash-pinned on the parent.
export const APPROVAL_VFX_PARENT = `(() => {
  "use strict";
  const frame = document.getElementById("approval-vfx");
  if (!frame || !frame.contentWindow) return;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const emit = (kind) => {
    if (reduced.matches) return;
    frame.contentWindow.postMessage({ type: "t3-approval-vfx", kind }, "*");
  };
  for (const radio of document.querySelectorAll("input[type=radio][name=access]")) {
    radio.addEventListener("change", (event) => { if (event.isTrusted) emit("select"); });
  }
  for (const button of document.querySelectorAll("button[data-vfx]")) {
    const kind = button.dataset.vfx === "approve" ? "press" : "reject";
    button.addEventListener("pointerdown", (event) => {
      if (event.isTrusted && event.isPrimary && event.button === 0) emit(kind);
    });
    button.addEventListener("keydown", (event) => {
      if (event.isTrusted && !event.repeat && (event.key === "Enter" || event.key === " ")) emit(kind);
    });
  }
})();`;
export const approvalParentHash = hash(APPROVAL_VFX_PARENT);

export const APPROVAL_VFX_MARKUP =
  "<div class='vfx-stage' aria-hidden='true'><span class='vfx-caption'>Sakuga &middot; visual effects only</span><iframe id='approval-vfx' title='Decorative animation only' src='/approval-vfx' sandbox='allow-scripts' referrerpolicy='no-referrer' tabindex='-1' aria-hidden='true'></iframe></div>";

// Bounded visual area: no overlays over the form, no controls, no status
// claims, no messages back to the parent, and no access to the parent DOM.
// The sender is checked against the exact local origin, not document.referrer.
const EFFECTS = `(expectedOrigin => {
  "use strict";
  const fx = window.SakugaFX;
  if (!fx || window.parent === window) return;
  let last = -Infinity;
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.origin !== expectedOrigin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || Object.keys(data).length !== 2 ||
        data.type !== "t3-approval-vfx" ||
        !["select", "press", "reject"].includes(data.kind)) return;
    if (fx.calm || performance.now() - last < 180) return;
    last = performance.now();
    const x = innerWidth / 2, y = innerHeight * .57;
    const scale = Math.min(1, innerWidth / 300);
    if (data.kind === "select") {
      fx.ticks(x, y, { n: 5, r: 12, len: 22, dir: -1.57, fan: .55 });
      fx.puff(x - 30, y + 5, { size: 8, n: 3, vx: -20 });
      fx.puff(x + 30, y + 5, { size: 8, n: 3, vx: 20 });
      fx.sfx("pon", x + 55 * scale, y - 22, { size: 62 * scale, ...fx.hollow() });
    } else if (data.kind === "press") {
      // Impact means a button press, never a successful authorization.
      fx.burst(x, y, { r: 43 * scale, spikes: 17, life: .48 });
      fx.shards(x, y, { n: 11, speed: 160, size: 6, life: .75, arc: 6.28, grav: 180 });
      for (const direction of [-1, 1]) {
        fx.puff(x + direction * 55 * scale, y + 6, { size: 11, n: 5, vx: direction * 32, vy: -9 });
      }
      fx.sfx("don", x + 10, y - 33, { size: 94 * scale, life: 1.05 });
      fx.donut(x + 30, y - 8, { r: 14, vx: 15, vy: -22, life: .8 });
    } else {
      fx.ticks(x, y, { n: 3, r: 6, len: 25, dir: -1.05, fan: .4, life: .5 });
      fx.lines(x, y, { n: 4, dir: Math.PI, len: 40, spread: 14 });
    }
  });
})`;

// The upstream core installs its own styles and canvas in the frame; only
// this opaque origin permits inline styles. No vendor script runs in parent.
export function approvalVfxDocument(localOrigin) {
  if (!approvalVfxReady || !/^http:\/\/127\.0\.0\.1:\d+$/.test(localOrigin)) return null;
  const bridge = EFFECTS + "(" + JSON.stringify(localOrigin) + ");";
  const csp = [
    "default-src 'none'",
    "script-src " + hash(core) + " " + hash(bridge),
    "style-src 'unsafe-inline'",
    "connect-src 'none'",
    "form-action 'none'",
    "frame-ancestors " + localOrigin,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "sandbox allow-scripts",
  ].join("; ");
  return {
    html:
      "<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Decorative VFX</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none}</style></head><body><script>" +
      core +
      "</script><script>" +
      bridge +
      "</script></body></html>",
    csp,
  };
}
