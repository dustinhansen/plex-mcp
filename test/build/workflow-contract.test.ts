// The safety contract for .github/workflows/, read from the raw YAML source
// rather than a full parser, so it needs no dependency and reads in one file.
// A floating action tag, a job with no timeout, a trigger that hands fork code
// the base repository's context, or a token broader than it needs changes
// nothing visible until it is misused, so the PR that introduces one is the
// only reliable place to catch it.
//
// The guarantees any workflow should keep (pinned actions, job timeouts, no
// fork-exposed trigger, a read-only default token, and write scopes and
// secrets only where an allowlist names them) come from mcp-kit's workflow
// contract, with this repo's allowlists. The rest of this file is the
// release's own shape, which only this repo's release.yml has.
//
// Each guarantee is asserted to hold over the real tree and shown to fail on a
// mutation of the real files, so a sweep that has quietly stopped matching
// anything cannot pass for one that holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkWorkflowContract,
  secretViolations,
  writeScopeViolations,
  WORKFLOWS_DIR,
  type SecretGrant,
  type Workflow,
  type WriteGrant,
} from "@dustinhansen/mcp-kit";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflowsDir = join(repoRoot, WORKFLOWS_DIR);

type Block = { inline: string; body: string };
type Sweep = (dir: string) => string[];
type Mutation = [name: string, from: string, to: string, sweep: Sweep, expected: string | string[]];

function workflowFiles(dir: string) {
  return readdirSync(dir).sort();
}

// Every workflow file's name and raw source, in sorted order: the one place
// the sweeps below read the directory.
function* eachWorkflow(dir: string) {
  for (const name of workflowFiles(dir)) {
    yield { name, source: readFileSync(join(dir, name), "utf8") };
  }
}

// The lines directly under a `key:` declared at `indent` spaces, stopping at
// the next line whose own indent is no deeper. A blank line or a comment does
// not end the block, since YAML lets either sit anywhere inside one, and a
// comment at the key's own indent would otherwise hide the grant below it.
// `inline` is whatever follows the key on its own line.
function childBlock(source: string, key: string, indent: number): Block | null {
  const prefix = " ".repeat(indent);
  const lines = source.split("\n");
  const at = lines.findIndex((line) => line === `${prefix}${key}:` || line.startsWith(`${prefix}${key}: `));
  if (at === -1) return null;

  const body: string[] = [];
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && !line.trim().startsWith("#") && line.match(/^ */)![0].length <= indent) break;
    body.push(line);
  }
  return { inline: lines[at].slice(prefix.length + key.length + 1).trim(), body: body.join("\n") };
}

