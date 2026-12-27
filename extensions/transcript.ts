/** Project pi's session objects onto the fields the browser can display.
 * Never serialize an extension's whole message, result details or content block. */
import { stripVTControlCharacters } from "node:util";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

function image(block: any) {
  const type = block.mimeType ?? block.mediaType ?? block.source?.mediaType;
  const mediaType = typeof type === "string" && /^image\/[\w.+-]{1,64}$/i.test(type) ? type : null;
  return { type: "image", mediaType, placeholder: true };
}

/** Arguments are visible transcript text, not private tool result metadata.
 * Keep JSON inputs, replacing embedded pi image blocks even in nested calls. */
export function toolArguments(args: unknown): unknown {
  let remaining = 10_000;
  function copy(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 32) throw new Error("oversized arguments");
    if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value !== "object" || ArrayBuffer.isView(value)) return;
    if (Array.isArray(value)) {
      if (value.length > remaining) throw new Error("oversized array");
      return value.map(item => copy(item, depth + 1));
    }
    if ("type" in value && value.type === "image") return image(value);
    const out = Object.create(null);
    for (const key of Object.keys(value)) out[key] = copy((value as Record<string, unknown>)[key], depth + 1);
    return out;
  }
  try { return copy(args, 0); } catch { return undefined; }
}

export function stripImages(content: unknown, assistant = false) {
  if (typeof content === "string") return content;
  const blocks: unknown[] = [];
  if (!Array.isArray(content)) return blocks;
  for (const c of content) {
    if (c?.type === "text" && typeof c.text === "string") blocks.push({ type: "text", text: c.text });
    else if (c?.type === "image") blocks.push(image(c));
    else if (assistant && c?.type === "thinking" && !c.redacted && typeof (c.thinking ?? c.text) === "string") {
      blocks.push({ type: "thinking", thinking: c.thinking ?? c.text });
    } else if (assistant && c?.type === "toolCall" && typeof c.id === "string" && typeof c.name === "string") {
      blocks.push({ type: "toolCall", id: c.id, name: c.name, arguments: toolArguments(c.arguments) });
    }
  }
  return blocks;
}

/** Injected by pi only for final text. The worker never loads pi-tui. */
export type Markdown = (content: string | unknown[]) => unknown;

export function sanitizeMessage(msg: unknown, markdown?: Markdown) {
  const m = msg as SessionMessageEntry["message"];
  const role = m?.role;
  const timestamp = typeof m?.timestamp === "number" ? m.timestamp : undefined;
  if (role === "user") return { role, timestamp, content: stripImages(m.content) };
  if (role === "assistant") {
    const content = stripImages(m.content, true);
    return { role, timestamp, content, markdown: markdown?.(content), stopReason: m.stopReason,
      errorMessage: m.errorMessage, provider: m.provider, model: m.model };
  }
  if (role === "toolResult") {
    const diff = m.toolName === "edit" ? (m.details as { diff?: unknown } | undefined)?.diff : undefined;
    return { role, timestamp, toolName: typeof m.toolName === "string" ? m.toolName : "tool",
      toolCallId: typeof m.toolCallId === "string" ? m.toolCallId : undefined, content: stripImages(m.content),
      isError: m.isError === true, durationMs: Number.isFinite(m.durationMs) ? m.durationMs : undefined,
      details: typeof diff === "string" ? { diff } : undefined };
  }
  // Preserve native non-chat records for direct state/history consumers.
  if (role === "bashExecution") {
    return { role, timestamp, command: m.command, output: m.output, exitCode: m.exitCode,
      cancelled: m.cancelled, truncated: m.truncated, excludeFromContext: m.excludeFromContext };
  }
  if (role === "branchSummary") return { role, timestamp, summary: m.summary, fromId: m.fromId };
  if (role === "compactionSummary") return { role, timestamp, summary: m.summary, tokensBefore: m.tokensBefore };
  // Custom messages are published from committed, displayable entries only.
}

/** pi.appendEntry() is extension state, not a displayed pi.sendMessage(). */
export function customEntry(entry: SessionEntry, markdown?: Markdown) {
  const m = entry.type === "custom_message" ? entry
    : entry.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
  if (m?.display !== true) return;
  const label = typeof m.customType === "string" ? stripVTControlCharacters(m.customType.slice(0, 96)) : "";
  const customType = label.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim() || "Extension";
  const content = stripImages(m.content);
  return { kind: "custom", id: entry.id, timestamp: entry.timestamp, customType, content, markdown: markdown?.(content) };
}
