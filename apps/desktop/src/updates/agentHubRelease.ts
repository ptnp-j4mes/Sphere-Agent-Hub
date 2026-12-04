// @effect-diagnostics nodeBuiltinImport:off -- Native Keychain and bounded synchronous journal checks at the updater boundary.
import { execFile } from "node:child_process";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";

export const AGENT_HUB_KEYCHAIN_SERVICE = "T3 Agent Hub Update Token";
export const isAgentHubBuild = (version: string) => version.includes("-agenthub.");
export const isAgentHubReleaseVersion = (version: string) =>
  /^\d+\.\d+\.\d+-agenthub\.\d{8}\.\d+$/.test(version);
export function matchesAgentHubBrand(current: string, candidate: string): boolean {
  return isAgentHubBuild(current)
    ? isAgentHubReleaseVersion(candidate)
    : !isAgentHubBuild(candidate);
}

export function agentHubPrivateFeed(config: Record<string, string>) {
  const { owner, repo } = config;
  // A signed feed must be explicitly private and GitHub-hosted; never use an embedded token.
  if (
    config.provider !== "github" ||
    config.private !== "true" ||
    config.channel !== "latest" ||
    config.token !== undefined ||
    !owner ||
    !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) ||
    !repo ||
    !/^[A-Za-z0-9_.-]+$/.test(repo) ||
    config.host !== undefined ||
    config.protocol !== undefined
  )
    return null;
  return { provider: "github" as const, owner, repo, private: true, channel: "latest" };
}

/** Read an explicitly provisioned, repository-scoped credential into main-process memory only.
 * Do not use process.env, a shell, logs, renderer IPC or the user's general gh login.
 */
export function readAgentHubUpdateToken(owner: string, repo: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", AGENT_HUB_KEYCHAIN_SERVICE, "-a", owner + "/" + repo, "-w"],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 4096 },
      (error, stdout) => {
        const token = error ? "" : stdout.trim();
        resolve(/^github_pat_[A-Za-z0-9_]{20,250}$/.test(token) ? token : null);
      },
    );
  });
}

const TERMINAL = new Set(["completed", "failed", "blocked", "rejected", "cancelled"]);
const JOB_FILE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/;
const MAX_JOB_SIZE = 256 * 1024;
export type AgentHubUpdateGuard = { allowed: true } | { allowed: false; message: string };
/** Conservative pre-restart snapshot; pending approvals, running work and unreadable journals block install.
 * Stop submitting MCP work before updating. This is not a cross-process admission lock.
 */
export function checkAgentHubJobsBeforeInstall(baseDir: string): AgentHubUpdateGuard {
  const directory = join(baseDir, "agent-hub", "harness", "jobs");
  const unavailable = {
    allowed: false as const,
    message: "Cannot verify the local MCP job journal. Update not installed.",
  };
  try {
    let entries: string[];
    try {
      if (!lstatSync(directory).isDirectory()) return unavailable;
      entries = readdirSync(directory).filter((name) => JOB_FILE.test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { allowed: true };
      return unavailable;
    }
    if (entries.length > 1024) return unavailable;
    let pending = 0;
    for (const name of entries) {
      const fd = openSync(
        join(directory, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > MAX_JOB_SIZE ||
          (stat.mode & 0o077) !== 0 ||
          (process.getuid && stat.uid !== process.getuid())
        )
          return unavailable;
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!n) break;
          offset += n;
        }
        const after = fstatSync(fd);
        if (offset !== stat.size || after.size !== stat.size || after.nlink !== 1)
          return unavailable;
        const job: unknown = JSON.parse(bytes.subarray(0, offset).toString("utf8"));
        if (!job || typeof job !== "object" || !("phase" in job) || typeof job.phase !== "string")
          return unavailable;
        if (!TERMINAL.has(job.phase) || ("postPending" in job && job.postPending)) pending++;
      } finally {
        closeSync(fd);
      }
    }
    return pending
      ? {
          allowed: false,
          message:
            "Finish or cancel " + pending + " pending MCP job(s) before installing the update.",
        }
      : { allowed: true };
  } catch {
    return unavailable;
  }
}
