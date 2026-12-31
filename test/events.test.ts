import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  jsonLine,
  PROTOCOL,
  render,
  resultEvent,
  type RunEvent,
} from "../src/events.ts";
import { assertProtocol, schema, validLine } from "./protocol.ts";

test("a tool call renders as one line naming the tool and its argument", () => {
  assert.equal(
    render({ type: "toolCall", name: "Bash", args: "composer test" }),
    "▸ Bash: composer test",
  );
});

test("a multi-line or long tool argument is cut to its first line", () => {
  assert.equal(
    render({ type: "toolCall", name: "Bash", args: "cat <<EOF\nhi\nEOF" }),
    "▸ Bash: cat <<EOF…",
  );
  assert.equal(
    render({ type: "toolCall", name: "Bash", args: "x".repeat(200) }),
    `▸ Bash: ${"x".repeat(120)}…`,
  );
});

const done = { completionSignal: "<promise>COMPLETE</promise>" };

test("a returned run with its PR open opened a PR, whatever the labels", () => {
  const event = resultEvent(
    { ...done, branch: "agent/issue-7", commits: [{ sha: "a" }, { sha: "b" }] },
    { pr: "https://github.com/acme/widget-api/pull/9", blocked: true },
  );
  assert.deepEqual(event, {
    type: "result",
    outcome: "pr_opened",
    branch: "agent/issue-7",
    commits: 2,
    pr: "https://github.com/acme/widget-api/pull/9",
  });
  assert.equal(
    render(event),
    "done: PR https://github.com/acme/widget-api/pull/9 (2 commits on agent/issue-7)",
  );
});

test("a returned run with no PR whose issue is labeled ready-for-human is blocked, and prints as before", () => {
  const event = resultEvent(
    { branch: "agent/issue-7", commits: [], logFilePath: "/l.log" },
    { blocked: true },
  );
  assert.deepEqual(event, {
    type: "result",
    outcome: "blocked",
    branch: "agent/issue-7",
    commits: 0,
    log: "/l.log",
  });
  assert.equal(render(event), "done: no PR (0 commits on agent/issue-7)");
});

test("a returned run with no PR and not blocked failed, signal or not", () => {
  assert.deepEqual(
    resultEvent(
      {
        branch: "agent/issue-7",
        commits: [{ sha: "a" }],
        logFilePath: "/l.log",
      },
      { blocked: false },
    ),
    {
      type: "result",
      outcome: "failed",
      reason: "the agent stopped without finishing (1 commit on agent/issue-7)",
      log: "/l.log",
    },
  );
  assert.deepEqual(
    resultEvent(
      { ...done, branch: "agent/issue-7", commits: [] },
      { blocked: false },
    ),
    {
      type: "result",
      outcome: "failed",
      reason:
        "the agent finished without opening a PR or marking the issue ready-for-human (0 commits on agent/issue-7)",
    },
  );
  assert.equal(
    render({
      type: "result",
      outcome: "failed",
      reason: "stopped",
      log: "/l.log",
    }),
    "failed: stopped. Log: /l.log",
  );
});

test("a failed run's result is its reason", () => {
  assert.equal(
    render({ type: "result", outcome: "failed", reason: "image build failed" }),
    "failed: image build failed",
  );
});

test("an event as a JSON line is its type, an ISO timestamp, then its payload", () => {
  assert.equal(
    jsonLine(
      { type: "toolCall", name: "Bash", args: "npm test" },
      new Date("2026-12-05T10:00:00Z"),
    ),
    '{"type":"toolCall","ts":"2026-12-05T10:00:00.000Z","name":"Bash","args":"npm test"}',
  );
});

// In a scratch folder: main writes its factory log under the folder it runs in.
const main = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [new URL("../src/main.ts", import.meta.url).pathname, ...args],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      cwd: mkdtempSync(join(tmpdir(), "main-")),
    },
  );

