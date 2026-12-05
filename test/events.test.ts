import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { jsonLine, render, resultEvent } from "../src/events.ts";

test("a tool call renders as one line naming the tool and its argument", () => {
  assert.equal(render({ type: "toolCall", name: "Bash", args: "composer test" }), "▸ Bash: composer test");
});

test("a multi-line or long tool argument is cut to its first line", () => {
  assert.equal(render({ type: "toolCall", name: "Bash", args: "cat <<EOF\nhi\nEOF" }), "▸ Bash: cat <<EOF…");
  assert.equal(render({ type: "toolCall", name: "Bash", args: "x".repeat(200) }), `▸ Bash: ${"x".repeat(120)}…`);
});

const done = { completionSignal: "<promise>COMPLETE</promise>" };

test("a returned run with its PR open opened a PR, whatever the labels", () => {
  const event = resultEvent({ ...done, branch: "agent/issue-7", commits: [{ sha: "a" }, { sha: "b" }] }, { pr: "https://github.com/acme/widget-api/pull/9", blocked: true });
  assert.deepEqual(event, { type: "result", outcome: "pr_opened", branch: "agent/issue-7", commits: 2, pr: "https://github.com/acme/widget-api/pull/9" });
  assert.equal(render(event), "done: PR https://github.com/acme/widget-api/pull/9 (2 commits on agent/issue-7)");
});

test("a returned run with no PR whose issue is labelled ready-for-human is blocked, and prints as before", () => {
  const event = resultEvent({ branch: "agent/issue-7", commits: [], logFilePath: "/l.log" }, { blocked: true });
  assert.deepEqual(event, { type: "result", outcome: "blocked", branch: "agent/issue-7", commits: 0, log: "/l.log" });
  assert.equal(render(event), "done: no PR (0 commits on agent/issue-7)");
});

test("a returned run with no PR and not blocked failed, signal or not", () => {
  assert.deepEqual(resultEvent({ branch: "agent/issue-7", commits: [{ sha: "a" }], logFilePath: "/l.log" }, { blocked: false }), {
    type: "result", outcome: "failed", reason: "the agent stopped without finishing (1 commit on agent/issue-7)", log: "/l.log",
  });
  assert.deepEqual(resultEvent({ ...done, branch: "agent/issue-7", commits: [] }, { blocked: false }), {
    type: "result", outcome: "failed", reason: "the agent finished without opening a PR or marking the issue ready-for-human (0 commits on agent/issue-7)",
  });
  assert.equal(render({ type: "result", outcome: "failed", reason: "stopped", log: "/l.log" }), "failed: stopped. Log: /l.log");
});

test("a failed run's result is its reason", () => {
  assert.equal(render({ type: "result", outcome: "failed", reason: "image build failed" }), "failed: image build failed");
});

test("an event as a JSON line is its type, an ISO timestamp, then its payload", () => {
  assert.equal(
    jsonLine({ type: "toolCall", name: "Bash", args: "npm test" }, new Date("2026-12-05T10:00:00Z")),
    '{"type":"toolCall","ts":"2026-12-05T10:00:00.000Z","name":"Bash","args":"npm test"}',
  );
});

const main = (...args: string[]) =>
  spawnSync(process.execPath, [new URL("../src/main.ts", import.meta.url).pathname, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });

test("main with --events prints only JSON lines on stdout, ending with a failed result, and exits non-zero", () => {
  const run = main("not a repo", "--events");
  const lines = run.stdout.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1, run.stdout);
  assert.equal(lines[0].type, "result");
  assert.equal(lines[0].outcome, "failed");
  assert.match(lines[0].reason, /^usage:/);
  assert.equal(run.status, 1);
});

test("main without --events prints the failed result as a console line", () => {
  const run = main("not a repo");
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^failed: usage:/);
  assert.equal(run.status, 1);
});

test("in --events mode anything else written to stdout goes to stderr", () => {
  const events = new URL("../src/events.ts", import.meta.url).pathname;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { emit, jsonEvents } = await import(${JSON.stringify(events)});
    jsonEvents();
    console.log("Started");
    emit({ type: "text", text: "hi" });
  `], { encoding: "utf8" });
  assert.equal(run.stderr, "Started\n");
  assert.match(run.stdout, /^\{"type":"text","ts":"[^"]+","text":"hi"\}\n$/);
});
