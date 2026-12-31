import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { claimGate } from "../src/claim.ts";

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
