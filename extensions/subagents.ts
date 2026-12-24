/** Optional pi-subagents integration via its documented in-process RPC v1.
 * No package imports, browser-selected methods, job files or child transcripts. */
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const rpc = "subagents:rpc:v1:";
const changes = ["jobs-changed", "async-started", "async-complete", "child-status", "process-terminal"];

function label(value: unknown, limit: number) {
  if (typeof value !== "string") return;
  return stripVTControlCharacters(value.slice(0, 512)).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim().slice(0, limit) || undefined;
}

// Copy just the public fleet display fields. In particular, don't forward
// status text, asyncSnapshot, details, run IDs, session paths or RPC errors.
function fleetSummary(fleet: any) {
  if (fleet?.version !== 1 || !Array.isArray(fleet.entries) ||
      typeof fleet.totalActive !== "number" || !Number.isSafeInteger(fleet.totalActive) || fleet.totalActive <= 0) return null;
  const entries = [];
  for (const item of fleet.entries.slice(0, Math.min(16, fleet.totalActive))) {
    const agent = label(item?.agent, 96);
    if (!agent) continue;
    const count = item.tokens?.total;
    entries.push({ agent, role: label(item.role, 96), activity: label(item.activity, 240),
      model: label(item.model, 128), tokens: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined });
  }
  return { totalActive: fleet.totalActive, entries };
}
export type Fleet = ReturnType<typeof fleetSummary>;

/** One subscription per watched view, shared across all its SSE clients. */
export function watchSubagents(events: ExtensionAPI["events"], sessionId: string, publish: (fleet: Fleet) => void) {
  const subscriptions: (() => void)[] = [];
  let enabled = false, dirty = false;
  let timer: NodeJS.Timeout | undefined;
  let cancel: (() => void) | undefined;

  function request(method: "ping" | "status", done: (data: any) => void) {
    const requestId = randomUUID();
    let off: (() => void) | undefined;
    const timeout = setTimeout(finish, 4000).unref();
    function stop() {
      clearTimeout(timeout);
      off?.();
      cancel = undefined;
    }
    function finish(data?: unknown) {
      if (cancel !== stop) return;
      stop();
      done(data);
    }
    cancel = stop;
    try {
      off = events.on(`${rpc}reply:${requestId}`, (reply: any) => {
        if (reply?.requestId !== requestId || reply.version !== 1 ||
            (reply.method !== undefined && reply.method !== method)) return;
        finish(reply.success === true ? reply.data : undefined);
      });
      events.emit(rpc + "request", { version: 1, method, requestId });
    } catch {
      // A delayed refresh can meet a pi runtime that's shutting down.
      finish();
    }
  }

  function refresh() {
    if (!enabled) return;
    dirty = true;
    if (timer || cancel) return;
    // Coalesce bursts, including changes that arrive during a status read.
    timer = setTimeout(() => {
      timer = undefined;
      dirty = false;
      request("status", data => {
        publish(fleetSummary(data?.fleet));
        if (dirty) refresh();
      });
    }, 250).unref();
  }

  function ready(data: any) {
    if (!sessionId || data?.session?.sessionId !== sessionId || data.capabilities?.fleetStatus?.version !== 1) return;
    if (!enabled) {
      cancel?.(); // A ready event can beat the initial ping reply.
      enabled = true;
      for (const name of changes) subscriptions.push(events.on(`subagent:${name}`, refresh));
    }
    refresh();
  }

  function dispose() {
    enabled = false;
    clearTimeout(timer);
    cancel?.();
    for (const off of subscriptions.splice(0)) off();
  }

  // Either extension can load first. Ping also covers /web after startup.
  subscriptions.push(events.on(rpc + "ready", ready));
  request("ping", ready);
  return { refresh, dispose };
}
