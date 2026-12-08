// The release workflow's verify job, run as the workflow runs it. mcp-kit's
// own tests cover the release-tag rules. These show the script reads every
// version field this repo ships and holds the image to this repo's name.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE } from "../../scripts/verify-release-tag.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const script = join(repoRoot, "scripts/verify-release-tag.ts");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");
const { version } = JSON.parse(read("package.json")) as { version: string };
// The flag a correct release of the real version carries, so these tests pass
// on a release candidate as well as on a final version.
const prerelease = String(version.includes("-"));

// The script as the workflow runs it, with its exit code and both streams.
function run(...args: string[]) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" }) };
  } catch (error) {
    const failed = error as { status: number | null; stderr: string };
    return { code: failed.status, out: failed.stderr };
  }
}

test("the tag for package.json's version passes", () => {
  assert.deepEqual(run(`v${version}`, prerelease), { code: 0, out: `verify: v${version} matches every version field\n` });
});

test("a tag that differs from package.json's version fails and names every field", () => {
  const { code, out } = run("v9.9.9", "false");
  assert.equal(code, 1);
  for (const label of [
    "package.json version",
    "package-lock.json version",
    'package-lock.json packages[""].version',
    "server.json version",
    "server.json npm package version",
    `server.json image tag (${IMAGE}:v…)`,
  ]) {
    assert.ok(out.includes(`verify: ${label} is `), `${label} missing from:\n${out}`);
  }
});

test("the image is the one this repo publishes", () => {
  const server = JSON.parse(read("server.json")) as {
    packages: Array<{ registryType: string; identifier: string }>;
  };
  assert.equal(server.packages.find((entry) => entry.registryType === "oci")!.identifier, `${IMAGE}:v${version}`);
});
