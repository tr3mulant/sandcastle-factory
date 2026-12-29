import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLog, buildLog, factoryLog, pruneLogs } from "../src/logs.ts";

const now = new Date("2026-12-20T14:30:05.123Z");

test("the factory log is one file per UTC day", () => {
  assert.equal(factoryLog("/f/.logs", now), "/f/.logs/factory/2026-12-20.log");
  assert.equal(
    factoryLog("/f/.logs", new Date("2026-12-20T23:59:59-05:00")),
    "/f/.logs/factory/2026-12-21.log",
  );
});

test("an agent log is named for the repo, the UTC second, the issue, the agent and the full model ID, / and : made -", () => {
  assert.equal(
    agentLog(
      "/f/.logs",
      {
        repo: "acme/widget-api",
        issue: "42",
        agent: "claude-code",
        model: "claude-opus-5-5",
      },
      now,
    ),
    "/f/.logs/agents/acme/widget-api/2026-12-20T143005Z-42-claude-code-claude-opus-5-5.log",
  );
  assert.equal(
    agentLog(
      "/f/.logs",
      {
        repo: "acme/widget-api",
        issue: "42",
        agent: "pi",
        model: "anthropic/claude:opus",
      },
      now,
    ),
    "/f/.logs/agents/acme/widget-api/2026-12-20T143005Z-42-pi-anthropic-claude-opus.log",
  );
});

test("a build or pull log is named for the repo, the UTC second, the issue, the action and the image, / and : made -", () => {
  assert.equal(
    buildLog(
      "/f/.logs",
      {
        repo: "acme/widget-api",
        issue: "42",
        action: "build",
        image: "sandcastle:acme__widget-api",
      },
      now,
    ),
    "/f/.logs/builds/acme/widget-api/2026-12-20T143005Z-42-build-sandcastle-acme__widget-api.log",
  );
  assert.equal(
    buildLog(
      "/f/.logs",
      {
        repo: "acme/widget-api",
        issue: "42",
        action: "pull",
        image: "mcr.microsoft.com/devcontainers/base:trixie",
      },
      now,
    ),
    "/f/.logs/builds/acme/widget-api/2026-12-20T143005Z-42-pull-mcr.microsoft.com-devcontainers-base-trixie.log",
  );
});

test("two runs of one issue at different times get separate agent and build logs", () => {
  const later = new Date(now.getTime() + 1000);
  const agent = {
    repo: "acme/widget-api",
    issue: "42",
    agent: "claude-code",
    model: "claude-opus-5-5",
  };
  const build = {
    repo: "acme/widget-api",
    issue: "42",
    action: "build",
    image: "sandcastle:acme__widget-api",
  } as const;
  assert.notEqual(agentLog("/l", agent, now), agentLog("/l", agent, later));
  assert.notEqual(buildLog("/l", build, now), buildLog("/l", build, later));
});

const DAY = 24 * 60 * 60 * 1000;

/** Writes `path`, last modified `days` days before `now`. */
function file(path: string, days: number) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  const at = new Date(now.getTime() - days * DAY);
  utimesSync(path, at, at);
}

test("cleanup deletes a 31-day-old log and keeps a recent one, an old file that isn't a .log, and every symlink's target", () => {
  const dir = mkdtempSync(join(tmpdir(), "logs-"));
  const logs = join(dir, ".logs");
  const outside = join(dir, "outside");
  file(join(logs, "agents/acme/widget-api/old.log"), 31);
  file(join(logs, "factory/recent.log"), 29);
  file(join(logs, "builds/old.txt"), 31);
  file(join(outside, "target.log"), 31);
  file(join(outside, "dir/inside.log"), 31);
  symlinkSync(join(outside, "target.log"), join(logs, "link.log"));
  symlinkSync(join(outside, "dir"), join(logs, "linked-dir"));
  pruneLogs(logs, now);
  assert.ok(!existsSync(join(logs, "agents/acme/widget-api/old.log")));
  assert.ok(existsSync(join(logs, "factory/recent.log")));
  assert.ok(existsSync(join(logs, "builds/old.txt")));
  assert.ok(existsSync(join(outside, "target.log")));
  assert.ok(existsSync(join(outside, "dir/inside.log")));
});

test("cleanup leaves a missing .logs, and a .logs that is a symlink, alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "logs-"));
  pruneLogs(join(dir, ".logs"), now);
  file(join(dir, "elsewhere/old.log"), 31);
  symlinkSync(join(dir, "elsewhere"), join(dir, ".logs"));
  pruneLogs(join(dir, ".logs"), now);
  assert.ok(existsSync(join(dir, "elsewhere/old.log")));
});
