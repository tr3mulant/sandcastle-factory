import { test } from "node:test";
import assert from "node:assert/strict";
import { render, resultEvent } from "../src/events.ts";

test("a tool call renders as one line naming the tool and its argument", () => {
  assert.equal(render({ type: "toolCall", name: "Bash", args: "composer test" }), "▸ Bash: composer test");
});

test("a multi-line or long tool argument is cut to its first line", () => {
  assert.equal(render({ type: "toolCall", name: "Bash", args: "cat <<EOF\nhi\nEOF" }), "▸ Bash: cat <<EOF…");
  assert.equal(render({ type: "toolCall", name: "Bash", args: "x".repeat(200) }), `▸ Bash: ${"x".repeat(120)}…`);
});

const done = { completionSignal: "<promise>COMPLETE</promise>" };

test("a returned run's result has its branch, commit count and PR", () => {
  const event = resultEvent({ ...done, branch: "agent/issue-7", commits: [{ sha: "a" }, { sha: "b" }] }, "https://github.com/acme/widget-api/pull/9");
  assert.deepEqual(event, { type: "result", ok: true, branch: "agent/issue-7", commits: 2, pr: "https://github.com/acme/widget-api/pull/9" });
  assert.equal(render(event), "done: PR https://github.com/acme/widget-api/pull/9 (2 commits on agent/issue-7)");
  assert.equal(render(resultEvent({ ...done, branch: "agent/issue-7", commits: [] })), "done: no PR (0 commits on agent/issue-7)");
});

test("a run that returned with no completion signal and no PR failed", () => {
  assert.deepEqual(resultEvent({ branch: "agent/issue-7", commits: [{ sha: "a" }], logFilePath: "/l.log" }), {
    type: "result", ok: false, reason: "the agent stopped without finishing (1 commit on agent/issue-7)", log: "/l.log",
  });
  assert.equal(render({ type: "result", ok: false, reason: "stopped", log: "/l.log" }), "failed: stopped. Log: /l.log");
});

test("a failed run's result is its reason", () => {
  assert.equal(render({ type: "result", ok: false, reason: "image build failed" }), "failed: image build failed");
});
