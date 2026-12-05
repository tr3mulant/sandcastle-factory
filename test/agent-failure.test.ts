import { test } from "node:test";
import assert from "node:assert/strict";
import { agentFailure } from "../src/agent-failure.ts";
import { fiberFailure as tagged } from "./fiber-failure.ts";

test("the real usage-limit message is a usage limit that resets at 7am (UTC)", () => {
  const failure = agentFailure(tagged("AgentError", "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)"));
  assert.deepEqual(failure, {
    kind: "usage-limit",
    resets: "7am (UTC)",
    reason: "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)",
    dirty: false,
  });
});

test("any other AgentError is other", () => {
  assert.deepEqual(agentFailure(tagged("AgentError", "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error")), {
    kind: "other",
    reason: "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error",
    dirty: false,
  });
});

test("an idle timeout is other", () => {
  assert.equal(agentFailure(tagged("AgentIdleTimeoutError", "Agent idle for 600 seconds"))?.kind, "other");
});

test("the reason is a few short lines at most", () => {
  const message = ["claude-code exited with code 1:", ...Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(500)}`)].join("\n");
  const { reason } = agentFailure(tagged("AgentError", message))!;
  assert.ok(reason.startsWith("claude-code exited with code 1:\nline 0 "), reason.slice(0, 80));
  assert.ok(reason.split("\n").length <= 5, reason);
  assert.ok(reason.length <= 1000, String(reason.length));
});

test("errors before the agent ran aren't agent failures", () => {
  assert.equal(agentFailure(tagged("ExecError", "gate refused")), undefined);
  assert.equal(agentFailure(new Error("docker down")), undefined);
  // Not unwrapped from a FiberFailure: run() never throws it this way.
  assert.equal(agentFailure(Object.assign(new Error("x"), { _tag: "AgentError" })), undefined);
  assert.equal(agentFailure(null), undefined);
  assert.equal(agentFailure("string"), undefined);
});

test("the agent's stdout events are left out of the reason, which may be posted publicly", () => {
  // Sandcastle falls back to the last stdout lines (stream-json, tool results included) when stderr is empty.
  const message = 'claude-code exited with code 1:\n{"type":"user","message":{"content":"secret file contents"}}\n{"type":"result"}';
  assert.equal(agentFailure(tagged("AgentError", message))?.reason, "claude-code exited with code 1:");
});

test("a limit message with no limit kind is still a usage limit", () => {
  assert.equal(agentFailure(tagged("AgentError", "claude-code exited with code 1:\nYou've hit your limit · resets 3pm"))?.kind, "usage-limit");
});

test("stderr that starts with { but isn't JSON stays in the reason", () => {
  assert.equal(agentFailure(tagged("AgentError", "claude-code exited with code 1:\n{oops} bad config"))?.reason, "claude-code exited with code 1:\n{oops} bad config");
});

test("the agent error is found inside a compound Cause", () => {
  const inner = Object.assign(new Error("idle"), { _tag: "AgentIdleTimeoutError" });
  const cause = { _tag: "Sequential", left: { _tag: "Empty" }, right: { _tag: "Fail", error: inner } };
  assert.equal(agentFailure(Object.assign(new Error("idle"), { [Symbol.for("effect/Runtime/FiberFailure/Cause")]: cause }))?.kind, "other");
});

test("a preserved worktree marks the failure dirty", () => {
  assert.equal(agentFailure(tagged("AgentError", "x", { preservedWorktreePath: "/w" }))?.dirty, true);
});
