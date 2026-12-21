/** Detached entry point. Node 22.19+ runs these erasable TS modules directly.
 * The parent sends only validated hub options over the inherited IPC channel. */
import { realpathSync } from "node:fs";
import { HubServer } from "./hub.ts";
import type { Launch } from "./background.ts";

async function run({ path, options, pairs, admin }: Launch): Promise<void> {
  const hub = new HubServer(path, options, pairs, admin);
  const pair = hub.pair();
  const starting = hub.start();
  const shutdown = async () => {
    process.off("disconnect", shutdown);
    if (process.connected) process.disconnect?.();
    await starting.catch(() => {});
    await hub.stop();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.once("disconnect", shutdown);
  await starting;
  if (!process.connected) return shutdown();
  process.once("message", message => {
    if (message === "commit") process.off("disconnect", shutdown);
    process.disconnect?.();
  });
  process.send!({ pair });
}

// argv retains symlinks (e.g. macOS /var → /private/var); ESM resolves them.
if (process.send && process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  process.send({ ready: true });
  process.once("message", (config: Launch) => {
    run(config).catch(err => {
      if (process.connected) process.send!({ error: err.message }, () => {
        if (process.connected) process.disconnect?.();
      });
    });
  });
}
