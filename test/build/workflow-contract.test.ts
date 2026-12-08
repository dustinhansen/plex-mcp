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
// contract, with this repo's lists. The kit's own tests show each of those
// fails when broken. The release's own shape lives in the kit's release
// workflow, which release.yml calls, and mcp-kit.test.ts holds that call to
// the installed kit version. The rest of this file is ci.yml's own shape: the
// check names a ruleset waits on, and the registry validation every pull
// request runs.
//
// Each of this file's own checks, and each allowlist, is asserted to hold over
// the real tree and shown to fail on a mutation of the real files, so a sweep
// that has quietly stopped matching anything cannot pass for one that holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkWorkflowContract,
  secretViolations,
  SERVER_RELEASE,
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

// A job's lines split into its steps, each starting at a `- ` six spaces in.
function jobSteps(jobBody: string) {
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
    }
  }
  return steps;
}

// Every job-level write grant in the repository, as (workflow file, job,
// scope). Adding a row is the review: it is the diff that shows a job gaining
// a write token. Only release.yml writes, and only through its release job,
// which grants the kit's release workflow what its jobs ask for: OIDC for
// npm, the registry and the image attestation, packages for the image, and
// attestations for the attestation itself.
const WRITE_ALLOWLIST: WriteGrant[] = [
  ["release.yml", "release", "id-token"],
  ["release.yml", "release", "packages"],
  ["release.yml", "release", "attestations"],
];

// The checks a pull request reports, by the names GitHub gives them: the job
// key, plus the value in parentheses for a one-axis matrix. A required-check
// ruleset matches these names, so a renamed job, a dropped matrix leg or a
// name: override leaves the ruleset waiting on a check that never reports.
// A job-level if: can skip a check, which a ruleset reads as passed.
const CI = "ci.yml";
const RELEASE = "release.yml";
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
// no row fails, and so does a row its job no longer reads. None: the kit's
// image jobs log in to GHCR with their own job token, npm and the registry log
// in through OIDC, and release.yml hands the called workflow no secret. ci.yml
// reads no secret at all, which is the kit's default.
const SECRET_ALLOWLIST: SecretGrant[] = [];

// ci.yml's server-json job asks the registry to validate server.json on every
// pull request, so a file the registry would refuse is caught before a release
// tags it. The job runs validate in a step that can neither be skipped nor
// have its failure ignored.
const VALIDATE = '"$RUNNER_TEMP/mcp-publisher" validate server.json';

function serverJsonViolations(dir: string) {
  const source = ciSource(dir);
  if (source === null) return [`there is no ${CI}`];
  const job = jobBlocks(source).find(({ name }) => name === "server-json");
  if (!job) return [`${CI} has no server-json job`];

  const code = (step: string[]) => step.map(withoutComment).join("\n");
  const validate = jobSteps(job.body).find((step) => code(step).includes(VALIDATE));
  if (!validate) return [`${CI} job "server-json" never runs mcp-publisher validate server.json`];
  if (/^\s*(?:-\s+)?(?:if|continue-on-error)\s*:/m.test(code(validate))) {
    return [`${CI} job "server-json" lets its validate step be skipped or fail without failing the job`];
  }
  return [];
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

test("ci.yml validates server.json in a step that cannot be skipped", () => {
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
    ["ci", "release"],
  );
  assert.deepEqual(
    usesLines(release).map(({ value }) => value.split("@")[0]),
    ["./.github/workflows/ci.yml", SERVER_RELEASE],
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

  // server.json validated on every pull request.
  [
    "the server-json job stops running validate",
    `      - run: '${VALIDATE}'\n`,
    `      # - run: '${VALIDATE}'\n`,
    serverJsonViolations,
    `${CI} job "server-json" never runs mcp-publisher validate server.json`,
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

// The release job's grant, from its first scope to its last.
const RELEASE_GRANT = "      contents: read\n      id-token: write\n      packages: write\n      attestations: write\n";
const RELEASE_WITH = "    with:\n      image: ghcr.io/dustinhansen/plex-mcp\n";
const CI_CALL = "  ci:\n    uses: ./.github/workflows/ci.yml\n";

// The same, for release.yml's allowlists.
const RELEASE_MUTATIONS: Mutation[] = [
  // The write-scope allowlist, both ways round.
  [
    "the release job is granted an extra write scope",
    RELEASE_GRANT,
    RELEASE_GRANT.replace("contents: read", "contents: write"),
    allowedWriteScopes,
    `${WORKFLOWS_DIR}/${RELEASE} job "release" grants contents: write, which is not on the write-scope allowlist`,
  ],
  [
    "the release job loses the grant its row names",
    RELEASE_GRANT,
    RELEASE_GRANT.replace("      attestations: write\n", ""),
    allowedWriteScopes,
    `${WORKFLOWS_DIR}/${RELEASE} job "release" does not grant attestations: write, so its write-scope allowlist row is stale`,
  ],

  // The secret allowlist, which is empty.
  [
    "the release call is handed every secret",
    RELEASE_WITH,
    `    secrets: inherit\n${RELEASE_WITH}`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "release" hands secrets: to a called workflow`,
  ],
  [
    "the called ci workflow is handed every secret",
    CI_CALL,
    `${CI_CALL}    secrets: inherit\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "ci" hands secrets: to a called workflow`,
  ],
  [
    "the release call passes a secret as an input",
    RELEASE_WITH,
    `${RELEASE_WITH}      token: \${{ secrets.NPM_TOKEN }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "release" reads the secret NPM_TOKEN, which is not on the secret allowlist`,
  ],
  [
    "the release call passes the job token as an input",
    RELEASE_WITH,
    `${RELEASE_WITH}      token: \${{ github.token }}\n`,
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} job "release" reads the job token, which is not on the secret allowlist`,
  ],
  [
    "a secret is read in the workflow-level env",
    "\njobs:\n",
    "\nenv:\n  EXTRA: ${{ secrets.EXTRA_TOKEN }}\n\njobs:\n",
    allowedSecrets,
    `${WORKFLOWS_DIR}/${RELEASE} reads the secret EXTRA_TOKEN outside a job`,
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
  for (const to of [
    `${RELEASE_WITH}      # no secrets.EXTRA_TOKEN here\n`,
    `${RELEASE_WITH}      # github.token stays unread\n`,
  ]) {
    assert.deepEqual(mutatedViolations(RELEASE_WITH, to, allowedSecrets, RELEASE), [], to);
  }
});
