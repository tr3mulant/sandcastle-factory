import { test } from "node:test";
import assert from "node:assert/strict";
import { resetsAt, runFailure } from "../src/run-failure.ts";
import { fiberFailure as tagged } from "./fiber-failure.ts";

test("the real usage-limit message is a usage limit that resets at 7am (UTC)", () => {
  const failure = runFailure(tagged("AgentError", "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)"));
  assert.deepEqual(failure, {
    kind: "usage-limit",
    resets: "7am (UTC)",
    reason: "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)",
    dirty: false,
    agent: true,
  });
});

test("any other AgentError is other", () => {
  assert.deepEqual(runFailure(tagged("AgentError", "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error")), {
    kind: "other",
    reason: "claude-code exited with code 1:\nAPI Error: 500 Internal Server Error",
    dirty: false,
    agent: true,
  });
});

test("an idle timeout is other", () => {
  assert.equal(runFailure(tagged("AgentIdleTimeoutError", "Agent idle for 600 seconds")).kind, "other");
});

test("the reason is a few short lines at most", () => {
  const message = ["claude-code exited with code 1:", ...Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(500)}`)].join("\n");
  const { reason } = runFailure(tagged("AgentError", message));
  assert.ok(reason.startsWith("claude-code exited with code 1:\nline 0 "), reason.slice(0, 80));
  assert.ok(reason.split("\n").length <= 5, reason);
  assert.ok(reason.length <= 1000, String(reason.length));
});

test("any other error is a non-agent failure of kind other, its reason trimmed the same way", () => {
  const message = ["install hook timed out", '{"type":"result"}', ...Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(500)}`)].join("\n");
  const failure = runFailure(tagged("HookTimeoutError", message));
  assert.equal(failure.kind, "other");
  assert.equal(failure.agent, false);
  assert.ok(failure.reason.startsWith("install hook timed out\nline 0 "), failure.reason.slice(0, 80));
  assert.ok(failure.reason.split("\n").length <= 5, failure.reason);
  assert.ok(failure.reason.split("\n").every((l) => l.length <= 200));
});

test("a non-agent error that looks like a usage limit is still other", () => {
  assert.equal(runFailure(tagged("ExecError", "You've hit your limit · resets 3pm")).kind, "other");
});

test("errors that aren't FiberFailures are non-agent failures", () => {
  assert.deepEqual(runFailure(new Error("docker down")), { kind: "other", reason: "docker down", dirty: false, agent: false });
  // Not unwrapped from a FiberFailure: run() never throws it this way, so it isn't Sandcastle's agent error.
  assert.equal(runFailure(Object.assign(new Error("You've hit your limit · resets 3pm"), { _tag: "AgentError" })).kind, "other");
  assert.equal(runFailure(Object.assign(new Error("x"), { _tag: "AgentError" })).agent, false);
  assert.equal(runFailure("string").reason, "string");
});

test("the agent's stdout events are left out of the reason, which may be posted publicly", () => {
  // Sandcastle falls back to the last stdout lines (stream-json, tool results included) when stderr is empty.
  const message = 'claude-code exited with code 1:\n{"type":"user","message":{"content":"secret file contents"}}\n{"type":"result"}';
  assert.equal(runFailure(tagged("AgentError", message)).reason, "claude-code exited with code 1:");
});

test("a limit message with no limit kind is still a usage limit", () => {
  assert.equal(runFailure(tagged("AgentError", "claude-code exited with code 1:\nYou've hit your limit · resets 3pm")).kind, "usage-limit");
});

test("stderr that starts with { but isn't JSON stays in the reason", () => {
  assert.equal(runFailure(tagged("AgentError", "claude-code exited with code 1:\n{oops} bad config")).reason, "claude-code exited with code 1:\n{oops} bad config");
});

test("the agent error is found inside a compound Cause", () => {
  const inner = Object.assign(new Error("idle"), { _tag: "AgentIdleTimeoutError" });
  const cause = { _tag: "Sequential", left: { _tag: "Empty" }, right: { _tag: "Fail", error: inner } };
  assert.equal(runFailure(Object.assign(new Error("idle"), { [Symbol.for("effect/Runtime/FiberFailure/Cause")]: cause })).agent, true);
});

test("a preserved worktree marks the failure dirty", () => {
  assert.equal(runFailure(tagged("AgentError", "x", { preservedWorktreePath: "/w" })).dirty, true);
});

test("a UTC reset converts to its next occurrence strictly after now", () => {
  assert.equal(resetsAt("7am (UTC)", new Date("2026-12-05T06:59:59Z")), "2026-12-05T07:00:00Z");
  assert.equal(resetsAt("7am (UTC)", new Date("2026-12-05T07:00:01Z")), "2026-12-06T07:00:00Z");
  assert.equal(resetsAt("7am (UTC)", new Date("2026-12-05T07:00:00Z")), "2026-12-06T07:00:00Z");
  assert.equal(resetsAt("7:30pm (UTC)", new Date("2026-12-05T12:00:00Z")), "2026-12-05T19:30:00Z");
  assert.equal(resetsAt("7:30am (UTC)", new Date("2026-12-05T07:15:00Z")), "2026-12-05T07:30:00Z");
  assert.equal(resetsAt("12am (UTC)", new Date("2026-12-31T23:00:00Z")), "2027-01-01T00:00:00Z");
  assert.equal(resetsAt("12PM (UTC)", new Date("2026-12-05T00:00:00Z")), "2026-12-05T12:00:00Z");
});

test("a reset in another zone, with a date, or garbage doesn't convert", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  assert.equal(resetsAt("7am (America/New_York)", now), undefined);
  assert.equal(resetsAt("Dec 6, 7am (UTC)", now), undefined);
  assert.equal(resetsAt("soon", now), undefined);
  assert.equal(resetsAt("13pm (UTC)", now), undefined);
  assert.equal(resetsAt("7:60am (UTC)", now), undefined);
});
