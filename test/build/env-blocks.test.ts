// A fenced block made only of `NAME=value` lines and comments is a `.env` the
// docs tell you to write. Docker reads it as plain lines: `--env-file` runs no
// command substitution and keeps a trailing comment as part of the value, so
// `$(` or a `#` after a value on the same line puts that text in the variable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fencedBlocks, repoRoot, trackedFiles, type LineHit } from "./sweep.ts";

const assignment = /^[A-Z][A-Z0-9_]*=/;

// The lines of each fenced block whose non-blank lines are all assignments or
// comments, with at least one assignment. Lines are trimmed, so a block
// indented under a list item counts too.
function envBlockLines(path: string, source: string): LineHit[] {
  const lines = source.split("\n");
  return fencedBlocks(lines).blocks.flatMap(({ body }) => {
    const hits = body
      .map((i) => ({ path, line: i + 1, text: lines[i].trim() }))
      .filter((hit) => hit.text !== "");
    const isEnv = hits.some((hit) => assignment.test(hit.text)) &&
      hits.every((hit) => assignment.test(hit.text) || hit.text.startsWith("#"));
    return isEnv ? hits : [];
  });
}

// An assignment Docker would read differently from how it looks: one that
// runs a command, or carries a comment after its value. A `#` with no space
// before it is part of the value to both compose and `--env-file`.
function breaksEnvFile(hit: LineHit): boolean {
  return assignment.test(hit.text) && (hit.text.includes("$(") || /\s#/.test(hit.text));
}

function offenders(path: string, source: string): string[] {
  return envBlockLines(path, source).filter(breaksEnvFile).map((hit) => `${hit.path}:${hit.line} ${hit.text}`);
}

test("no .env block in the tracked Markdown runs a command or comments after a value", () => {
  const files = trackedFiles(["*.md"]);
  const found = files.flatMap((path) => offenders(path, readFileSync(join(repoRoot, path), "utf8")));
  assert.deepEqual(found, []);
});

test("the docs' .env blocks are found, so the sweep has something to check", () => {
  const blocks = ["README.md", "docs/docker.md"].map((path) => envBlockLines(path, readFileSync(join(repoRoot, path), "utf8")));
  for (const lines of blocks) assert.ok(lines.some((hit) => hit.text.startsWith("MCP_PATH_SECRET=")));
});

test("a command substitution or a trailing comment in a .env block is caught", () => {
  const doc = "```sh\nPLEX_TOKEN=<token>   # from login\nMCP_PATH_SECRET=$(openssl rand -hex 32)\n```\n";
  assert.deepEqual(offenders("x.md", doc), [
    "x.md:2 PLEX_TOKEN=<token>   # from login",
    "x.md:3 MCP_PATH_SECRET=$(openssl rand -hex 32)",
  ]);
});

test("a shell block that also runs commands is not a .env block", () => {
  const doc = "```sh\nVERSION=$(node -p 1)\ngit tag v$VERSION\n```\n";
  assert.deepEqual(offenders("x.md", doc), []);
});

test("a .env block indented under a list item is read, and a fence quoted inside a longer one is not", () => {
  const doc = "1. Write it:\n\n   ```\n   MCP_PATH_SECRET=$(openssl rand -hex 32)\n   ```\n\n````md\n```sh\nA=1 # x\n```\n````\n";
  assert.deepEqual(offenders("x.md", doc), ["x.md:4 MCP_PATH_SECRET=$(openssl rand -hex 32)"]);
});
