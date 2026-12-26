/** Check the stable release metadata before building. Only notes go to stdout. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export function releaseNotes(tag, pkg, lock, changelog) {
  assert.match(tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "expected a stable vX.Y.Z tag");
  assert.equal(pkg.name, "@georgiou/pi-remote");
  assert.equal(pkg.repository.url, "git+https://github.com/georgiou/pi-remote.git");
  assert.equal(pkg.publishConfig.access, "public");
  assert.equal(tag, `v${pkg.version}`, "tag and package.json version differ");
  for (const entry of [lock, lock.packages[""]]) {
    assert.equal(entry.name, pkg.name, "stale package-lock.json name");
    assert.equal(entry.version, pkg.version, "stale package-lock.json version");
  }

  // Pi reads level-two headings. Keep one entry per stable version, newest first.
  const [, pending, ...releases] = changelog.replaceAll("\r\n", "\n").split(/^## /m);
  assert.equal(pending?.trim(), "[Unreleased]", "move pending notes under a dated release heading");
  const [heading, ...body] = (releases[0] ?? "").split("\n");
  assert.equal(heading.match(/^\[([\d.]+)\] - \d{4}-\d{2}-\d{2}$/)?.[1], pkg.version,
    `expected ## [${pkg.version}] - YYYY-MM-DD as the newest release`);
  assert.equal(releases.filter(section => section.startsWith(`[${pkg.version}]`)).length, 1, "duplicate release notes");
  const notes = body.join("\n").trim();
  assert(notes, "empty release notes");
  return notes;
}

if (import.meta.main) {
  const read = path => readFileSync(path, "utf8");
  console.log(releaseNotes(process.argv[2], JSON.parse(read("package.json")),
    JSON.parse(read("package-lock.json")), read("CHANGELOG.md")));
}
