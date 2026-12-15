// Official Connected Apps OAuth redirects. Restrict to the documented
// exact hosts and opaque r/a callback paths, never arbitrary googleusercontent
// subdomains, URL normalization tricks, or redirect targets from query data.
const geminiCallbackHosts = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
export const isGeminiCallback = (url) => geminiCallbackHosts.has(url.host);
const claudeCallbackHosts = new Set(["claude.ai", "claude.com"]);
const isClaudeCallback = (url) =>
  claudeCallbackHosts.has(url.host) && url.pathname === "/api/mcp/auth_callback";
export const callbackProviderLabel = (url) =>
  isGeminiCallback(url) ? "Gemini / Google" : isClaudeCallback(url) ? "Claude" : "ChatGPT";
export function callbackOK(value, response = false) {
  // eslint-disable-next-line no-control-regex -- Reject ambiguous URL control characters.
  if (typeof value !== "string" || value.length > 4096 || /[\\#\x00-\x20\x7f]/.test(value))
    return false;
  try {
    const u = new URL(value);
    const base = value.split("?")[0];
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      (!response && value.includes("?")) ||
      base.includes("%") ||
      base.includes("..") ||
      base !== u.origin + u.pathname
    )
      return false;
    if (u.host === "chatgpt.com")
      return (
        u.pathname === "/connector_platform_oauth_redirect" ||
        /^\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/.test(u.pathname)
      );
    if (isClaudeCallback(u)) return true;
    return (
      isGeminiCallback(u) && /^\/[ra]\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}
