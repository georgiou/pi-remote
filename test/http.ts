import assert from "node:assert/strict";

export function checkHeaders(headers: Headers, stream = false) {
  assert.equal(headers.get("cache-control"), stream ? "no-store, no-transform" : "no-store");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(headers.get("access-control-allow-origin"), null);
}

/** Read a single SSE connection across partial/coalesced chunks, skipping retry and ping frames. */
export function sseFrames(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const nextFrame = async function (): Promise<{ event: string; data: any }> {
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = "message";
        let data: any = undefined;
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
        }
        if (data !== undefined) return { event, data };
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream closed before frame");
      buf += decoder.decode(value, { stream: true });
    }
  };
  const cancel = async () => {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  };
  return { next: nextFrame, cancel };
}
