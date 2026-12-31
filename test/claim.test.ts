// Claim against the fake gh alone: no clone, docker or sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Claim, claimGate } from "../src/claim.ts";
import { eventsTo } from "../src/events.ts";
import type { RunFailure } from "../src/run-failure.ts";
import { CLAIM_EDIT, CLEAR, DROP, FAKE_GH, HAND_BACK } from "./fake-gh.ts";

function gate(issueJson: object): string {
  return execFileSync("jq", ["-r", claimGate("7")], {
    input: JSON.stringify(issueJson),
    stdio: "pipe",
  })
    .toString()
    .trim();
}

test("claim gate passes a ready-for-agent issue nobody is assigned to", () => {
  assert.equal(
    gate({
      labels: [{ name: "bug" }, { name: "ready-for-agent" }],
      assignees: [],
    }),
    "claiming #7",
  );
});

test("claim gate fails an issue without ready-for-agent", () => {
  assert.throws(
    () => gate({ labels: [{ name: "bug" }], assignees: [] }),
    /#7 is not labeled ready-for-agent/,
  );
});

test("claim gate fails an issue labeled ready-for-human, even with ready-for-agent", () => {
  assert.throws(
    () =>
      gate({
        labels: [{ name: "ready-for-agent" }, { name: "ready-for-human" }],
        assignees: [],
      }),
    /is labeled ready-for-human/,
  );
});

test("claim gate fails an issue that is already assigned", () => {
  assert.throws(
    () =>
      gate({
        labels: [{ name: "ready-for-agent" }],
        assignees: [{ login: "someone" }],
      }),
    /already assigned/,
  );
});

const SIGNATURE = "> 🤖 the factory";

/** The default branch's head the Claim's ref points at. */
const HEAD = "0123456789abcdef0123456789abcdef01234567";

/** The ref create for #7 at HEAD. */
const TAKE = `api -X POST repos/acme/widget-api/git/refs -f ref=refs/claims/issue-7 -f sha=${HEAD}`;

/** The usage limit's reason, as a run's RunFailure carries it. */
const LIMIT =
  "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)";

const usageLimit: RunFailure = {
  kind: "usage-limit",
  resets: "7am (UTC)",
  agent: true,
  reason: LIMIT,
  dirty: false,
};

/** What a failed run with no commits kept. */
const nothingKept = { count: 0, kept: "no unpushed commits on agent/issue-7" };

/** acme/widget-api#7 on the fake gh, with no Claim yet. */
function github() {
  const dir = mkdtempSync(join(tmpdir(), "claim-"));
  const bin = join(dir, "bin");
  const fake = join(dir, "fake");
  mkdirSync(bin);
  mkdirSync(fake);
  writeFileSync(join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DIR: fake,
  };
  const calls = () =>
    existsSync(join(fake, "gh-calls"))
      ? readFileSync(join(fake, "gh-calls"), "utf8").trim().split("\n")
      : [];
  return {
    /** Sets a fake gh file: the issue, a gate read, a PR list, or a call that fails. */
    set: (file: string, value: string | object) => {
      mkdirSync(dirname(join(fake, file)), { recursive: true });
      writeFileSync(
        join(fake, file),
        typeof value === "string" ? value : JSON.stringify(value),
      );
    },
    take: () =>
      Claim.take(
        {
          repo: "acme/widget-api",
          issue: "7",
          signature: SIGNATURE,
          head: HEAD,
        },
        env,
      ),
    calls,
    /** The gh calls `go` made. */
    callsOf: (go: () => void) => {
      const before = calls().length;
      go();
      return calls().slice(before);
    },
    comment: () =>
      existsSync(join(fake, "comment"))
        ? readFileSync(join(fake, "comment"), "utf8")
        : undefined,
    held: () => existsSync(join(fake, "refs/claims/issue-7")),
  };
}

/** The Claim `g.take()` took; fails the test if it was refused. */
function claimed(g: ReturnType<typeof github>): Claim {
  const claim = g.take();
  assert.ok(claim instanceof Claim, JSON.stringify(claim));
  return claim;
}

