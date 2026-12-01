import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { planRun } from "./run-plan.ts";

const env = { CLAUDE_CODE_OAUTH_TOKEN: "claude", GH_TOKEN_VEEQO_PHP_SDK: "gh" };
const usage = "usage: npm run work -- <repo> <issue-number>";

test("rejects a repo or issue with unsafe or missing characters", () => {
  for (const args of [[], ["veeqo-php-sdk"], ["../etc", "1"], ["a b", "1"], ["repo;rm", "1"], ["repo", "1a"], ["repo", "-1"], ["repo", ""]]) {
    assert.deepEqual(planRun(args, env), { stop: usage }, JSON.stringify(args));
  }
});

test("plans a run with the per-repo token named from the repo", () => {
  const plan = planRun(["veeqo-php-sdk", "42"], env);
  assert.ok(!("stop" in plan));
  assert.equal(plan.repo, "veeqo-php-sdk");
  assert.equal(plan.issue, "42");
  assert.equal(plan.imageName, "sandcastle:veeqo-php-sdk");
  assert.equal(plan.ghToken, "gh");
  assert.equal(plan.claudeToken, "claude");
});

test("names the expected token variable when a token is missing", () => {
  const stop = { stop: ".env needs CLAUDE_CODE_OAUTH_TOKEN and GH_TOKEN_MY_REPO_2" };
  assert.deepEqual(planRun(["my.repo-2", "1"], { CLAUDE_CODE_OAUTH_TOKEN: "c" }), stop);
  assert.deepEqual(planRun(["my.repo-2", "1"], { GH_TOKEN_MY_REPO_2: "g" }), stop);
});

function gate(issueJson: object): string {
  const plan = planRun(["veeqo-php-sdk", "7"], env);
  assert.ok(!("stop" in plan));
  return execFileSync("jq", ["-r", plan.claimGate], { input: JSON.stringify(issueJson), stdio: "pipe" }).toString().trim();
}

test("claim gate passes a ready-for-agent issue nobody is assigned to", () => {
  assert.equal(gate({ labels: [{ name: "bug" }, { name: "ready-for-agent" }], assignees: [] }), "claiming #7");
});

test("claim gate fails an issue without ready-for-agent", () => {
  assert.throws(() => gate({ labels: [{ name: "bug" }], assignees: [] }), /#7 is not labeled ready-for-agent/);
});

test("claim gate fails an issue that is already assigned", () => {
  assert.throws(() => gate({ labels: [{ name: "ready-for-agent" }], assignees: [{ login: "someone" }] }), /already assigned/);
});