test("main with --events prints only JSON lines on stdout, version and a lease first, a failed result last, and exits non-zero", () => {
  const run = main("not a repo", "--events");
  const events = assertProtocol(run.stdout.trimEnd().split("\n"));
  assert.equal(events.length, 3, run.stdout);
  const [version, , result] = events;
  assert.equal(version.protocol, 2);
  assert.equal(result.outcome, "failed");
  assert.match(result.reason, /^usage:/);
  assert.equal(run.status, 1);
});

test("the Frontend Protocol's entry point, tsx with an env file, has the version line as its first stdout line", () => {
  const cwd = mkdtempSync(join(tmpdir(), "main-"));
  writeFileSync(join(cwd, "factory-env"), "UNUSED=1\n");
  const path = (file: string) => new URL(file, import.meta.url).pathname;
  const run = spawnSync(
    path("../node_modules/.bin/tsx"),
    ["--env-file=factory-env", path("../src/main.ts"), "--events"],
    { encoding: "utf8", env: { PATH: process.env.PATH }, cwd },
  );
  assert.equal(
    JSON.parse(run.stdout.split("\n")[0]).type,
    "version",
    run.stdout + run.stderr,
  );
});

test("main with --events starts its factory log with the version line and ends it with the result", () => {
  const cwd = mkdtempSync(join(tmpdir(), "main-"));
  spawnSync(
    process.execPath,
    [
      new URL("../src/main.ts", import.meta.url).pathname,
      "not a repo",
      "--events",
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH }, cwd },
  );
  const dir = join(cwd, ".logs/factory");
  const types = readdirSync(dir)
    .sort()
    .flatMap((day) =>
      readFileSync(join(dir, day), "utf8").trimEnd().split("\n"),
    )
    .map((line) => JSON.parse(line).type);
  assert.deepEqual(types, ["version", "result"]);
});

test("main without --events prints the failed result as a console line, and no version", () => {
  const run = main("not a repo");
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^failed: usage:/);
  assert.doesNotMatch(run.stderr, /version|protocol/);
  assert.equal(run.status, 1);
});

