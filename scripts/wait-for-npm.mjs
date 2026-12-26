/** Check public npm after maintainer approval. Never authenticate, stage or approve here. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const name = "@georgiou/pi-remote";
const registry = `https://registry.npmjs.org/${name}`;

async function readPublic(url, request) {
  let response;
  try {
    response = await request(url, { signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" });
    if (response.status === 200) return Buffer.from(await response.arrayBuffer());
    await response.body?.cancel();
  } catch (error) {
    console.warn(`npm registry request failed: ${error.message}`);
    return;
  }
  // A staged or still-propagating version isn't visible to anonymous clients yet.
  if (response.status !== 404 && response.status !== 429 && response.status < 500) {
    throw new Error(`Unexpected npm registry response: HTTP ${response.status}`);
  }
}

export async function waitForNpm(version, tarball, { request = fetch, sleep = delay } = {}) {
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const download = `${registry}/-/pi-remote-${version}.tgz`;
  for (let attempt = 0; attempt <= 60; attempt++) {
    if (attempt) await sleep(30_000);
    const data = await readPublic(`${registry}/${version}`, request);
    if (!data) continue;
    const pkg = JSON.parse(data.toString());
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, version);
    assert.equal(pkg.dist?.integrity, integrity, "npm integrity differs from the tested tarball");
    assert.equal(pkg.dist.tarball, download, "unexpected npm tarball URL");
    const published = await readPublic(download, request);
    if (!published) continue;
    assert(tarball.equals(published), "public npm tarball differs from the tested artifact");
    return;
  }
  throw new Error(`${name}@${version} not yet public. After npm approval, re-run only failed jobs.`);
}

if (import.meta.main) {
  const version = process.argv[2];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  console.log(`Waiting for ${name}@${version}. Review Staged Packages on npm and approve with 2FA.`);
  await waitForNpm(version, readFileSync(`release/georgiou-pi-remote-${version}.tgz`));
  console.log("The public npm tarball matches the verified artifact.");
}
