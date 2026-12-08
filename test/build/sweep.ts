/**
 * The plumbing the build sweeps share: which tracked files a sweep reads, and
 * which of their lines it flags. Each sweep keeps only its own paths, its own
 * test for a line and the way it words a hit.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** The runtime sources as git pathspecs: every tracked source outside `test/`. */
export const RUNTIME_SOURCES = ["index.ts", "lib", "types", "smoke.ts", "scripts"];

/** A line a sweep flagged. `line` is 1-based and `text` is the line as written. */
export interface LineHit {
  path: string;
  line: number;
  text: string;
}

/** The tracked files under `paths` (git pathspecs), minus any in `skip`. */
export function trackedFiles(paths: readonly string[], skip: readonly string[] = []): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...paths], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && !skip.includes(path));
}

/** The lines of `source` that `matches` flags, labelled with `path`. */
export function matchingLines(path: string, source: string, matches: (line: string) => boolean): LineHit[] {
  return source
    .split("\n")
    .flatMap((text, i) => (matches(text) ? [{ path, line: i + 1, text }] : []));
}

/** The lines `matches` flags across `files`, read from the repo root. */
export function sweepTree(files: readonly string[], matches: (line: string) => boolean): LineHit[] {
  return files.flatMap((path) => matchingLines(path, readFileSync(join(repoRoot, path), "utf8"), matches));
}

// Any indent, so a fence nested under a list item counts too.
const FENCE = /^\s*(`{3,}|~{3,})/;

/** One fenced code block: its body's 0-based line indexes, fences excluded. */
export interface FencedBlock {
  body: number[];
}

/**
 * The fenced code blocks in `lines`. `fenced[i]` is true for every line that
 * is a fence or inside one, and `unclosed` is the 1-based line of a fence that
 * never closes (0 when every fence closes). A fence closes only on a bare
 * marker of its own kind at least as long as the one that opened it.
 */
export function fencedBlocks(lines: readonly string[]): { blocks: FencedBlock[]; fenced: boolean[]; unclosed: number } {
  const blocks: FencedBlock[] = [];
  const fenced: boolean[] = [];
  let fence = "";
  let opened = 0;
  lines.forEach((line, i) => {
    const marker = FENCE.exec(line)?.[1];
    if (!fence) {
      fenced.push(Boolean(marker));
      if (marker) {
        fence = marker;
        opened = i + 1;
        blocks.push({ body: [] });
      }
      return;
    }
    fenced.push(true);
    if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
    else blocks[blocks.length - 1].body.push(i);
  });
  return { blocks, fenced, unclosed: fence ? opened : 0 };
}