/** Runs `code` in a fresh node with emit and jsonEvents from events.ts in scope. */
const script = (code: string) =>
  spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const { emit, jsonEvents } = await import(${JSON.stringify(new URL("../src/events.ts", import.meta.url).pathname)});
    ${code}
  `,
    ],
    { encoding: "utf8" },
  );

test("in --events mode anything else written to stdout goes to stderr", () => {
  const run = script(
    `jsonEvents(); console.log("Started"); emit({ type: "text", text: "hi" });`,
  );
  assert.equal(run.stderr, "Started\n");
  assert.match(
    run.stdout,
    /^\{"type":"version","ts":"[^"]+","protocol":2\}\n\{"type":"lease","ts":"[^"]+","within":90\}\n\{"type":"text","ts":"[^"]+","text":"hi"\}\n$/,
  );
});

test("a lease prints nothing in console mode", () => {
  const run = script(`emit({ type: "lease", within: 90 });`);
  assert.equal(run.stdout + run.stderr, "");
});

test("--events lines reach a reader that lags until the pipe is full, whole, and each is out before the factory blocks", async () => {
  const messages = 2000;
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `
    const { emit, jsonEvents } = await import(${JSON.stringify(new URL("../src/events.ts", import.meta.url).pathname)});
    jsonEvents();
    for (let i = 0; i < ${messages}; i++) emit({ type: "message", level: "info", text: String(i).padEnd(500, "x") });
    emit({ type: "lease", within: 1 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  `,
  ]);
  await new Promise((r) => setTimeout(r, 500));
  let out = "";
  let leaseAt = 0;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
    if (out.endsWith('"within":1}\n')) leaseAt = Date.now();
  });
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const events = out
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const event of events)
    assert.ok(validLine(event), JSON.stringify(validLine.errors));
  assert.equal(events.length, messages + 3);
  assert.ok(
    leaseAt && Date.now() - leaseAt > 1000,
    "the last lease was still unwritten when the process blocked",
  );
});

const usageLimit = `{ type: "result", outcome: "failed", reason: "limit", resets: "7am (UTC)", resetsAt: "2026-12-06T07:00:00Z" }`;

test("a usage-limit result prints resets-at= on stderr in console mode", () => {
  const run = script(`emit(${usageLimit});`);
  assert.equal(run.stderr, "failed: limit\nresets-at=2026-12-06T07:00:00Z\n");
});

test("under --events a usage-limit result prints no resets-at= line: resetsAt is in the result", () => {
  const run = script(`jsonEvents(); emit(${usageLimit});`);
  assert.equal(run.stderr, "");
  assert.match(
    run.stdout.trimEnd().split("\n")[2],
    /"resetsAt":"2026-12-06T07:00:00Z"/,
  );
});

test("the schema's version is PROTOCOL", () => {
  assert.equal(schema.$defs.version.properties.protocol.const, PROTOCOL);
  assert.equal(schema.title, `Frontend Protocol v${PROTOCOL}`);
});

const samples = [
  { type: "version", protocol: PROTOCOL },
  { type: "lease", within: 90 },
  { type: "message", level: "warning", text: "w" },
  { type: "build", action: "pull", image: "i", phase: "retry" },
  {
    type: "build",
    action: "build",
    image: "i",
    phase: "failed",
    output: "o",
    log: "/l",
    hints: ["h"],
  },
  { type: "held", issue: "7" },
  { type: "claim", issue: "7", claimed: true },
  { type: "claim", issue: "7", claimed: false, reason: "r" },
  { type: "step", name: "sandbox" },
  { type: "step", name: "close" },
  { type: "install", ok: false },
  { type: "text", text: "t" },
  { type: "toolCall", name: "Bash", args: "ls" },
  {
    type: "result",
    outcome: "pr_opened",
    branch: "b",
    commits: 1,
    pr: "u",
    log: "/l",
  },
  { type: "result", outcome: "blocked", branch: "b", commits: 0, log: "/l" },
  {
    type: "result",
    outcome: "failed",
    reason: "r",
    log: "/l",
    resets: "7am",
    resetsAt: "2026-12-06T07:00:00Z",
    kept: "k",
    retryable: true,
  },
] satisfies RunEvent[];

/** The RunEvent variants no sample covers: typecheck fails until a new variant gets a sample, so the schema test sees it. */
type Uncovered = RunEvent extends infer T
  ? T extends RunEvent
    ? [Extract<(typeof samples)[number], T>] extends [never]
      ? T
      : never
    : never
  : never;
const everyVariant: [Uncovered] extends [never] ? true : Uncovered = true;

test("every RunEvent variant, with all its optional fields, matches the schema", () => {
  assert.ok(everyVariant);
  for (const event of samples)
    assert.ok(
      validLine(JSON.parse(jsonLine(event))),
      `${jsonLine(event)}\n${JSON.stringify(validLine.errors)}`,
    );
});

test("an event missing a required field, with an unknown field, an unknown outcome, another protocol, a non-ISO resetsAt or a false retryable fails the schema", () => {
  const ts = "2026-12-06T07:00:00.000Z";
  for (const bad of [
    { type: "toolCall", ts, name: "Bash" },
    { type: "version", protocol: 2 },
    { type: "lease", ts, within: 0 },
    { type: "text", ts, text: "t", extra: 1 },
    { type: "result", ts, outcome: "canceled", reason: "r" },
    { type: "version", ts, protocol: 1 },
    { type: "result", ts, outcome: "failed", reason: "r", resetsAt: "7am" },
    { type: "result", ts, outcome: "failed", reason: "r", retryable: false },
  ])
    assert.equal(validLine(bad), false, JSON.stringify(bad));
});
