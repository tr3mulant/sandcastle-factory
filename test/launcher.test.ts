import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = new URL("../launcher.sh", import.meta.url);
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

/** A temp root holding only the Launcher, as a fresh clone would before its first sync. */
function makeRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "launcher-")));
  copyFileSync(LAUNCHER, join(root, "launcher.sh"));
  mkdirSync(join(root, "versions"));
  // The root keeps the env file, and the Launcher loads it from there.
  writeFileSync(join(root, ".env"), "FROM_ENV_FILE=root\n");
  return root;
}

/** Point current at versions/<name> with an atomic rename, as sync.sh does. */
function moveCurrent(root: string, name: string) {
  symlinkSync(`versions/${name}`, join(root, ".current.tmp"));
  renameSync(join(root, ".current.tmp"), join(root, "current"));
}

const write = (path: string, text: string, mode = 0o644) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
};

async function until(done: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// A version's own run: waits for <out>.go, then loads everything a real run loads lazily and
// writes where each came from to <out>.
const STUB_MAIN = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const out = process.argv[2];
writeFileSync(out + ".started", "");
while (!existsSync(out + ".go")) await new Promise((r) => setTimeout(r, 20));
const prompt = readFileSync(new URL("../prompts/p.md", import.meta.url), "utf8");
const own = (await import("./lazy.ts")).where;
const dep = (await import("dep")).where;
let sandcastle = "";
try {
  const { e2b } = await import("@ai-hero/sandcastle/sandboxes/e2b");
  await e2b().create({ env: {} });
} catch (error) {
  sandcastle = error.message;
}
writeFileSync(out, JSON.stringify({
  version: process.env.FACTORY_VERSION, envFile: process.env.FROM_ENV_FILE, cwd: process.cwd(), ppid: process.ppid,
  loader: process.execArgv.join(" "), prompt, own, dep, sandcastle,
}));
`;

/**
 * A Factory Version with its own real copy of node_modules (hard links, so Node's real-path
 * resolution lands inside the version), plus a stub `dep` package and a stub `e2b`, the one lazy
 * import inside Sandcastle 0.20.0 that isn't installed. Each reports its own URL.
 */
function realVersion(root: string, name: string) {
  const v = join(root, "versions", name);
  mkdirSync(v);
  try {
    execFileSync("cp", ["-al", NODE_MODULES, join(v, "node_modules")]);
  } catch {
    rmSync(join(v, "node_modules"), { recursive: true, force: true });
    execFileSync("cp", ["-a", NODE_MODULES, join(v, "node_modules")]);
  }
  write(join(v, "package.json"), JSON.stringify({ type: "module" }));
  write(join(v, "src/main.ts"), STUB_MAIN);
  write(join(v, "src/lazy.ts"), "export const where = import.meta.url;\n");
  write(join(v, "prompts/p.md"), `prompt ${name}`);
  for (const pkg of ["dep", "e2b"]) {
    write(
      join(v, "node_modules", pkg, "package.json"),
      JSON.stringify({ name: pkg, type: "module", main: "index.js" }),
    );
  }
  write(
    join(v, "node_modules/dep/index.js"),
    "export const where = import.meta.url;\n",
  );
  write(
    join(v, "node_modules/e2b/index.js"),
    "export const ConnectionConfig = { setIntegration() {} };\nexport class CommandExitError extends Error {}\nexport const Sandbox = { create() { throw new Error(import.meta.url); } };\n",
  );
  writeFileSync(join(v, ".ready"), "");
}

/** A Factory Version whose tsx is a stub that records which version ran, with what. */
function stubVersion(root: string, name: string) {
  const v = join(root, "versions", name);
  write(
    join(v, "node_modules/.bin/tsx"),
    '#!/bin/sh\necho "$FACTORY_VERSION $*" >> ran\n',
    0o755,
  );
  writeFileSync(join(v, ".ready"), "");
}

test("a run stays on the Factory Version it started on after current moves; a later run takes the new one", async () => {
  const root = makeRoot();
  realVersion(root, "a1");
  realVersion(root, "b2");
  moveCurrent(root, "a1");
  const out = join(root, "first");
  // Started from another directory: the Launcher makes the root the working directory.
  const run = spawn("sh", [join(root, "launcher.sh"), out], {
    cwd: tmpdir(),
    stdio: "inherit",
  });
  try {
    await until(() => existsSync(`${out}.started`), "the first run to start");
    moveCurrent(root, "b2");
    writeFileSync(`${out}.go`, "");
    await until(() => existsSync(out), "the first run to load");
    const a = `${root}/versions/a1`;
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
      version: "a1",
      envFile: "root",
      cwd: root,
      // exec: the Launcher's process is the run, so signals reach it.
      ppid: run.pid,
      loader: `--require ${a}/node_modules/tsx/dist/preflight.cjs --import file://${a}/node_modules/tsx/dist/loader.mjs --env-file=.env`,
      prompt: "prompt a1",
      own: `file://${a}/src/lazy.ts`,
      dep: `file://${a}/node_modules/dep/index.js`,
      sandcastle: `file://${a}/node_modules/e2b/index.js`,
    });
  } finally {
    run.kill();
  }

  const later = join(root, "later");
  writeFileSync(`${later}.go`, "");
  const { status } = spawnSync("sh", ["launcher.sh", later], {
    cwd: root,
    stdio: "inherit",
  });
  assert.equal(status, 0);
  const b = JSON.parse(readFileSync(later, "utf8"));
  assert.equal(b.version, "b2");
  assert.equal(b.prompt, "prompt b2");
  assert.equal(
    b.sandcastle,
    `file://${root}/versions/b2/node_modules/e2b/index.js`,
  );
});

