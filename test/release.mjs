/** Exercise release gates locally without credentials, network requests or tags. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { releaseNotes } from "../scripts/release-notes.mjs";
import { waitForNpm } from "../scripts/wait-for-npm.mjs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const tag = `v${pkg.version}`;
const heading = `## [${pkg.version}] - 2026-01-01`;
const notes = "### Changes\n\n- First change\n- Second change";
const log = `# Changelog\n\n## [Unreleased]\n\n${heading}\n\n${notes}\n\n## [0.0.1] - 2025-01-01\n\n- Old`;
assert.equal(releaseNotes(tag, pkg, lock, log.replaceAll("\n", "\r\n")), notes);
for (const invalid of ["main", "v01.2.3", `${tag}-rc.1`, `${tag}+build`, "v0.0.1"]) {
  assert.throws(() => releaseNotes(invalid, pkg, lock, log), /tag/);
}
assert.throws(() => releaseNotes(tag, { ...pkg, name: "pi-remote" }, lock, log));
assert.throws(() => releaseNotes(tag, pkg, { ...lock, version: "0.0.1" }, log), /package-lock/);
assert.throws(() => releaseNotes(tag, pkg, { ...lock, packages: { "": { ...pkg, version: "0.0.1" } } }, log), /package-lock/);
for (const invalid of [log.replace("[Unreleased]", "[Unreleased]\n- Pending"), log.replace(heading, "## [1.2.3]"),
  log.replace(notes, ""), `${log}\n${heading}\n- Duplicate`]) {
  assert.throws(() => releaseNotes(tag, pkg, lock, invalid), /notes|newest release/);
}
console.log("ok — stable tag, package identity, lockfile and release notes");

// Staging isn't publication. Both metadata and the public download can lag approval.
const archive = Buffer.from("verified tarball");
const url = `https://registry.npmjs.org/${pkg.name}`;
const metadata = `${url}/${pkg.version}`;
const tarball = `${url}/-/pi-remote-${pkg.version}.tgz`;
const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
const published = { name: pkg.name, version: pkg.version, dist: { integrity, tarball } };
const status = code => new Response(null, { status: code });
const replies = [status(404), status(429), status(503), Response.json(published), status(404),
  Response.json(published), new Response(archive)];
const requests = [];
const sleep = async ms => assert.equal(ms, 30_000);
await waitForNpm(pkg.version, archive, { sleep, request: async path => {
  requests.push(path);
  return replies.shift();
} });
assert.deepEqual(requests, [metadata, metadata, metadata, metadata, tarball, metadata, tarball]);

for (const invalid of [{ name: "pi-remote" }, { version: `${pkg.version}-rc.1` },
  { dist: { tarball, integrity: "wrong" } }, { dist: { integrity, tarball: "https://example.org/other.tgz" } }]) {
  await assert.rejects(waitForNpm(pkg.version, archive, { sleep,
    request: async () => Response.json({ ...published, ...invalid }),
  }), assert.AssertionError);
}
await assert.rejects(waitForNpm(pkg.version, archive, { sleep,
  request: async path => path === metadata ? Response.json(published) : new Response("different"),
}), /public npm tarball differs/);
await assert.rejects(waitForNpm(pkg.version, archive, { sleep, request: async () => status(403) }), /HTTP 403/);
await assert.rejects(waitForNpm(pkg.version, archive, { sleep, request: async () => status(404) }), /re-run only failed jobs/);
console.log("ok — wait for npm approval and verify the public version, integrity and tarball bytes");
