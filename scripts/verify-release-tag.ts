#!/usr/bin/env node
// The release workflow's verify job: a release tag publishes only when it is
// `v` plus every version field the release ships. npm, the image tag and the
// MCP registry entry each read a different one of those fields, so a tag that
// disagrees with any of them would publish three artifacts under two versions.
// The unit test in test/server.test.ts holds the files to each other. This
// adds the tag, which only exists once a release is published.
//
//   node scripts/verify-release-tag.ts <tag> <prerelease>
//
// <prerelease> is the release's own flag, "true" or "false". It decides npm's
// dist-tag, whether the image moves :latest and whether the registry entry is
// published, so it has to agree with the version: a 0.9.1-rc.1 released as
// final would become the version every `npx` and `docker pull` gets.
//
// The check is mcp-kit's release-tag check, which also holds server.json's
// name to package.json's mcpName and the Dockerfile's registry label. It reads
// the dev dependencies, so the job runs `npm ci --ignore-scripts` first.
//
// Exits 1 listing every disagreement, or 0 printing the version.

import { fileURLToPath } from "node:url";
import { checkReleaseTag } from "@dustinhansen/mcp-kit";

/** The image name without its tag, which server.json's oci entry has to use. */
export const IMAGE = "ghcr.io/dustinhansen/plex-mcp";

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [tag = "", prerelease = ""] = process.argv.slice(2);
  const violations = checkReleaseTag({ root: fileURLToPath(new URL("..", import.meta.url)), tag, prerelease, image: IMAGE });
  if (violations.length > 0) {
    for (const violation of violations) console.error(`verify: ${violation}`);
    process.exit(1);
  }
  console.log(`verify: ${tag} matches every version field`);
}
