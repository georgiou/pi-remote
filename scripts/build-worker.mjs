/** npm prepack only. Pi loads the extension as TypeScript, but a detached
 * Node process cannot strip types from files installed under node_modules. */
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
// Follow only the worker's imports. Keep the same depth as extensions/ so
// the worker can still find ../web/index.html relative to its own module.
execFileSync(process.execPath, [
  join(root, "node_modules/typescript/bin/tsc"), "--strict", "--noEmitOnError", "--skipLibCheck",
  "--target", "es2023", "--module", "esnext", "--moduleResolution", "bundler",
  "--erasableSyntaxOnly", "--rewriteRelativeImportExtensions",
  "--rootDir", "extensions", "--outDir", dist, "extensions/hub-worker.ts",
], { cwd: root, stdio: "inherit" });
writeFileSync(join(dist, "package.json"), '{"type":"module"}\n');
