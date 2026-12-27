/** Read-only, on demand. Both reports use the current branch, not the global
 * session tree, the browser's loaded page, the working tree or the filesystem. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export function usageStats(branch: SessionEntry[]) {
  const totals = {
    records: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    reasoning: 0, imageOutput: 0, cacheWrite1h: 0,
    reported: null as number | null, estimated: null as number | null, missingCost: 0,
  };
  for (const entry of branch) {
    const usage = entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")
      ? entry.message.usage : entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary"
        ? entry.usage : undefined;
    if (!usage || typeof usage !== "object") continue;
    totals.records++;
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "imageOutput", "cacheWrite1h"] as const) {
      const n = usage[key];
      if (n !== undefined && Number.isSafeInteger(n) && n >= 0) totals[key] += n;
    }
    const cost = usage.cost;
    if (Number.isFinite(cost?.total) && cost.total >= 0) {
      const key = cost.totalFromProvider === true ? "reported" : "estimated";
      totals[key] = (totals[key] ?? 0) + cost.total;
    } else totals.missingCost++;
  }
  // Reasoning and images are part of output; one-hour writes are part of cacheWrite.
  return { ...totals, total: totals.input + totals.output + totals.cacheRead + totals.cacheWrite };
}

interface Change {
  tool: "edit" | "write";
  path: string;
  patch?: string;
  diff?: string;
  truncated?: boolean;
  added?: number;
  removed?: number;
}

/** Only accept pi's single-file format. In particular don't mistake file
 * headers for changed lines or enable copying a truncated/mismatched patch. */
function patchCounts(path: string, patch: string) {
  const header = `--- ${path}\n+++ ${path}\n`;
  if (!patch.startsWith(header + "@@ ")) return;
  let old = 0, next = 0, added = 0, removed = 0;
  for (const line of patch.slice(header.length).replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@$/.exec(line);
      if (!hunk || old || next) return;
      old = Number(hunk[1] ?? 1);
      next = Number(hunk[2] ?? 1);
    } else if (line.startsWith("+")) { next--; added++; }
    else if (line.startsWith("-")) { old--; removed++; }
    else if (line.startsWith(" ")) { old--; next--; }
    else if (line !== "\\ No newline at end of file") return;
  }
  if (!old && !next && (added || removed)) return { added, removed };
}

export function sessionChanges(branch: SessionEntry[]) {
  const calls = new Map<string, Change>();
  const matches: { change: Change; details: unknown }[] = [];
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      calls.clear();
      for (const c of m.content) {
        if (c?.type !== "toolCall" || typeof c.id !== "string" || !c.id || (c.name !== "edit" && c.name !== "write")) continue;
        const path = c.arguments?.path;
        if (typeof path === "string" && path.length && path.length <= 4096 && !/[\p{Cc}\p{Bidi_Control}]/u.test(path)) {
          calls.set(c.id, { tool: c.name, path });
        }
      }
    } else if (m.role === "toolResult") {
      const change = calls.get(m.toolCallId);
      calls.delete(m.toolCallId);
      if (change && m.toolName === change.tool && m.isError === false) matches.push({ change, details: m.details });
    } else if (m.role === "user") calls.clear();
  }
  // Prefer a whole native unified patch. Never offer a partial patch for copy.
  let budget = 524_288;
  const changes = matches.slice(-100).reverse().map(({ change, details }) => {
    if (change.tool !== "edit") return change;
    const { patch, diff } = (details ?? {}) as { patch?: unknown; diff?: unknown };
    const limit = Math.min(131_072, budget);
    if (typeof patch === "string" && patch.length <= limit) {
      const counts = patchCounts(change.path, patch);
      if (counts) {
        budget -= patch.length;
        return { ...change, patch, ...counts };
      }
    }
    if (typeof diff === "string" && diff.length) {
      change.diff = diff.slice(0, limit);
      budget -= change.diff.length;
      if (diff.length > limit) change.truncated = true;
      else {
        change.added = diff.match(/^\+/gm)?.length ?? 0;
        change.removed = diff.match(/^-/gm)?.length ?? 0;
      }
    } else if (typeof patch === "string" && patch.length > limit) change.truncated = true;
    return change;
  });
  return { total: matches.length, changes };
}
