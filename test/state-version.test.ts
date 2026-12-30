import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DRAIN_LOCK, stateLock } from "../src/drain.ts";
import { agentLog, buildLog, factoryLog } from "../src/logs.ts";
import { parsePackageList } from "../src/package-list.ts";
import { planRun } from "../src/run-plan.ts";
import { branchName, LABELS, lockPath, STATE_VERSION } from "../src/state.ts";
import { parseTarget } from "../src/target.ts";
import { CLAIM_MARKER, CLAIMS } from "../src/work.ts";

// Every shape two Factory Versions share (ADR 0002), built from the code itself.
const SNAPSHOT = "test/state-version.snapshot.json";
const SANDCASTLE = "test/state-version.sandcastle.json";
const stored = (path: string) =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

const args = ["Acme/Widget-API", "7"];
const env = { GH_TOKEN: "gh", CLAUDE_CODE_OAUTH_TOKEN: "claude" };
const now = new Date("2026-12-20T14:30:05.123Z");
const logs = "<logs>";

function shapes() {
  const target = parseTarget(args, env);
  assert.ok(!("stop" in target), JSON.stringify(target));
  const plan = planRun(
    args,
    env,
    {
      read: (path) =>
        path.endsWith("Dockerfile") ? "FROM scratch\n" : undefined,
      exists: () => false,
    },
    { read: () => undefined, exists: () => false },
  );
  assert.ok(!("stop" in plan), JSON.stringify(plan));
  const { repo, issue, tag } = target;
  return {
    target: { tag, clonePath: target.clonePath },
    lockPath: lockPath(tag),
    claim: { marker: CLAIM_MARKER, timeline: CLAIMS },
    labels: LABELS,
    branch: branchName(issue),
    run: {
      dirs: plan.run.dirs,
      record: plan.run.record,
      installFailed: plan.run.installFailed,
      claimGate: plan.run.claimGate,
    },
    packageList: {
      path: plan.image.packageList,
      parsed: parsePackageList(
        "# a comment\n\n  git  \ncurl\n\tjq\n",
        plan.image.packageList,
      ),
    },
    logs: {
      factory: factoryLog(logs, now),
      agent: agentLog(
        logs,
        { repo, issue, agent: "claude-code", model: "claude-opus-5-5" },
        now,
      ),
      build: buildLog(
        logs,
        { repo, issue, action: "build", image: plan.image.name },
        now,
      ),
    },
  };
}

test("the shared-state shapes match the snapshot", () => {
  const actual = shapes();
  assert.deepStrictEqual(
    actual,
    stored(SNAPSHOT),
    [
      "A shape two Factory Versions share changed.",
      `Decide whether a run on the previous State Version (${STATE_VERSION}) would still work beside this change; if not, bump STATE_VERSION in src/state.ts (ADR 0002).`,
      `Then replace ${SNAPSHOT} with this, and run npm run format:`,
      JSON.stringify(actual, null, 2),
    ].join("\n"),
  );
});

test("the pinned Sandcastle version belongs to the current State Version", () => {
  const pinned = stored("package.json").devDependencies["@ai-hero/sandcastle"];
  assert.equal(
    pinned,
    stored(SANDCASTLE)[STATE_VERSION],
    `@ai-hero/sandcastle is ${pinned}, but ${SANDCASTLE} pins State Version ${STATE_VERSION} to another version. A Sandcastle change always bumps: bump STATE_VERSION in src/state.ts and add its entry to ${SANDCASTLE}. Never edit an existing entry.`,
  );
});

// Not in the snapshot: these can never change, not even with a State Version bump, because every
// State Version has to agree on them to see a Drain and the runs it waits for.
test("the Drain's lock and the State Version locks keep their paths", () => {
  assert.equal(DRAIN_LOCK, ".drain/drain.lock");
  assert.equal(stateLock(1), ".drain/state-1.lock");
  assert.equal(stateLock(12), ".drain/state-12.lock");
});
