import { test } from "node:test";
import assert from "node:assert/strict";
import { agentFailure } from "../src/agent-failure.ts";

// Sandcastle's errors are Effect TaggedErrors, not exported: only _tag and message matter.
const tagged = (tag: string, message: string) => Object.assign(new Error(message), { _tag: tag });

test("the real usage-limit message is a usage limit that resets at 7am (UTC)", () => {
  const failure = agentFailure(tagged("AgentError", "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)"));
  assert.deepEqual(failure, {
    kind: "usage-limit",
    resets: "7am (UTC)",
    reason: "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)",
  });
});

test("any other AgentError is other", () => {
  assert.deepEqual(agentFailure(tagged("AgentError", "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error")), {
    kind: "other",
    reason: "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error",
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
  assert.equal(agentFailure("string"), undefined);
});

test("the agent's stdout events are left out of the reason, which may be posted publicly", () => {
  // Sandcastle falls back to the last stdout lines (stream-json, tool results included) when stderr is empty.
  const message = 'claude-code exited with code 1:\n{"type":"user","message":{"content":"secret file contents"}}\n{"type":"result"}';
  assert.equal(agentFailure(tagged("AgentError", message))?.reason, "claude-code exited with code 1:");
});
