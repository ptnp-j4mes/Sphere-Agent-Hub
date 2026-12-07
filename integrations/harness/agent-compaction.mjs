/** Evidence-preserving, deterministic context compression. No model required. */
import { hash } from "./agent-context.mjs";
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const validText = (v, max) => typeof v === "string" && v.length <= max && !v.includes("\0");
export function compactContext({ goal, entries, budgetBytes = 12000 }) {
  if (
    !validText(goal, 4000) ||
    !goal.trim() ||
    !Array.isArray(entries) ||
    entries.length > 128 ||
    !Number.isInteger(budgetBytes) ||
    budgetBytes < 2048 ||
    budgetBytes > 64000
  )
    throw Error("Invalid context compaction request");
  const evidence = entries.map((entry, index) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some((k) => !["role", "text", "id"].includes(k)) ||
      !["user", "assistant", "tool", "decision", "error"].includes(entry.role) ||
      !validText(entry.text, 80000) ||
      (entry.id !== undefined && !validText(entry.id, 160))
    )
      throw Error("Invalid context entry");
    return {
      index,
      role: entry.role,
      ...(entry.id !== undefined ? { id: entry.id } : {}),
      sha256: hash(entry.text),
      text: entry.text,
    };
  });
  const result = { goal, entries: [], omitted: 0, omittedSha256: null, compacted: false };
  if (bytes(result) > budgetBytes - 128) throw Error("Goal exceeds context budget");
  // Reserve recent evidence first. Excerpts are explicitly marked, never invented summaries.
  for (let i = evidence.length - 1; i >= 0; i--) {
    const e = evidence[i];
    let lo = 0,
      hi = e.text.length,
      best = null;
    while (lo <= hi) {
      const n = Math.floor((lo + hi) / 2);
      const candidate = {
        ...e,
        text: e.text.slice(0, n),
        ...(n < e.text.length ? { truncated: true } : {}),
      };
      if (bytes({ ...result, entries: [candidate, ...result.entries] }) <= budgetBytes - 128) {
        best = candidate;
        lo = n + 1;
      } else hi = n - 1;
    }
    if (!best || (e.text.length && !best.text.length)) break;
    result.entries.unshift(best);
  }
  result.omitted = evidence.length - result.entries.length;
  result.omittedSha256 = result.omitted
    ? hash(
        JSON.stringify(
          evidence
            .slice(0, result.omitted)
            .map(({ index, role, id, sha256 }) => ({ index, role, id, sha256 })),
        ),
      )
    : null;
  result.compacted = result.omitted > 0 || result.entries.some((e) => e.truncated);
  if (bytes(result) > budgetBytes) throw Error("Context budget exhausted");
  return result;
}
