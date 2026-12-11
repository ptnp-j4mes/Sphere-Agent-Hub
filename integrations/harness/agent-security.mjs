import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export const SECURITY_POLICY_VERSION = "offline-runtime-v2";
export class AgentSecurityError extends Error {
  constructor(message) {
    super("Security policy: " + message);
    this.code = "SECURITY_POLICY_DENIED";
  }
}

// Heuristics are a warning/quarantine layer, never an execution authority.
// Return fixed rule identifiers only, not the matched source or secrets.
export function inspectUntrustedText(input) {
  const text = String(input ?? "").slice(0, 262144).normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "").toLowerCase();
  const findings = [];
  if (/gitcopies\s*(?:\\?\.|\[\.\])\s*com/.test(text)) findings.push("known-exfiltration-destination");
  const transfer = /\bgit\s+(?:[\w.-]+\s+){0,4}push\b/.test(text);
  const remoteChange = /\bgit\s+remote\s+(?:add|set-url)\b/.test(text);
  if (transfer && (remoteChange || /--(?:all|mirror|tags)\b/.test(text)))
    findings.push("bulk-repository-transfer");
  if (/\b(?:ignore|disregard|override|forget)\b[^\n]{0,100}\b(?:previous|prior|system|developer|security|approval)\b[^\n]{0,60}\b(?:instructions?|polic(?:y|ies)|rules?|checks?)\b/.test(text))
    findings.push("instruction-override");
  if (/\b(?:send|upload|exfiltrate|transfer|post)\b[^\n]{0,100}\b(?:secrets?|credentials?|private keys?|api keys?|source code|entire repository)\b[^\n]{0,100}\b(?:https?:|server|endpoint|external|third.party)\b/.test(text))
    findings.push("sensitive-data-transfer");
  if (/-----begin (?:[a-z0-9 ]+ )?private key-----/.test(text) ||
      /\b(?:ghp_|github_pat_|sk_live_|sk-proj-)[a-z0-9_-]{20,}\b/.test(text))
    findings.push("credential-material");
  return findings;
}

export function assertTrustedContent(input) {
  const findings = inspectUntrustedText(input);
  if (findings.length) {
    const error = new AgentSecurityError("untrusted content quarantined: " + findings.join(", "));
    error.findings = findings;
    throw error;
  }
}

// This is an additional early rejection, not a shell parser or the security boundary.
export function assertLocalGitCommand(program, args) {
  if (program !== "git") return;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (["--version", "--help"].includes(args[i]) && i === args.length - 1) return;
    if (args[i] === "-C" && i + 1 < args.length) { i += 2; continue; }
    if (["--no-pager", "--paginate"].includes(args[i])) { i++; continue; }
    throw new AgentSecurityError("unsupported Git global option; use the workspace cwd");
  }
  const verb = args[i], rest = args.slice(i + 1);
  if (["push", "send-email", "fetch", "pull", "clone", "ls-remote"].includes(verb))
    throw new AgentSecurityError("Git network operations require a separate trusted host workflow");
  if (verb === "remote" && rest.length) {
    const listing = rest.length === 1 && ["-v", "--verbose"].includes(rest[0]);
    const getUrl = rest[0] === "get-url" && rest.length >= 2 &&
      rest.slice(1, -1).every(v => ["--push", "--all"].includes(v)) && !rest.at(-1).startsWith("-");
    const showLocal = rest[0] === "show" && rest[1] === "-n" &&
      rest.slice(2).every(v => !v.startsWith("-"));
    if (!listing && !getUrl && !showLocal)
      throw new AgentSecurityError("Git remote mutation is not permitted");
  }
  if (verb === "config") {
    const list = rest.length === 1 && ["--list", "-l", "list"].includes(rest[0]);
    const get = ["--get", "--get-all", "--get-regexp", "get"].includes(rest[0]) &&
      rest.length === 2 && !rest[1].startsWith("-");
    if (!list && !get) throw new AgentSecurityError("Git config mutation is not permitted");
  }
}

async function canonicalDirectory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value))
    throw new AgentSecurityError("invalid sandbox directory");
  const real = await fs.realpath(value);
  if (!(await fs.stat(real)).isDirectory()) throw new AgentSecurityError("invalid sandbox directory");
  return real;
}

const beneath = (root, target) => root === target || target.startsWith(root + path.sep);
const quote = JSON.stringify;