/** The refusal `g.take()` returned; fails the test if it took the Claim. */
function refusal(g: ReturnType<typeof github>): string {
  const claim = g.take();
  assert.ok(!(claim instanceof Claim), "took the Claim");
  return claim.refused;
}

/** The events `go` emitted but leases and the version line, as the Frontend sees them. */
function emitted(go: () => void) {
  const events: { type: string }[] = [];
  eventsTo((line) => events.push(JSON.parse(line)));
  try {
    go();
  } finally {
    eventsTo();
  }
  return events
    .filter((e) => e.type !== "lease" && e.type !== "version")
    .map(({ ts: _ts, ...e }: { type: string; ts?: string }) => e);
}

test("take passes the gate, creates the Claim's ref at the head, reads the gate again, then makes the claim edit", () => {
  const g = github();
  let claim: Claim | undefined;
  assert.deepEqual(
    emitted(() => (claim = claimed(g))),
    [{ type: "held", issue: "7" }],
  );
  const gate = g.calls()[0]!;
  assert.match(
    gate,
    /^issue view 7 --repo acme\/widget-api --json labels,assignees --jq /,
  );
  assert.deepEqual(g.calls(), [
    gate,
    "label create agent:working --repo acme/widget-api --color FBCA04 --description An agent is working on this issue --force",
    TAKE,
    gate,
    CLAIM_EDIT,
  ]);
  assert.equal(claim!.partial, undefined);
  assert.equal(g.held(), true);
});

test("held comes once the ref is created, before a refusal of the second gate read, and never for a take that got a 422", () => {
  const took = github();
  took.set("gate.2", { labels: [], assignees: [] });
  assert.deepEqual(
    emitted(() => refusal(took)),
    [{ type: "held", issue: "7" }],
  );
  const lost = github();
  lost.set("refs/claims/issue-7/.keep", "");
  assert.deepEqual(
    emitted(() => refusal(lost)),
    [],
  );
});

test("an issue labeled ready-for-agent and ready-for-human is refused at the Claim Gate", () => {
  const g = github();
  g.set("gate", {
    labels: [{ name: "ready-for-agent" }, { name: "ready-for-human" }],
    assignees: [],
  });
  assert.match(refusal(g), /is labeled ready-for-human/);
  assert.ok(
    !g.calls().some((c) => c.startsWith("issue edit") || c.startsWith("api")),
    g.calls().join("\n"),
  );
});

test("a gh failure in the Claim Gate is a refusal with gh's error, before the Claim is taken", () => {
  for (const cmd of ["issue view", "label create"]) {
    const g = github();
    g.set("fail-cmd", cmd);
    assert.equal(refusal(g), "fake gh failed", cmd);
    assert.ok(!g.calls().some((c) => c.startsWith("api")), cmd);
  }
});

test("a Claim create that fails with something other than a 422 refuses the run with GitHub's reason and deletes nothing", () => {
  const g = github();
  g.set("fail-cmd", "api -X POST");
  assert.equal(
    refusal(g),
    `can't take the Claim on #7: fake gh failed. If GitHub made it anyway and no run is working #7, clear it: ${CLEAR}`,
  );
  assert.ok(
    !g
      .calls()
      .some((c) => c.startsWith("api -X DELETE") || c.startsWith("issue edit")),
    g.calls().join("\n"),
  );
});

test("a second Claim Gate read that refuses drops the Claim and makes no edit", () => {
  const g = github();
  // A run that ended between this run's two reads left the issue claimed.
  g.set("gate.2", {
    labels: [{ name: "agent:working" }],
    assignees: [{ login: "me" }],
  });
  assert.match(refusal(g), /already assigned/);
  assert.deepEqual(
    g.calls().filter((c) => c.startsWith("api") || c.startsWith("issue edit")),
    [TAKE, DROP],
  );
  assert.equal(g.calls().at(-1), DROP);
  assert.equal(g.held(), false);
});

