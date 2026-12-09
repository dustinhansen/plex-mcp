// The build checks plex-mcp shares with its sibling servers, run from
// @dustinhansen/mcp-kit with this repo's paths and names. The kit holds each
// check's rules and its own tests of them. This file holds what only this repo
// knows: which files each check has to read, and the facts about those files
// that show a check found something to read in them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkEnvExample,
  checkIssueFormLabels,
  checkPublisherPin,
  checkReleaseCall,
  checkTypeScriptOnly,
  descriptions,
  envBlockLines,
  envTableRows,
  sweepDocVoice,
  sweepEmDashes,
  sweepEnvBlocks,
  sweepLoopbackPorts,
  sweepNarration,
  sweepSemicolons,
  SERVER_RELEASE,
  type Rule,
} from "@dustinhansen/mcp-kit";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

// The runtime sources as git pathspecs: every tracked source outside `test/`.
// Tool descriptions and error messages reach a client's model and its user,
// so the em-dash and semicolon checks read these.
const RUNTIME_SOURCES = ["index.ts", "lib", "types", "smoke.ts"];
const RUNTIME_MUST_READ = ["index.ts", "lib/tools-read.ts", "smoke.ts"];

// The kit lets the org account that carries this word through, since its
// other servers live there. This repo's source, tests and workflows name that
// account only to call the kit's release workflow, so the account name fails
// anywhere else. Built from pieces, so this file reads clean.
const RELEASE_CALL = `${SERVER_RELEASE}@`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HOME_LAB_ACCOUNT: Rule = [
  "the home lab account",
  new RegExp(`(?!${RELEASE_CALL})dustinhansen-${"home"}${"lab"}`, "i"),
];

test("no tracked Markdown file, issue form or listing carries a generated-prose tell, a semicolon, an em dash or a stray date", () => {
  assert.deepEqual(
    sweepDocVoice({
      root,
      mustRead: ["README.md", "docs/publishing.md", ".github/ISSUE_TEMPLATE/bug_report.yml"],
      packageJson: "package.json",
      serverJson: "server.json",
      envExample: ".env.example",
    }),
    [],
  );
});

test("the doc-voice check has server.json descriptions to read", () => {
  assert.ok(descriptions(JSON.parse(read("server.json"))).length > 1);
});

test("no tracked runtime source has an em dash", () => {
  assert.deepEqual(sweepEmDashes({ root, paths: RUNTIME_SOURCES, mustRead: RUNTIME_MUST_READ }), []);
});

test("no string literal or comment in a tracked runtime source has a semicolon", () => {
  assert.deepEqual(sweepSemicolons({ root, paths: RUNTIME_SOURCES, mustRead: RUNTIME_MUST_READ }), []);
});

test("no tracked source, test or workflow file narrates history", () => {
  assert.deepEqual(
    sweepNarration({ root, mustRead: ["index.ts", "test/server.test.ts"], extraTerms: [HOME_LAB_ACCOUNT] }),
    [],
  );
});

test("the home lab account term matches the account name and not this repo's package names or the kit's release call", () => {
  const account = `dustinhansen-${"home"}${"lab"}`;
  assert.equal(HOME_LAB_ACCOUNT[1].test(`// Lives in ${account}.`), true);
  assert.equal(HOME_LAB_ACCOUNT[1].test(`uses: ${account}/mcp-kit/.github/workflows/ci.yml@main`), true);
  assert.equal(HOME_LAB_ACCOUNT[1].test("const IMAGE = \"ghcr.io/dustinhansen/plex-mcp\";"), false);
  assert.equal(HOME_LAB_ACCOUNT[1].test(`    uses: ${SERVER_RELEASE}@${"0".repeat(40)} # v0.4.0`), false);
});

test("no tracked file is JavaScript", () => {
  assert.deepEqual(checkTypeScriptOnly({ root, mustRead: ["index.ts", "test/server.test.ts"] }), []);
});

test("no .env block in the tracked Markdown runs a command or comments after a value", () => {
  assert.deepEqual(sweepEnvBlocks({ root, mustRead: ["README.md", "docs/docker.md"] }), []);
});

test("the docs' .env blocks are found, so the .env-block check has something to check", () => {
  for (const path of ["README.md", "docs/docker.md"]) {
    assert.ok(envBlockLines(path, read(path)).some((hit) => hit.text.startsWith("PLEX_MCP_PATH_SECRET=")), path);
  }
});

// docs/remote-access.md is the page that shows how to publish the port beyond
// this host, so its example is the wide mapping on purpose.
test("no other doc or workflow publishes a port beyond loopback", () => {
  assert.deepEqual(
    sweepLoopbackPorts({ root, skip: ["docs/remote-access.md"], mustRead: ["README.md", "docs/docker.md"] }),
    [],
  );
});

test(".env.example matches the README's Environment variables table and the Dockerfile", () => {
  assert.deepEqual(checkEnvExample({ root, dockerfile: "Dockerfile" }), []);
});

test("the README table yields the variables, with the 3 the image needs marked required", () => {
  const rows = envTableRows(read("README.md"));
  assert.ok(rows.some((row) => row.names.includes("TAUTULLI_API_KEY")));
  const required = rows.filter((row) => row.required.toLowerCase() !== "no").flatMap((row) => row.names).sort();
  assert.deepEqual(required, ["PLEX_MCP_PATH_SECRET", "PLEX_TOKEN", "PLEX_URL"]);
});

test("every label an issue form applies is created by publishing.md, or ships with GitHub and isn't deleted there", () => {
  assert.deepEqual(
    checkIssueFormLabels({
      root,
      mustRead: [".github/ISSUE_TEMPLATE/bug_report.yml", ".github/ISSUE_TEMPLATE/feature_request.yml"],
    }),
    [],
  );
});

// release.yml calls the kit's release workflow for everything after ci, pinned
// to the kit version package.json installs and granting exactly the scopes the
// called jobs ask for.
test("release.yml calls the kit's release workflow at the installed version", () => {
  assert.deepEqual(checkReleaseCall({ root }), []);
});

// The server-json job validates server.json with the mcp-publisher download the
// kit's release workflow publishes with, so a pull request is checked by the
// same release of the registry's rules that the release will meet.
test("the server-json job downloads the mcp-publisher the kit's release workflow publishes with", () => {
  assert.deepEqual(checkPublisherPin({ root }), []);
});
