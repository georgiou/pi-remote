/** Exercise release gates locally without credentials, network requests or tags. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { releaseNotes } from "../scripts/release-notes.mjs";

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