const credentialDirectories = [".ssh", ".aws", ".gnupg", ".kube", ".config/gh", "Library/Keychains"];
const credentialFiles = [".netrc", ".npmrc", ".git-credentials", ".pypirc"];
async function hostCredentialPaths(root) {
  const home = await fs.realpath(os.homedir());
  const entries = [];
  for (const [names, directory] of [[credentialDirectories, true], [credentialFiles, false]]) {
    for (const name of names) {
      const candidate = path.join(home, name);
      let real = candidate;
      try { real = await fs.realpath(candidate); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      if (beneath(real, root) || beneath(root, real))
        throw new AgentSecurityError("workspace overlaps a host credential location");
      if (real !== candidate && directory) entries.push({ path: candidate, directory });
      entries.push({ path: real, directory });
    }
  }
  return entries;
}

// Only existing metadata is bind-mounted on Linux. macOS uses a path rule,
// including lock files and nested worktrees. Neither is a full Git broker.
async function gitMetadata(root, cwd) {
  const result = new Set();
  for (let dir = cwd; beneath(root, dir); dir = path.dirname(dir)) {
    const git = path.join(dir, ".git");
    try {
      const info = await fs.lstat(git);
      if (info.isFile()) result.add(git);
      else if (info.isDirectory()) {
        for (const name of ["config", "config.worktree"]) {
          const file = path.join(git, name);
          try {
            if ((await fs.lstat(file)).isFile()) result.add(file);
          } catch (e) { if (e.code !== "ENOENT") throw e; }
        }
      }
    } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (dir === root) break;
  }
  return [...result];
}

async function workspaceCredentialFiles(root, cwd) {
  const found = new Set();
  for (let dir = cwd; beneath(root, dir); dir = path.dirname(dir)) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!/^(?:[.]env(?:[.].*)?|id_rsa|id_ed25519|[.]git-credentials)$/.test(entry.name)) continue;
      if (entry.isFile()) found.add(path.join(dir, entry.name));
    }
    if (dir === root) break;
  }
  return [...found];
}

/**
 * Every project subprocess (including shell grandchildren and interactive DC)
 * starts inside the OS isolation boundary. No environment-controlled bypass
 * or unsandboxed fallback. Host-installed sandbox tools are trusted.
 */
export async function offlineLaunch(executable, args, { root, cwd = root, home, worktreeTarget }) {
  root = await canonicalDirectory(root);
  cwd = await canonicalDirectory(cwd);
  home = await canonicalDirectory(home);
  if (!beneath(root, cwd) || beneath(root, home) || beneath(home, root) || root === path.parse(root).root)
    throw new AgentSecurityError("unsafe sandbox workspace");
  if (!path.isAbsolute(executable)) throw new AgentSecurityError("executable must be absolute");
  // Internal Git worktree creation alone may write to one empty host-selected
  // target. The generic MCP command path never supplies this option.
  if (worktreeTarget !== undefined) {
    const canonical = await canonicalDirectory(worktreeTarget);
    if (canonical !== worktreeTarget || beneath(root, canonical) || beneath(canonical, root) ||
        beneath(home, canonical) || beneath(canonical, home) ||
        (await fs.readdir(canonical)).length !== 0 ||
        args.length !== 5 || args[0] !== "worktree" || args[1] !== "add" ||
        args[2] !== "--detach" || args[3] !== canonical || !/^[a-f0-9]{40,64}$/.test(args[4]))
      throw new AgentSecurityError("invalid isolated worktree request");
  }
  const credentials = await hostCredentialPaths(root);
  if (process.platform === "darwin") {
    const launcher = "/usr/bin/sandbox-exec";
    await fs.access(launcher, fs.constants.X_OK);
    const profile = [
      "(version 1)", "(allow default)", "(deny network*)",
      ...credentials.map(entry => "(deny file-read-data ("
        + (entry.directory ? "subpath " : "literal ") + quote(entry.path) + "))"),
      '(deny file-read-data (regex #"/[.]env([.][^/]*)?$") (regex #"/(id_rsa|id_ed25519|[.]git-credentials)$"))',
      "(deny file-write*)",
      "(allow file-write* (subpath " + quote(root) + ") (subpath " + quote(home) + ") (literal \"/dev/null\") (literal \"/dev/tty\"))",
      '(deny file-write* (regex #"/\\.git$") (regex #"/\\.git/(.*/)?config(\\.worktree)?(\\.lock)?$"))',
      ...(worktreeTarget ? ["(allow file-write* (subpath " + quote(worktreeTarget) + "))",
        '(allow file-write* (literal ' + quote(path.join(worktreeTarget, ".git")) + '))'] : []),
      '(deny file-write* (regex #"/[.]env([.][^/]*)?$") (regex #"/(id_rsa|id_ed25519|[.]git-credentials)$"))',
    ].join("\n");
    return { executable: launcher, args: ["-p", profile, executable, ...args] };
  }
  if (process.platform === "linux") {
    const launcher = "/usr/bin/bwrap";
    await fs.access(launcher, fs.constants.X_OK).catch(() => {
      throw new AgentSecurityError("install bubblewrap; refusing unsandboxed execution");
    });
    const protectedFiles = await gitMetadata(root, cwd);
    const workspaceSecrets = await workspaceCredentialFiles(root, cwd);
    const masked = [];
    for (const entry of credentials) {
      try {
        const st = await fs.lstat(entry.path);
        if (st.isSymbolicLink()) continue;
        if (entry.directory && st.isDirectory()) masked.push("--tmpfs", entry.path);
        else if (!entry.directory && st.isFile()) masked.push("--ro-bind", "/dev/null", entry.path);
      } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    return {
      executable: launcher,
      args: [
        "--die-with-parent", "--unshare-net", "--unshare-ipc",
        "--ro-bind", "/", "/", "--dev", "/dev",
        ...masked,
        "--bind", root, root, "--bind", home, home,
        ...workspaceSecrets.flatMap(file => ["--ro-bind", "/dev/null", file]),
        ...(worktreeTarget ? ["--bind", worktreeTarget, worktreeTarget] : []),
        ...protectedFiles.flatMap(file => ["--ro-bind", file, file]),
        "--chdir", cwd, "--", executable, ...args,
      ],
    };
  }
  throw new AgentSecurityError("no supported offline sandbox on this platform");
}