// Each job under `jobs:`, as its key and the raw text of its own block. A
// quoted key or a trailing comment on the header is still a header: without
// that, `deploy: # why` folds into the job above and its grants are never
// read.
function jobBlocks(source: string) {
  const jobsBlock = childBlock(source, "jobs", 0);
  if (jobsBlock === null) return [];

  const jobs: Array<{ name: string; lines: string[] }> = [];
  let current: { name: string; lines: string[] } | null = null;
  for (const line of jobsBlock.body.split("\n")) {
    const header = line.match(/^ {2}["']?([A-Za-z0-9_-]+)["']?:(?:\s+#.*)?\s*$/);
    if (header) {
      if (current) jobs.push(current);
      current = { name: header[1], lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) jobs.push(current);
  return jobs.map((job) => ({ name: job.name, body: job.lines.join("\n") }));
}

// A `key:` block's entries as trimmed lines, the inline form included. Null
// when the key is absent, which callers distinguish from an empty block.
// Comment lines are dropped, so a note inside a block is not an entry.
function blockEntries(block: Block | null) {
  if (block === null) return null;
  return [block.inline, ...block.body.split("\n").map((line) => line.trim())].filter(
    (entry) => entry !== "" && !entry.startsWith("#"),
  );
}

// Every `uses:` line in a workflow, wherever it sits: a step's action, or a
// job's call into a reusable workflow (no leading `-`). `value` is the
// reference before any trailing comment; `comment` is what follows `#`.
function usesLines(source: string) {
  return [...source.matchAll(/^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(.+?))?\s*$/gm)]
    .map(([, value, comment]) => ({ value, comment }));
}

const withoutComment = (text: string) => text.replace(/\s*#.*$/, "").trim();

// Every job-level write grant in the repository, as (workflow file, job,
// scope). Adding a row is the review: it is the diff that shows a job gaining
// a write token. Only release.yml writes: npm and the registry log in through
// OIDC, the image legs push by digest, and the job that names the image also
// signs its attestation, which takes an OIDC token too.
const WRITE_ALLOWLIST: WriteGrant[] = [
  ["release.yml", "npm", "id-token"],
  ["release.yml", "image-build", "packages"],
  ["release.yml", "image", "packages"],
  ["release.yml", "image", "attestations"],
  ["release.yml", "image", "id-token"],
  ["release.yml", "registry", "id-token"],
];

// The checks a pull request reports, by the names GitHub gives them: the job
// key, plus the value in parentheses for a one-axis matrix. A required-check
// ruleset matches these names, so a renamed job, a dropped matrix leg or a
// name: override leaves the ruleset waiting on a check that never reports.
// A job-level if: can skip a check, which a ruleset reads as passed.
const CI = "ci.yml";
const CHECK_NAMES = [
  "build",
  "artifact-smoke (22)",
  "artifact-smoke (24)",
  "artifact-smoke (26)",
  "container-smoke (linux/amd64)",
  "container-smoke (linux/arm64)",
  "server-json",
];

// ci.yml's source, or null when the swept directory has none.
function ciSource(dir: string) {
  return workflowFiles(dir).includes(CI) ? readFileSync(join(dir, CI), "utf8") : null;
}

function checkNameViolations(dir: string) {
  const source = ciSource(dir);
  if (source === null) return [`there is no ${CI}`];
  const violations: string[] = [];
  if (!/^name: ci$/m.test(source)) violations.push(`${CI} is no longer named "ci"`);

  const names: string[] = [];
  for (const job of jobBlocks(source)) {
    for (const key of ["name", "if"]) {
      if (new RegExp(`^ {4}["']?${key}["']?[ \\t]*:`, "m").test(job.body)) {
        violations.push(`${CI} job "${job.name}" sets ${key}:, which renames or skips its check`);
      }
    }
    const matrix = blockEntries(childBlock(job.body, "matrix", 6));
    if (matrix === null) {
      names.push(job.name);
      continue;
    }
    const axis = matrix.length === 1 ? matrix[0].match(/^[\w-]+:\s*\[(.*)\]$/) : null;
    if (!axis) {
      violations.push(`${CI} job "${job.name}" has a matrix that is not one inline list, so its check names are not pinned here`);
      continue;
    }
    for (const value of axis[1].split(",")) names.push(`${job.name} (${value.trim()})`);
  }
  if (names.join("\n") !== CHECK_NAMES.join("\n")) {
    violations.push(`${CI}'s checks are [${names.join(", ")}] rather than [${CHECK_NAMES.join(", ")}]`);
  }
  return violations;
}

// The secrets a job may read, as (workflow file, job, secret): a read with
// no row fails, and so does a row its job no longer reads. The image jobs log
// in to GHCR with the job token, which packages: write scopes to this
// repository's packages. npm and the registry log in through OIDC and need
// none. ci.yml reads no secret at all, which is the kit's default.
const SECRET_ALLOWLIST: SecretGrant[] = [
  ["release.yml", "image-build", "GITHUB_TOKEN"],
  ["release.yml", "image", "GITHUB_TOKEN"],
];

// A prerelease is not yet a version for everyone, so nothing
// that reaches everyone who does not ask for a version may carry one: npm's
// latest dist-tag, the image's :latest tag and the MCP registry entry. Each
// step or job that names :latest, and the registry job, must carry exactly
// this guard; a looser condition, or :latest added to an unguarded step, is a
// prerelease shipped as the default. npm publishes under the one expression
// that picks next for a prerelease. Whole-line comments are not code. The
// sweep reads the literal text, so a tool that spells the tag some other way
// is for review to catch.
const RELEASE = "release.yml";
const PRERELEASE_GUARD = "if: ${{ !github.event.release.prerelease }}";

// A job's lines split into its steps, each starting at a `- ` six spaces in,
// and whatever sits outside them (runs-on, env, permissions).
function jobSegments(jobBody: string) {
  const outside: string[] = [];
  const steps: string[][] = [];
  let step: string[] | null = null;
  for (const line of jobBody.split("\n")) {
    if (/^ {6}- /.test(line)) {
      step = [line];
      steps.push(step);
    } else if (step && (line.trim() === "" || line.trim().startsWith("#") || /^ {7,}/.test(line))) {
      step.push(line);
    } else {
      step = null;
      outside.push(line);
    }
  }
  return { outside, steps };
}

// A step's lines with its leading `- ` turned into indent, so the first key
// reads like every other key in the step.
const stepLines = (lines: string[]) => lines.map((line) => line.replace(/^( *)- /, "$1  "));
const carriesGuard = (lines: string[], indent: number) => stepLines(lines).includes(`${" ".repeat(indent)}${PRERELEASE_GUARD}`);
const namesLatest = (lines: string[]) => lines.some((line) => !/^\s*#/.test(line) && line.includes(":latest"));
const NPM_DIST_TAG = "          DIST_TAG: ${{ github.event.release.prerelease && 'next' || 'latest' }}";
const NPM_PUBLISH = '        run: npm stage publish --tag "$DIST_TAG"';

function prereleaseViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const source = readFileSync(join(dir, RELEASE), "utf8");
  const violations: string[] = [];
  const jobs = jobBlocks(source);
  let appliesLatest = false;
  const beforeJobs = source.slice(0, source.indexOf("\njobs:"));
  if (namesLatest(beforeJobs.split("\n"))) violations.push(`${RELEASE} names :latest outside a job`);

  for (const job of jobs) {
    const { outside, steps } = jobSegments(job.body);
    const jobGuarded = carriesGuard(outside, 4);
    if (job.name === "registry" && !jobGuarded) violations.push(`${RELEASE} job "registry" is not skipped on a prerelease`);
    const lines = job.body.split("\n");
    if (job.name === "npm" && !(lines.includes(NPM_DIST_TAG) && lines.includes(NPM_PUBLISH))) {
      violations.push(`${RELEASE} job "npm" does not publish a prerelease under next`);
    }
    // The guarded path must still do something: a run: line that names it.
    if (steps.some((step) => carriesGuard(step, 8) && step.some((line) => /^ {8}run: .*:latest/.test(line)))) appliesLatest = true;
    if (jobGuarded) continue;
    if (namesLatest(outside) || steps.some((step) => namesLatest(step) && !carriesGuard(step, 8))) {
      violations.push(`${RELEASE} job "${job.name}" can apply :latest on a prerelease`);
    }
  }
  if (!jobs.some((job) => job.name === "registry")) violations.push(`${RELEASE} has no registry job`);
  if (!appliesLatest) violations.push(`${RELEASE} has no guarded step that applies :latest`);
  return violations;
}

// Each platform image carries metadata-action's OCI labels, so `docker inspect`
// on a running container names the commit and version it was built from. The
// semver rule is the only source of org.opencontainers.image.version: with no
// tag rule matching, metadata-action leaves the version label empty.
const META_ID = "        id: meta";
const META_VERSION = "          tags: type=semver,pattern={{version}}";
const BUILD_LABELS = "          labels: ${{ steps.meta.outputs.labels }}";
const META_STEP =
  "      - id: meta\n        uses: docker/metadata-action@dc802804100637a589fabce1cb79ff13a1411302 # v6.2.0\n        with:\n          images: ${{ env.IMAGE }}\n          tags: type=semver,pattern={{version}}\n";

function labelViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const job = jobBlocks(readFileSync(join(dir, RELEASE), "utf8")).find(({ name }) => name === "image-build");
  if (!job) return [`${RELEASE} has no image-build job`];
  const { steps } = jobSegments(job.body);
  const usesAction = (step: string[], action: string) => stepLines(step).some((line) => line.startsWith(`        uses: ${action}@`));
  const violations: string[] = [];
  const metaAt = steps.findIndex((step) => usesAction(step, "docker/metadata-action"));
  if (metaAt === -1) {
    violations.push(`${RELEASE} job "image-build" has no docker/metadata-action step`);
  } else {
    const lines = stepLines(steps[metaAt]);
    if (!lines.includes(META_ID)) violations.push(`${RELEASE} job "image-build"'s metadata-action step is not id: meta`);
    if (!lines.includes(META_VERSION)) violations.push(`${RELEASE} job "image-build" gives the image no version label`);
  }
  const builds = steps.flatMap((step, at) => (usesAction(step, "docker/build-push-action") ? [{ step, at }] : []));
  if (builds.length === 0) violations.push(`${RELEASE} job "image-build" has no docker/build-push-action step`);
  if (builds.some(({ step }) => !step.includes(BUILD_LABELS))) {
    violations.push(`${RELEASE} job "image-build" builds an image without metadata-action's OCI labels`);
  }
  // A step's outputs are empty to the steps before it, so a build above the
  // metadata step would read no labels and still succeed.
  if (metaAt !== -1 && builds.some(({ at }) => at < metaAt)) {
    violations.push(`${RELEASE} job "image-build" builds before metadata-action computes the labels`);
  }
  return violations;
}

// The registry validates server.json against both packages, and mcp-publisher
// never retries a refusal. So the registry job waits for the image job as well
// as npm, and runs its anonymous pull check in a step before the publish: a
// private GHCR package then fails with a step that says how to fix it, rather
// than with the registry's rejection. The check stays anonymous, as the
// registry is, so the job logs in to no container registry. The sweep reads
// text order only; what the pull step does with a refusal is for review.
const PUBLIC_PULL = "docker buildx imagetools inspect";
const PUBLISH = '"$RUNNER_TEMP/mcp-publisher" publish';

function registryViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const job = jobBlocks(readFileSync(join(dir, RELEASE), "utf8")).find(({ name }) => name === "registry");
  if (!job) return [`${RELEASE} has no registry job`];
  const violations: string[] = [];
  const needs = (blockEntries(childBlock(job.body, "needs", 4)) ?? [])
    .flatMap((entry) => withoutComment(entry).replace(/^\[|\]$/g, "").split(","))
    .map((entry) => entry.trim().replace(/^-\s*/, "").replace(/^["']|["']$/g, ""));
  for (const upstream of ["npm", "image"]) {
    if (!needs.includes(upstream)) violations.push(`${RELEASE} job "registry" does not need "${upstream}"`);
  }
  const { steps } = jobSegments(job.body);
  const code = (step: string[]) => step.map(withoutComment).join("\n");
  const pullAt = steps.findIndex((step) => code(step).includes(PUBLIC_PULL));
  const publishAt = steps.findIndex((step) => code(step).includes(PUBLISH));
  if (pullAt === -1) violations.push(`${RELEASE} job "registry" never checks the image is publicly pullable`);
  if (publishAt === -1) violations.push(`${RELEASE} job "registry" never runs mcp-publisher publish`);
  if (pullAt !== -1 && publishAt !== -1 && pullAt > publishAt) {
    violations.push(`${RELEASE} job "registry" publishes before checking the image is publicly pullable`);
  }
  if (steps.some((step) => /docker\/login-action@|docker login/.test(code(step)))) {
    violations.push(`${RELEASE} job "registry" logs in to a container registry, which the anonymous pull check rules out`);
  }
  return violations;
}

// npm takes a version from this workflow only as staged, and it goes live once
// someone with publish rights approves it with 2FA. So the npm job runs npm
// stage publish and no plain npm publish appears anywhere in the file, and the
// registry job runs in the registry environment, whose required reviewer holds
// it until that approval. The sweep reads the literal text: a publish spelled
// some other way is for review to catch.
const STAGE_PUBLISH = "npm stage publish";

function stagingViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const jobs = jobBlocks(readFileSync(join(dir, RELEASE), "utf8"));
  const violations: string[] = [];
  const code = (body: string) => body.split("\n").map(withoutComment).join("\n");
  const npm = jobs.find(({ name }) => name === "npm");
  if (!npm) violations.push(`${RELEASE} has no npm job`);
  else if (!code(npm.body).includes(STAGE_PUBLISH)) violations.push(`${RELEASE} job "npm" never runs ${STAGE_PUBLISH}`);
  for (const job of jobs) {
    if (/\bnpm publish\b/.test(code(job.body))) violations.push(`${RELEASE} job "${job.name}" runs a plain npm publish`);
  }
  const registry = jobs.find(({ name }) => name === "registry");
  if (!registry) violations.push(`${RELEASE} has no registry job`);
  else {
    const environment = childBlock(registry.body, "environment", 4);
    if (environment === null || withoutComment(environment.inline) !== "registry") {
      violations.push(`${RELEASE} job "registry" does not wait on the registry environment`);
    }
  }
  return violations;
}

// The verify job runs mcp-kit's release-tag check, and every later job trusts
// what it passed. The kit is a dev dependency, so the job installs from the
// lockfile before the check, with no install scripts and no dependency cache:
// a package's install script would otherwise run in the job the publishing
// jobs rely on.
// The install step's line as it sits in the file, indent and all, so the
// mutations below can use it as an anchor.
const VERIFY_INSTALL = "      - run: npm ci --ignore-scripts";
const VERIFY_CHECK = 'node scripts/verify-release-tag.ts "$TAG" "$PRERELEASE"';
// A cache key in block or inline form, or a cache action.
const CACHE = /(^|[{,]\s*)["']?cache["']?\s*:|actions\/cache[@/]/;

function verifyViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const verify = jobBlocks(readFileSync(join(dir, RELEASE), "utf8")).find(({ name }) => name === "verify");
  if (!verify) return [`${RELEASE} has no verify job`];
  const steps = jobSegments(verify.body).steps.map((step) => step.map(withoutComment));
  const violations: string[] = [];
  const install = steps.findIndex((step) => step.includes(VERIFY_INSTALL.trim()));
  const check = steps.findIndex((step) => step.some((line) => line.endsWith(VERIFY_CHECK)));
  if (install === -1) violations.push(`${RELEASE} job "verify" does not run npm ci --ignore-scripts`);
  if (check === -1) violations.push(`${RELEASE} job "verify" does not run scripts/verify-release-tag.ts`);
  if (install !== -1 && check !== -1 && install > check) {
    violations.push(`${RELEASE} job "verify" installs its dependencies after the check`);
  }
  if (steps.some((step) => step.some((line) => /\bnpm (ci|install|i)\b/.test(line) && !line.includes("--ignore-scripts")))) {
    violations.push(`${RELEASE} job "verify" runs an install that runs install scripts`);
  }
  if (steps.some((step) => step.some((line) => CACHE.test(line)))) {
    violations.push(`${RELEASE} job "verify" restores a dependency cache`);
  }
  return violations;
}

// setup-node turns on an npm cache by itself when package.json names a
// packageManager (top level or under devEngines), unless the step sets
// package-manager-cache: false. So the release jobs that install from the
// lockfile, verify and npm, set it on every setup-node step, and adding that
// field to package.json cannot bring a cache into either. verifyViolations
// catches an explicit cache: key.
const NO_SETUP_NODE_CACHE = "package-manager-cache: false";
const UNCACHED_JOBS = ["verify", "npm"];

function setupNodeCacheViolations(dir: string) {
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const jobs = jobBlocks(readFileSync(join(dir, RELEASE), "utf8"));
  const violations: string[] = [];
  for (const name of UNCACHED_JOBS) {
    const job = jobs.find((candidate) => candidate.name === name);
    if (!job) {
      violations.push(`${RELEASE} has no ${name} job`);
      continue;
    }
    const steps = jobSegments(job.body).steps.map((step) => stepLines(step).map(withoutComment));
    const setupNode = steps.filter((step) => step.some((line) => /^uses:\s*["']?actions\/setup-node@/.test(line)));
    if (setupNode.some((step) => !step.includes(NO_SETUP_NODE_CACHE))) {
      violations.push(`${RELEASE} job "${name}" runs setup-node without ${NO_SETUP_NODE_CACHE}`);
    }
  }
  return violations;
}

// ci.yml's server-json job asks the registry to validate server.json with the
// same mcp-publisher release.yml publishes with: one version's verdict says
// little about another's. So the job runs validate in a step that can neither
// be skipped nor have its failure ignored, and its download URL and SHA-256
// are release.yml's registry job's, character for character.
const VALIDATE = '"$RUNNER_TEMP/mcp-publisher" validate server.json';

// The mcp-publisher download a job's env names, as its URL and SHA-256 values.
function publisherPin(body: string): Record<"url" | "sha256", string | null> {
  const value = (key: string) => body.match(new RegExp(`^ +${key}: (\\S+)\\s*$`, "m"))?.[1] ?? null;
  const url = value("URL");
  return { url: url?.includes("/mcp-publisher_") ? url : null, sha256: value("SHA256") };
}

function serverJsonViolations(dir: string) {
  const source = ciSource(dir);
  if (source === null) return [`there is no ${CI}`];
  if (!workflowFiles(dir).includes(RELEASE)) return [`there is no ${RELEASE}`];
  const job = jobBlocks(source).find(({ name }) => name === "server-json");
  if (!job) return [`${CI} has no server-json job`];
  const registry = jobBlocks(readFileSync(join(dir, RELEASE), "utf8")).find(({ name }) => name === "registry");
  if (!registry) return [`${RELEASE} has no registry job`];

  const violations: string[] = [];
  const code = (step: string[]) => step.map(withoutComment).join("\n");
  const validate = jobSegments(job.body).steps.find((step) => code(step).includes(VALIDATE));
  if (!validate) violations.push(`${CI} job "server-json" never runs mcp-publisher validate server.json`);
  else if (/^\s*(?:-\s+)?(?:if|continue-on-error)\s*:/m.test(code(validate))) {
    violations.push(`${CI} job "server-json" lets its validate step be skipped or fail without failing the job`);
  }
  const ci = publisherPin(job.body);
  const release = publisherPin(registry.body);
  for (const key of ["url", "sha256"] as const) {
    if (release[key] === null) violations.push(`${RELEASE} job "registry" names no mcp-publisher ${key}`);
    else if (ci[key] === null) violations.push(`${CI} job "server-json" names no mcp-publisher ${key}`);
    else if (ci[key] !== release[key]) {
      violations.push(`${CI} job "server-json" downloads mcp-publisher by ${key} ${ci[key]}, not ${RELEASE}'s ${release[key]}`);
    }
  }
  return violations;
}

test("every workflow keeps mcp-kit's workflow contract with this repo's allowlists", () => {
  assert.deepEqual(
    checkWorkflowContract({
      root: repoRoot,
      writeAllowlist: WRITE_ALLOWLIST,
      secretAllowlist: SECRET_ALLOWLIST,
      mustRead: [`${WORKFLOWS_DIR}/${CI}`, `${WORKFLOWS_DIR}/${RELEASE}`],
    }),
    [],
  );
});

test("ci.yml reports the pinned check names", () => {
  assert.deepEqual(checkNameViolations(workflowsDir), []);
});

test("release.yml applies :latest and lists the registry entry only off a prerelease", () => {
  assert.deepEqual(prereleaseViolations(workflowsDir), []);
});

test("release.yml builds each platform image with metadata-action's OCI labels and a version", () => {
  assert.deepEqual(labelViolations(workflowsDir), []);
});

test("release.yml publishes the registry entry only after an anonymous pull of the image", () => {
  assert.deepEqual(registryViolations(workflowsDir), []);
});

test("release.yml stages the npm version and holds the registry job for approval", () => {
  assert.deepEqual(stagingViolations(workflowsDir), []);
});

test("release.yml's verify job installs with no install scripts or cache before its check", () => {
  assert.deepEqual(verifyViolations(workflowsDir), []);
});

test("release.yml's verify and npm jobs turn off setup-node's automatic cache", () => {
  assert.deepEqual(setupNodeCacheViolations(workflowsDir), []);
});

test("ci.yml validates server.json with the mcp-publisher release.yml publishes with", () => {
  assert.deepEqual(serverJsonViolations(workflowsDir), []);
});

// The anti-vacuity pin: a sweep that has stopped seeing any workflow, job or
// uses: line still reports success over everything it looked at, so what it
// found is pinned as well as what it did not.
test("sweeps the real, non-empty set of workflows, jobs and uses: lines", () => {
  assert.deepEqual(workflowFiles(workflowsDir), [CI, RELEASE]);

  const source = readFileSync(join(workflowsDir, CI), "utf8");
  assert.deepEqual(
    jobBlocks(source).map((job) => job.name),
    ["build", "artifact-smoke", "container-smoke", "server-json"],
  );
  assert.deepEqual(
    usesLines(source).map(({ value }) => value.split("@")[0]),
    [
      "actions/checkout",
      "actions/setup-node",
      "actions/checkout",
      "actions/setup-node",
      "actions/checkout",
      "actions/setup-node",
      "actions/checkout",
    ],
  );

  const release = readFileSync(join(workflowsDir, RELEASE), "utf8");
  assert.deepEqual(
    jobBlocks(release).map((job) => job.name),
    ["ci", "verify", "npm", "image-build", "image", "registry"],
  );
  assert.deepEqual(
    usesLines(release).map(({ value }) => value.split("@")[0]),
    [
      "./.github/workflows/ci.yml",
      "actions/checkout",
      "actions/setup-node",
      "actions/checkout",
      "actions/setup-node",
      "actions/checkout",
      "docker/setup-buildx-action",
      "docker/login-action",
      "docker/metadata-action",
      "docker/build-push-action",
      "actions/upload-artifact",
      "actions/download-artifact",
      "docker/setup-buildx-action",
      "docker/login-action",
      "actions/attest-build-provenance",
      "actions/checkout",
    ],
  );
});

// A throwaway directory of the given files, handed to a sweep and cleaned up
// after, so a mutation never writes over a tracked file.
function fixtureViolations(files: Record<string, string>, sweep: Sweep) {
  const dir = mkdtempSync(join(tmpdir(), "plex-mcp-workflow-contract-"));
  try {
    for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source);
    return sweep(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Every real workflow, with the first `from` in `file` (ci.yml unless named)
// replaced, swept from a fixture directory. The other workflows are copied
// unchanged so the allowlist's rows for them still find their grants. The
// anchor must exist and the edit must change the file, so a stale case cannot
// pass by mutating nothing.
function mutatedViolations(from: string, to: string, sweep: Sweep, file = CI) {
  const files = Object.fromEntries([...eachWorkflow(workflowsDir)].map(({ name, source }) => [name, source]));
  const source = files[file];
  assert.ok(source.includes(from), `anchor not found in ${file}: ${from}`);
  const mutated = source.replace(from, () => to);
  assert.notEqual(mutated, source, `mutation left ${file} unchanged: ${from}`);
  return fixtureViolations({ ...files, [file]: mutated }, sweep);
}

// The workflows in `dir` as mcp-kit's checks take them, under the paths they
// have in the repo.
const asWorkflows = (dir: string): Workflow[] =>
  [...eachWorkflow(dir)].map(({ name, source }) => ({ path: `${WORKFLOWS_DIR}/${name}`, source }));

// A kit finding without its line number, so a mutation row names what broke
// rather than the line the mutation happened to land on.
const withoutLine = (violation: string) => violation.replace(/^(\S+):\d+ /, "$1 ");

// The kit's allowlist checks with this repo's allowlists, for the mutations of
// release.yml below.
const allowedWriteScopes: Sweep = (dir) => writeScopeViolations(asWorkflows(dir), WRITE_ALLOWLIST).map(withoutLine);
const allowedSecrets: Sweep = (dir) => secretViolations(asWorkflows(dir), SECRET_ALLOWLIST).map(withoutLine);

const BUILD_HEADER = "  build:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n";
const ARTIFACT_MATRIX = "        node: [22, 24, 26]\n";
const checkNames = (names: string[]) => `${CI}'s checks are [${names.join(", ")}] rather than [${CHECK_NAMES.join(", ")}]`;

// Each row is one weakening of the real ci.yml, the sweep that must catch it,
// and what that sweep must report. Every kept guarantee has at least one.
const MUTATIONS: Mutation[] = [
  // Pinned check names.
  ["the workflow is renamed", "name: ci\n", "name: checks\n", checkNameViolations, `${CI} is no longer named "ci"`],
  [
    "the build job key changes",
    "  build:\n",
    "  test:\n",
    checkNameViolations,
    checkNames(["test", ...CHECK_NAMES.slice(1)]),
  ],
  [
    "the build check is renamed",
    BUILD_HEADER,
    `${BUILD_HEADER}    name: tests\n`,
    checkNameViolations,
    `${CI} job "build" sets name:, which renames or skips its check`,
  ],
  [
    "the build check can be skipped",
    BUILD_HEADER,
    `${BUILD_HEADER}    if: github.event_name == 'push'\n`,
    checkNameViolations,
    `${CI} job "build" sets if:, which renames or skips its check`,
  ],
  [
    "a Node version leaves the artifact-smoke matrix",
    ARTIFACT_MATRIX,
    "        node: [22, 24]\n",
    checkNameViolations,
    checkNames(CHECK_NAMES.filter((name) => name !== "artifact-smoke (26)")),
  ],
  [
    "the arm64 leg leaves the container-smoke matrix",
    "        platform: [linux/amd64, linux/arm64]\n",
    "        platform: [linux/amd64]\n",
    checkNameViolations,
    checkNames(CHECK_NAMES.filter((name) => name !== "container-smoke (linux/arm64)")),
  ],
  [
    "a matrix grows a second axis",
    ARTIFACT_MATRIX,
    `${ARTIFACT_MATRIX}        os: [ubuntu-24.04]\n`,
    checkNameViolations,
    [
      `${CI} job "artifact-smoke" has a matrix that is not one inline list, so its check names are not pinned here`,
      checkNames(CHECK_NAMES.filter((name) => !name.startsWith("artifact-smoke"))),
    ],
  ],

  // server.json validated with release.yml's mcp-publisher.
  [
    "the server-json job pins another mcp-publisher digest",
    "          SHA256: a06c9096",
    "          SHA256: b06c9096",
    serverJsonViolations,
    `${CI} job "server-json" downloads mcp-publisher by sha256 b06c9096dcb9727c13555b6be26c7effa707b01f06a4c561ba7a3635443cf2cc, not ${RELEASE}'s a06c9096dcb9727c13555b6be26c7effa707b01f06a4c561ba7a3635443cf2cc`,
  ],
  [
    "the server-json job downloads another mcp-publisher version",
    "/download/v1.8.1/mcp-publisher_linux_amd64",
    "/download/v1.8.0/mcp-publisher_linux_amd64",
    serverJsonViolations,
    `${CI} job "server-json" downloads mcp-publisher by url https://github.com/modelcontextprotocol/registry/releases/download/v1.8.0/mcp-publisher_linux_amd64.tar.gz, not ${RELEASE}'s https://github.com/modelcontextprotocol/registry/releases/download/v1.8.1/mcp-publisher_linux_amd64.tar.gz`,
  ],
  [
    "the server-json job stops running validate",
    `      - run: '${VALIDATE}'\n`,
    `      # - run: '${VALIDATE}'\n`,
    serverJsonViolations,
    `${CI} job "server-json" never runs mcp-publisher validate server.json`,
  ],
  [
    "the server-json job loses its download URL",
    "          URL: https://github.com/modelcontextprotocol/registry/releases/download/v1.8.1/",
    "          SOURCE: https://github.com/modelcontextprotocol/registry/releases/download/v1.8.1/",
    serverJsonViolations,
    `${CI} job "server-json" names no mcp-publisher url`,
  ],
  [
    "the server-json job's validate step may fail",
    `      - run: '${VALIDATE}'\n`,
    `      - run: '${VALIDATE}'\n        continue-on-error: true\n`,
    serverJsonViolations,
    `${CI} job "server-json" lets its validate step be skipped or fail without failing the job`,
  ],
  [
    "the server-json job's validate step is skipped",
    `      - run: '${VALIDATE}'\n`,
    `      - if: false\n        run: '${VALIDATE}'\n`,
    serverJsonViolations,
    `${CI} job "server-json" lets its validate step be skipped or fail without failing the job`,
  ],
  [
    "the server-json job is removed",
    "  server-json:\n",
    "  validate-later:\n",
    serverJsonViolations,
    `${CI} has no server-json job`,
  ],
];

const LATEST_STEP = "      - name: Move :latest to this release\n        if: ${{ !github.event.release.prerelease }}\n";
const MERGE_TAG = '--tag "$IMAGE:$TAG" "${sources[@]}"';
const REGISTRY_NEEDS = "  registry:\n    needs: [npm, image]\n";
const REGISTRY_GUARD = `${REGISTRY_NEEDS}    if: \${{ !github.event.release.prerelease }}\n`;
const NPM_GRANT = "  npm:\n    needs: verify\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n    permissions:\n      contents: read\n";
// The public-pull step as it stands in the real release.yml, from its name to
// the next step or the end of the file, so a mutation can remove or move it
// whole. Empty when the step is gone, which fails each mutation that uses it.
const PULL_STEP = (() => {
  const source = readFileSync(join(workflowsDir, RELEASE), "utf8");
  const start = source.indexOf("      - name: Check the image is publicly pullable\n");
  if (start === -1) return "";
  const next = source.indexOf("\n      - ", start + 1);
  return source.slice(start, next === -1 ? source.length : next + 1);
})();
const REGISTRY_GRANT = `${REGISTRY_GUARD}    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n    permissions:\n      contents: read\n`;
const REGISTRY_ID_TOKEN = `${REGISTRY_GRANT}      id-token: write\n`;
const VERIFY_HEADER = "  verify:\n    needs: ci\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n";
// The verify job's check step, whole, so a mutation can move the install past it.
const VERIFY_STEP = `      - env:\n          TAG: \${{ github.ref_name }}\n          PRERELEASE: \${{ github.event.release.prerelease }}\n        run: ${VERIFY_CHECK}\n`;
const WORKFLOW_ENV = "env:\n  IMAGE: ghcr.io/dustinhansen/plex-mcp\n";
const CI_CALL = "  ci:\n    uses: ./.github/workflows/ci.yml\n";
// The npm publish step's env line that holds no secret.
const NPM_ENV = `${NPM_DIST_TAG}\n`;
// The first GHCR login in release.yml, which is image-build's.
const GHCR_PASSWORD = "          password: ${{ secrets.GITHUB_TOKEN }}\n";

// The same, for release.yml.
const RELEASE_MUTATIONS: Mutation[] = [
  // The verify job's install, as pinned.
  [
    "the verify job stops installing",
    `${VERIFY_INSTALL}\n`,
    "",
    verifyViolations,
    `${RELEASE} job "verify" does not run npm ci --ignore-scripts`,
  ],
  [
    "the verify job's install runs install scripts",
    VERIFY_INSTALL,
    "      - run: npm ci",
    verifyViolations,
    [
      `${RELEASE} job "verify" does not run npm ci --ignore-scripts`,
      `${RELEASE} job "verify" runs an install that runs install scripts`,
    ],
  ],
  [
    "the verify job adds a scripted install beside the pinned one",
    VERIFY_STEP,
    `      - run: npm install\n${VERIFY_STEP}`,
    verifyViolations,
    `${RELEASE} job "verify" runs an install that runs install scripts`,
  ],
  [
    "the verify job restores a cache with actions/cache",
    VERIFY_STEP,
    `      - uses: actions/cache@v4\n        with:\n          path: ~/.npm\n          key: npm\n${VERIFY_STEP}`,
    verifyViolations,
    `${RELEASE} job "verify" restores a dependency cache`,
  ],
  [
    "the verify job installs after the check",
    `${VERIFY_INSTALL}\n${VERIFY_STEP}`,
    `${VERIFY_STEP}${VERIFY_INSTALL}\n`,
    verifyViolations,
    `${RELEASE} job "verify" installs its dependencies after the check`,
  ],
  [
    "the verify job restores a dependency cache",
    // Only the verify job runs Node 22 in release.yml.
    "          node-version: 22\n",
    "          node-version: 22\n          cache: npm\n",
    verifyViolations,
    `${RELEASE} job "verify" restores a dependency cache`,
  ],
  // setup-node's automatic cache, off in both jobs that install.
  [
    "the verify job's setup-node drops package-manager-cache: false",
    `          node-version: 22\n          ${NO_SETUP_NODE_CACHE}\n`,
    "          node-version: 22\n",
    setupNodeCacheViolations,
    `${RELEASE} job "verify" runs setup-node without ${NO_SETUP_NODE_CACHE}`,
  ],
  [
    "the verify job's setup-node turns its automatic cache on",
    `          node-version: 22\n          ${NO_SETUP_NODE_CACHE}\n`,
    "          node-version: 22\n          package-manager-cache: true\n",
    setupNodeCacheViolations,
    `${RELEASE} job "verify" runs setup-node without ${NO_SETUP_NODE_CACHE}`,
  ],
  [
    "the npm job's setup-node drops package-manager-cache: false",
    `          registry-url: https://registry.npmjs.org\n          ${NO_SETUP_NODE_CACHE}\n`,
    "          registry-url: https://registry.npmjs.org\n",
    setupNodeCacheViolations,
    `${RELEASE} job "npm" runs setup-node without ${NO_SETUP_NODE_CACHE}`,
  ],
  [
    "the npm job's setup-node comments out package-manager-cache: false",
    `          registry-url: https://registry.npmjs.org\n          ${NO_SETUP_NODE_CACHE}\n`,
    `          registry-url: https://registry.npmjs.org\n          # ${NO_SETUP_NODE_CACHE}\n`,
    setupNodeCacheViolations,
    `${RELEASE} job "npm" runs setup-node without ${NO_SETUP_NODE_CACHE}`,
  ],
  // The write-scope allowlist, both ways round.
  [
    "the npm job is granted an extra write scope",
    NPM_GRANT,
    NPM_GRANT.replace("      contents: read\n", "      contents: write\n"),
    allowedWriteScopes,
    `${WORKFLOWS_DIR}/${RELEASE} job "npm" grants contents: write, which is not on the write-scope allowlist`,
  ],
  [
    "the registry job loses the grant its row names",
    `${REGISTRY_GRANT}      id-token: write\n`,
    REGISTRY_GRANT,
    allowedWriteScopes,
    `${WORKFLOWS_DIR}/${RELEASE} job "registry" does not grant id-token: write, so its write-scope allowlist row is stale`,
  ],

  // The secret allowlist, both ways round.
  [
    "the verify job reads a new secret",
    VERIFY_HEADER,
    `${VERIFY_HEADER}    env:\n      EXTRA: \${{ secrets.EXTRA_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "verify" reads the secret EXTRA_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "the npm job reads a new secret",
    NPM_ENV,
    `${NPM_ENV}          EXTRA: \${{ secrets.EXTRA_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "npm" reads the secret EXTRA_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "the npm job reads an npm token",
    NPM_ENV,
    `${NPM_ENV}          NODE_AUTH_TOKEN: \${{ secrets.NODE_AUTH_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "npm" reads the secret NODE_AUTH_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "a secret is read in the workflow-level env",
    WORKFLOW_ENV,
    `${WORKFLOW_ENV}  EXTRA: \${{ secrets.EXTRA_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} reads the secret EXTRA_TOKEN outside a job`,
  ],
  [
    "the image-build job reads the npm token",
    GHCR_PASSWORD,
    `${GHCR_PASSWORD}          extra: \${{ secrets.NODE_AUTH_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "image-build" reads the secret NODE_AUTH_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "the registry job reads the job token as a secret",
    REGISTRY_ID_TOKEN,
    `${REGISTRY_ID_TOKEN}    env:\n      GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "registry" reads the secret GITHUB_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "the registry job reads the job token through the github context",
    REGISTRY_ID_TOKEN,
    `${REGISTRY_ID_TOKEN}    env:\n      GH_TOKEN: \${{ github.token }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "registry" reads the job token, which is not on the secret allowlist`,
  ],
  [
    "a job dumps every secret",
    NPM_ENV,
    `${NPM_ENV}          ALL: \${{ toJSON(secrets) }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "npm" reads the secrets context`,
  ],
  [
    "the called ci workflow is handed every secret",
    CI_CALL,
    `${CI_CALL}    secrets: inherit\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "ci" hands secrets: to a called workflow`,
  ],
  [
    "a job reads a secret in an expression split across lines",
    NPM_ENV,
    `${NPM_ENV}          EXTRA: "\${{\n            secrets.EXTRA_TOKEN }}"\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "npm" reads the secret EXTRA_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "a job reads a secret in a bare if: block scalar",
    VERIFY_HEADER,
    `${VERIFY_HEADER}    if: >-\n      secrets.EXTRA_TOKEN != ''\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "verify" reads the secret EXTRA_TOKEN, which is not on the secret allowlist`,
  ],

  // :latest and the registry entry stay off a prerelease.
  [
    "the :latest step loses its guard",
    LATEST_STEP,
    "      - name: Move :latest to this release\n",
    prereleaseViolations,
    [`${RELEASE} job "image" can apply :latest on a prerelease`, `${RELEASE} has no guarded step that applies :latest`],
  ],
  [
    "the :latest step's guard is loosened",
    LATEST_STEP,
    "      - name: Move :latest to this release\n        if: ${{ always() }}\n",
    prereleaseViolations,
    [`${RELEASE} job "image" can apply :latest on a prerelease`, `${RELEASE} has no guarded step that applies :latest`],
  ],
  [
    "the merge step tags :latest as well",
    MERGE_TAG,
    '--tag "$IMAGE:$TAG" --tag "$IMAGE:latest" "${sources[@]}"',
    prereleaseViolations,
    `${RELEASE} job "image" can apply :latest on a prerelease`,
  ],
  [
    "the :latest step keeps its name but loses its command",
    'run: docker buildx imagetools create --tag "$IMAGE:latest" "$IMAGE:$TAG"',
    "run: echo skipped",
    prereleaseViolations,
    `${RELEASE} has no guarded step that applies :latest`,
  ],
  [
    "npm publishes a prerelease under latest",
    "${{ github.event.release.prerelease && 'next' || 'latest' }}",
    "latest",
    prereleaseViolations,
    `${RELEASE} job "npm" does not publish a prerelease under next`,
  ],
  [
    "npm publishes without the chosen dist-tag",
    'npm stage publish --tag "$DIST_TAG"',
    "npm stage publish",
    prereleaseViolations,
    `${RELEASE} job "npm" does not publish a prerelease under next`,
  ],
  // npm stages the version, and the registry job waits for its approval.
  [
    "npm publishes directly instead of staging",
    'npm stage publish --tag "$DIST_TAG"',
    'npm publish --tag "$DIST_TAG"',
    stagingViolations,
    [`${RELEASE} job "npm" never runs npm stage publish`, `${RELEASE} job "npm" runs a plain npm publish`],
  ],
  [
    "npm publishes directly after staging",
    `${NPM_PUBLISH}\n`,
    `${NPM_PUBLISH}\n      - run: npm publish\n`,
    stagingViolations,
    `${RELEASE} job "npm" runs a plain npm publish`,
  ],
  [
    "the registry job loses its environment",
    "    environment: registry\n",
    "",
    stagingViolations,
    `${RELEASE} job "registry" does not wait on the registry environment`,
  ],
  [
    "the registry job waits on another environment",
    "    environment: registry\n",
    "    environment:\n      name: production\n",
    stagingViolations,
    `${RELEASE} job "registry" does not wait on the registry environment`,
  ],
  // Each platform image keeps its OCI labels.
  [
    "the image build drops the labels input",
    `${BUILD_LABELS}\n`,
    "",
    labelViolations,
    `${RELEASE} job "image-build" builds an image without metadata-action's OCI labels`,
  ],
  [
    "the metadata-action step is removed",
    META_STEP,
    "",
    labelViolations,
    `${RELEASE} job "image-build" has no docker/metadata-action step`,
  ],
  [
    "the image build moves above the metadata-action step",
    META_STEP,
    "",
    (dir) => {
      const path = join(dir, RELEASE);
      const source = readFileSync(path, "utf8");
      const upload = "      - uses: actions/upload-artifact@";
      writeFileSync(path, source.replace(upload, () => `${META_STEP}${upload}`));
      return labelViolations(dir);
    },
    `${RELEASE} job "image-build" builds before metadata-action computes the labels`,
  ],
  [
    "the metadata-action step loses the id the build reads",
    `      - id: meta\n        uses: docker/metadata-action@`,
    `      - id: metadata\n        uses: docker/metadata-action@`,
    labelViolations,
    `${RELEASE} job "image-build"'s metadata-action step is not id: meta`,
  ],
  [
    "the version label loses its semver rule",
    META_VERSION,
    "          tags: type=sha",
    labelViolations,
    `${RELEASE} job "image-build" gives the image no version label`,
  ],
  [
    "the registry job loses its guard",
    REGISTRY_GUARD,
    REGISTRY_NEEDS,
    prereleaseViolations,
    `${RELEASE} job "registry" is not skipped on a prerelease`,
  ],

  // The registry entry waits for an anonymously pullable image.
  [
    "the registry job stops waiting for the image",
    REGISTRY_NEEDS,
    "  registry:\n    needs: npm\n",
    registryViolations,
    `${RELEASE} job "registry" does not need "image"`,
  ],
  [
    "the registry job's needs drop image from a block list",
    REGISTRY_NEEDS,
    "  registry:\n    needs:\n      - npm\n      - verify # image is slow\n",
    registryViolations,
    `${RELEASE} job "registry" does not need "image"`,
  ],
  [
    "the public-pull step moves after the publish step",
    PULL_STEP,
    "",
    (dir) => {
      // Appending puts the step after every other step of the last job, which
      // must be the registry job for this to move the step past the publish.
      const path = join(dir, RELEASE);
      assert.equal(jobBlocks(readFileSync(path, "utf8")).at(-1)!.name, "registry");
      writeFileSync(path, `${readFileSync(path, "utf8")}${PULL_STEP}`);
      return registryViolations(dir);
    },
    `${RELEASE} job "registry" publishes before checking the image is publicly pullable`,
  ],
  [
    "the public-pull step is removed",
    PULL_STEP,
    "",
    registryViolations,
    `${RELEASE} job "registry" never checks the image is publicly pullable`,
  ],
  [
    "the registry job stops naming the mcp-publisher digest",
    "          SHA256: a06c9096",
    "          DIGEST: a06c9096",
    serverJsonViolations,
    `${RELEASE} job "registry" names no mcp-publisher sha256`,
  ],
  [
    "the registry job logs in before its pull check",
    PULL_STEP,
    `      - uses: docker/login-action@dbcb813823bdd20940b903addbd779551569679f # v4.6.0\n        with:\n          registry: ghcr.io\n${PULL_STEP}`,
    registryViolations,
    `${RELEASE} job "registry" logs in to a container registry, which the anonymous pull check rules out`,
  ],
];

for (const [name, from, to, sweep, expected] of MUTATIONS) {
  test(`fails when ${name}`, () => {
    assert.deepEqual(mutatedViolations(from, to, sweep), [expected].flat());
  });
}

for (const [name, from, to, sweep, expected] of RELEASE_MUTATIONS) {
  test(`fails when ${name}`, () => {
    assert.deepEqual(mutatedViolations(from, to, sweep, RELEASE), [expected].flat());
  });
}

// The benign cases on release.yml, so its secret allowlist is known to be
// strict rather than merely brittle: comments that name what they forbid.
test("comments that name a secret or the job token pass", () => {
  for (const [from, to] of [
    [NPM_ENV, `${NPM_ENV}          # no secrets.EXTRA_TOKEN here\n`],
    [GHCR_PASSWORD, `${GHCR_PASSWORD}      # github.token stays unread\n`],
  ]) {
    assert.deepEqual(mutatedViolations(from, to, allowedSecrets, RELEASE), [], to);
  }
});
