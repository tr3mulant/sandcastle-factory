import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// sync.sh in a temp checkout, with stub git and npm first on PATH. Each stub
// appends its arguments to calls and exits with its given status.
function sync(
  lockfile: number,
  install: number | undefined,
  gitStatus = 0,
  npmStatus = 0,
) {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  copyFileSync(new URL("../sync.sh", import.meta.url), join(dir, "sync.sh"));
  mkdirSync(join(dir, "bin"));
  for (const [tool, status] of [
    ["git", gitStatus],
    ["npm", npmStatus],
  ] as const) {
    writeFileSync(
      join(dir, "bin", tool),
      `#!/bin/sh\necho "${tool} $*" >> ${dir}/calls\nexit ${status}\n`,
      { mode: 0o755 },
    );
  }
  writeFileSync(join(dir, "package-lock.json"), "{}");
  utimesSync(join(dir, "package-lock.json"), lockfile, lockfile);
  if (install !== undefined) {
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
    utimesSync(
      join(dir, "node_modules", ".package-lock.json"),
      install,
      install,
    );
  }
  const { status } = spawnSync("sh", ["sync.sh"], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
  });
  const calls = join(dir, "calls");
  return {
    status,
    calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n") : [],
  };
}

test("sync pulls, then installs when the lockfile is newer than the last install", () => {
  assert.deepEqual(sync(2000, 1000), {
    status: 0,
    calls: ["git pull --ff-only -q", "npm ci", ""],
  });
});

test("sync pulls, then installs when no install has succeeded", () => {
  assert.deepEqual(sync(2000, undefined), {
    status: 0,
    calls: ["git pull --ff-only -q", "npm ci", ""],
  });
});

test("sync skips npm ci when the last install is newer than the lockfile", () => {
  assert.deepEqual(sync(1000, 2000), {
    status: 0,
    calls: ["git pull --ff-only -q", ""],
  });
});

test("a failed pull fails the sync before any install", () => {
  assert.deepEqual(sync(2000, 1000, 1), {
    status: 1,
    calls: ["git pull --ff-only -q", ""],
  });
});

test("a failed install fails the sync", () => {
  assert.equal(sync(2000, 1000, 0, 1).status, 1);
});