test("a take while another run holds the Claim gets a 422, never edits, comments or deletes, and names --clear-claim", () => {
  const g = github();
  // The other run's Claim: its Claim Gate still lets this run through.
  g.set("refs/claims/issue-7/.keep", "");
  assert.equal(
    refusal(g),
    `another run holds the Claim on #7. If that run is dead, clear it: ${CLEAR}`,
  );
  assert.deepEqual(
    g.calls().filter((c) => /^(issue (edit|comment)|api -X DELETE)/.test(c)),
    [],
  );
  assert.equal(g.held(), true);
});

test("a claim edit that fails is still a Claim, with gh's reason as partial, and keeps the ref", () => {
  const g = github();
  g.set("fail-cmd", "issue edit");
  assert.equal(claimed(g).partial, "fake gh failed");
  assert.equal(g.held(), true);
});

test("any other agent failure hands back with its reason, and no commits says so", () => {
  const g = github();
  const claim = claimed(g);
  const line = claim.handBack(
    {
      kind: "other",
      agent: true,
      reason: "claude-code exited with code 1:\nAPI Error: 500",
      dirty: false,
    },
    nothingKept,
  );
  assert.equal(
    line,
    "agent run failed. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  );
  assert.ok(g.comment()!.startsWith(`${SIGNATURE}\n\n## Agent run failed\n`));
  assert.match(g.comment()!, /API Error: 500/);
  assert.match(
    g.comment()!,
    /^#7 handed back; no unpushed commits on agent\/issue-7\.$/m,
  );
  assert.doesNotMatch(g.comment()!, /Usage limit/);
});

test("a usage limit hands back, and the comment says when it resets and that the next run continues from the kept commits", () => {
  const g = github();
  const claim = claimed(g);
  let line = "";
  const calls = g.callsOf(
    () =>
      (line = claim.handBack(usageLimit, {
        count: 1,
        kept: "1 unpushed commit on agent/issue-7",
      })),
  );
  assert.equal(
    line,
    "usage limit hit, resets 7am (UTC). #7 handed back; 1 unpushed commit on agent/issue-7. Rerun after reset: npm run work -- acme/widget-api 7",
  );
  // Unassigned and ready-for-agent without agent:working is exactly what the Claim Gate lets through.
  assert.deepEqual(
    calls.filter((c) => c.startsWith("issue edit")),
    [HAND_BACK],
  );
  assert.match(g.comment()!, /You've hit your 5-hour limit/);
  assert.match(g.comment()!, /^Usage limit resets 7am \(UTC\)\.$/m);
  assert.match(
    g.comment()!,
    /^#7 handed back; 1 unpushed commit on agent\/issue-7\. The next run continues from them\.$/m,
  );
  assert.match(g.comment()!, /npm run work -- acme\/widget-api 7/);
});

test("a failure that wasn't the agent's hands back without calling it an agent failure", () => {
  const g = github();
  const line = claimed(g).handBack(
    {
      kind: "other",
      agent: false,
      reason: "Hook timed out after 600000ms",
      dirty: false,
    },
    nothingKept,
  );
  assert.equal(
    line,
    "run failed after claiming. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  );
  assert.match(g.comment()!, /^## Run failed after claiming$/m);
  assert.match(g.comment()!, /Hook timed out after 600000ms/);
  assert.doesNotMatch(line + g.comment()!, /[Aa]gent run failed/);
});

test("an issue that lost agent:working is still handed back", () => {
  const g = github();
  const claim = claimed(g);
  g.set("issue", { labels: [] });
  let line = "";
  const calls = g.callsOf(
    () => (line = claim.handBack(usageLimit, nothingKept)),
  );
  assert.deepEqual(
    calls.filter((c) => c.startsWith("issue edit")),
    [HAND_BACK],
  );
  assert.match(line, /#7 handed back/);
});

test("a Hand-back on an issue labeled ready-for-human keeps its labels and assignee, still comments, and the Claim drops after it", () => {
  const g = github();
  const claim = claimed(g);
  g.set("issue", {
    labels: [{ name: "ready-for-agent" }, { name: "ready-for-human" }],
  });
  let line = "";
  const calls = g.callsOf(() => {
    line = claim.handBack(
      { kind: "other", agent: true, reason: "idle", dirty: false },
      nothingKept,
    );
    claim.drop();
  });
  assert.deepEqual(
    calls.filter((c) => c.startsWith("issue edit")),
    [],
  );
  assert.equal(calls.at(-1), DROP);
  assert.equal(g.held(), false);
  assert.match(line, /#7 left as is \(labeled ready-for-human\)/);
  assert.match(g.comment()!, /^## Agent run failed$/m);
  // The Claim Gate refuses it, so no rerun advice.
  assert.doesNotMatch(line + g.comment()!, /Rerun/);
});

test("a failed Hand-back still shows the agent's failure and says to reset the issue by hand", () => {
  const g = github();
  const claim = claimed(g);
  g.set("fail-cmd", "issue edit");
  const line = claim.handBack(usageLimit, nothingKept);
  assert.match(
    line,
    /^usage limit hit, resets 7am \(UTC\)\. Handing #7 back failed: .*fake gh failed/s,
  );
  assert.match(
    line,
    /Reset it by hand: unassign it, remove agent:working, add ready-for-agent\. Rerun after reset: npm run work -- acme\/widget-api 7$/,
  );
});

test("a failed comment after a Hand-back says the Hand-back worked", () => {
  const g = github();
  const claim = claimed(g);
  g.set("fail-cmd", "issue comment");
  const line = claim.handBack(usageLimit, nothingKept);
  assert.match(
    line,
    /^usage limit hit, resets 7am \(UTC\)\. #7 handed back, but commenting on it failed: .*fake gh failed/s,
  );
  assert.doesNotMatch(line, /Reset it by hand/);
  assert.match(line, /You've hit your 5-hour limit/);
});

test("a failed comment on an issue that wasn't handed back doesn't claim it was", () => {
  const g = github();
  const claim = claimed(g);
  g.set("issue", { labels: [{ name: "ready-for-human" }] });
  g.set("fail-cmd", "issue comment");
  assert.match(
    claim.handBack(usageLimit, nothingKept),
    /#7 left as is \(labeled ready-for-human\), but commenting on it failed/,
  );
});

/** A Claim on #7 whose branch's newest PR is #12, in `state`, and the Hand-back's line and edits for `failure`. */
function handBackWithPr(state: string, failure: RunFailure = usageLimit) {
  const g = github();
  const claim = claimed(g);
  g.set("prs/agent/issue-7", [
    { number: 12, state, headRepositoryOwner: { login: "acme" } },
  ]);
  let line = "";
  const edits = g
    .callsOf(() => (line = claim.handBack(failure, nothingKept)))
    .filter((c) => c.startsWith("issue edit"));
  return { line, edits, comment: g.comment() };
}

test("an issue whose PR is open stays claimed, and the comment names the PR", () => {
  // The agent pushed and opened the PR, then exited non-zero.
  const r = handBackWithPr("OPEN");
  assert.deepEqual(r.edits, []);
  assert.match(r.line, /#7 left claimed \(PR #12 is open\).* Review PR #12\.$/);
  assert.match(r.comment!, /^Review PR #12\.$/m);
});

test("a closed PR from an earlier run doesn't stop the Hand-back", () => {
  const r = handBackWithPr("CLOSED");
  assert.deepEqual(r.edits, [HAND_BACK]);
  assert.match(r.line, /#7 handed back/);
});

test("a non-agent failure after the agent opened its PR leaves the issue claimed and names the PR", () => {
  // A teardown sync error, say, after the PR went up.
  const r = handBackWithPr("OPEN", {
    kind: "other",
    agent: false,
    reason: "sync failed",
    dirty: false,
  });
  assert.deepEqual(r.edits, []);
  assert.match(
    r.line,
    /^run failed after claiming\. #7 left claimed \(PR #12 is open\).* Review PR #12\.$/,
  );
  assert.match(r.comment!, /^Review PR #12\.$/m);
});