test("a Launcher that waited while cleanup removed its version reads current again", async (t) => {
  const root = makeRoot();
  stubVersion(root, "a1");
  stubVersion(root, "b2");
  moveCurrent(root, "a1");
  const marker = join(root, "versions/a1/.ready");
  // A cleanup in progress: it holds the exclusive lock, and removes the marker before releasing it.
  const cleanup = spawn(
    "sh",
    [
      "-c",
      'exec 9<"$1"; flock -x 9; : > "$2"; while [ ! -e "$3" ]; do sleep 0.02; done; rm "$1"',
      "sh",
      marker,
      join(root, "held"),
      join(root, "release"),
    ],
    { stdio: "inherit" },
  );
  t.after(() => cleanup.kill());
  await until(() => existsSync(join(root, "held")), "cleanup to lock");
  // Stands in for flock on the Launcher's PATH: it records that the Launcher reached its lock,
  // then becomes the real flock (PATH without this folder).
  const bin = join(root, "bin");
  write(
    join(bin, "flock"),
    `#!/bin/sh\n: > "${root}/waiting"\nPATH=\${PATH#*:} exec flock "$@"\n`,
    0o755,
  );
  const launcher = spawn("sh", ["launcher.sh", "issue"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  t.after(() => launcher.kill());
  const exited = new Promise<number | null>((done) =>
    launcher.on("exit", done),
  );
  // The Launcher reads current before it calls flock, and the cleanup's lock keeps that flock
  // waiting: once flock is called, the Launcher has read current and waits on a1's lock.
  await until(() => existsSync(join(root, "waiting")), "the Launcher to wait");
  moveCurrent(root, "b2");
  writeFileSync(join(root, "release"), "");
  assert.equal(await exited, 0);
  assert.equal(
    readFileSync(join(root, "ran"), "utf8"),
    "b2 --env-file=.env versions/b2/src/main.ts issue\n",
  );
});

test("the Launcher fails with a hint when there is no version to run, instead of retrying forever", () => {
  const root = makeRoot();
  const launch = () =>
    spawnSync("sh", ["launcher.sh"], { cwd: root, encoding: "utf8" });
  assert.deepEqual(
    { status: launch().status, stderr: launch().stderr },
    {
      status: 1,
      stderr: "no Factory Version to run: run npm run sync first\n",
    },
  );
  moveCurrent(root, "gone");
  assert.deepEqual(
    { status: launch().status, stderr: launch().stderr },
    {
      status: 1,
      stderr:
        "current points at versions/gone, which has no .ready marker: run npm run sync\n",
    },
  );
});

test("the Launcher fails with the tool to install on a host without flock(1)", () => {
  const root = makeRoot();
  // Every tool launcher.sh calls before its lock, and no flock.
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["dirname", "uname", "readlink"]) {
    const path = execFileSync("sh", ["-c", 'command -v "$1"', "sh", tool], {
      encoding: "utf8",
    }).trim();
    symlinkSync(path, join(bin, tool));
  }
  const r = spawnSync("/bin/sh", ["launcher.sh"], {
    cwd: root,
    env: { PATH: bin },
    encoding: "utf8",
  });
  assert.deepEqual(
    { status: r.status, stderr: r.stderr },
    {
      status: 1,
      stderr:
        process.platform === "darwin"
          ? "flock(1) not found: run brew install flock, the factory needs it for its locks\n"
          : "flock(1) not found: install util-linux, the factory needs it for its locks\n",
    },
  );
});
