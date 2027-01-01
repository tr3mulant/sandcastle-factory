import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE = readFileSync(new URL("../src/state.ts", import.meta.url), "utf8");

// A version's run: registers with this checkout's src/drain.ts on its own version's State
// Version, then prints its refusal and exits 1, or prints "live" and stays live until killed.
const STUB_MAIN = `
import { registerRun } from ${JSON.stringify(new URL("../src/drain.ts", import.meta.url).href)};
import { STATE_VERSION } from "./state.ts";
const refused = registerRun(process.cwd(), STATE_VERSION);
if (refused) {
  console.log(JSON.stringify(refused));
  process.exit(1);
}
console.log("live");
setInterval(() => {}, 60_000);
`;

/**
 * A factory root: a real clone of a local bare origin, holding this checkout's sync.sh and
 * launcher.sh. npm and docker are stubs on PATH that append their calls to <dir>/calls. npm ci
 * installs a tsx that runs the version's src/main.ts with node, and each commit carries a copy of
 * this checkout's src/state.ts, so a run started through the Launcher registers as a real one does.
 */
function factory() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sync-")));
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh
echo "npm $* in \${PWD##*/}" >> ${calls}
[ -e ${dir}/hang ] && { : > ${dir}/installing; exec sleep 30; }
mkdir -p node_modules/.bin && printf '#!/bin/sh\\nshift\\nexec ${process.execPath} "$@"\\n' > node_modules/.bin/tsx && chmod +x node_modules/.bin/tsx
`,
    { mode: 0o755 },
  );
  // images prints one name per reference filter, with the glob filled in.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "docker $*" >> ${calls}
[ "$1" = rmi ] && [ -e ${dir}/docker-fails ] && exit 1
[ "$1" = images ] && for a; do case $a in reference=*) r=\${a#reference=}; echo "\${r%%\\**}acme__w\${r#*\\*}";; esac; done
exit 0
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const root = join(dir, "root");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", work);
  for (const file of ["sync.sh", "launcher.sh"]) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(work, file));
  }
  writeFileSync(join(work, ".gitignore"), "/versions/\n/current\n/.drain/\n");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src/main.ts"), STUB_MAIN);
  let n = 0;
  /** A new commit on origin, on State Version `state`; returns its Factory Version's directory. */
  const push = (state = 1) => {
    writeFileSync(
      join(work, "src/state.ts"),
      STATE.replace(
        /^export const STATE_VERSION = \d+;$/m,
        `export const STATE_VERSION = ${state};`,
      ),
    );
    writeFileSync(join(work, "n"), String(++n));
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", `commit ${n}`);
    git(work, "push", "-q", origin, "HEAD:main");
    return `versions/${git(work, "rev-parse", "--short=12", "HEAD")}`;
  };
  const first = push();
  git(dir, "clone", "-q", origin, root);
  const runs: ChildProcess[] = [];
  return {
    root,
    git,
    first,
    push,
    sync: () =>
      spawnSync("sh", ["sync.sh"], { cwd: root, env, encoding: "utf8" }),
    /** sync.sh in its own process group, as a terminal runs it, so Ctrl-C reaches the install too. */
    syncInBackground: () =>
      spawn("sh", ["sync.sh"], { cwd: root, env, detached: true }),
    current: () => readlinkSync(join(root, "current")),
    marked: (v: string) => existsSync(join(root, v, ".ready")),
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8").trimEnd().split("\n")
        : [],
    clearCalls: () => rmSync(calls, { force: true }),
    flag: (name: string, on: boolean) =>
      on
        ? writeFileSync(join(dir, name), "")
        : rmSync(join(dir, name), { force: true }),
    exists: (name: string) => existsSync(join(dir, name)),
    /** A run on current, through the Launcher; resolves once it registered and is live. */
    async launch() {
      const run = spawn("sh", ["launcher.sh"], { cwd: root, env });
      runs.push(run);
      let out = "";
      run.stdout.on("data", (d) => (out += d));
      await new Promise<void>((done, fail) => {
        run.stdout.on("data", () => out.includes("live\n") && done());
        run.on("exit", () => fail(new Error(`the run exited: ${out}`)));
      });
      return run;
    },
    /** A run on current that a Drain refuses: its refusal, as the stub prints it, and exit code. */
    refusedLaunch() {
      const r = spawnSync("sh", ["launcher.sh"], {
        cwd: root,
        env,
        encoding: "utf8",
        // A run that isn't refused stays live.
        timeout: 10_000,
      });
      return { status: r.status, refusal: JSON.parse(r.stdout) };
    },
    stopRuns: () => runs.forEach((r) => r.kill()),
  };
}

/** Whether a run is live on version v, asked as sync.sh asks: an exclusive lock on its marker is refused. */
function live(root: string, v: string) {
  const marker = join(root, v, ".ready");
  return (
    existsSync(marker) &&
    spawnSync("flock", ["-xn", marker, "true"]).status !== 0
  );
}

async function until(done: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("the first sync builds the root's commit as a Factory Version, marks it and points current at it", () => {
  const f = factory();
  const r = f.sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.current(), f.first);
  assert.ok(f.marked(f.first));
  assert.equal(
    f.git(join(f.root, f.first), "rev-parse", "--short=12", "HEAD"),
    f.first.slice("versions/".length),
  );
  assert.ok(f.calls().includes(`npm ci in ${f.first.slice(9)}`));
});

test("a sync with no new commit builds nothing", () => {
  const f = factory();
  assert.equal(f.sync().status, 0);
  f.clearCalls();
  const r = f.sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.current(), f.first);
  assert.deepEqual(
    f.calls().filter((c) => c.startsWith("npm")),
    [],
  );
});

test("a sync killed during the install leaves current alone, and the next sync rebuilds the version", async () => {
  const f = factory();
  assert.equal(f.sync().status, 0);
  const next = f.push();
  f.flag("hang", true);
  const killed = f.syncInBackground();
  const exited = new Promise((done) => killed.on("exit", done));
  try {
    await until(() => f.exists("installing"), "the install to start");
  } finally {
    process.kill(-killed.pid!, "SIGKILL");
  }
  await exited;
  assert.equal(f.current(), f.first);
  assert.ok(existsSync(join(f.root, next)) && !f.marked(next));

  f.flag("hang", false);
  const r = f.sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.current(), next);
  // The switch replaced the link: nothing followed the old current into its version folder.
  assert.ok(!existsSync(join(f.root, ".current.tmp")));
  assert.ok(!existsSync(join(f.root, f.first, ".current.tmp")));
  assert.ok(f.marked(next));
});

test("a second sync while one runs is refused", async () => {
  const f = factory();
  f.flag("hang", true);
  const first = f.syncInBackground();
  try {
    await until(() => f.exists("installing"), "the first sync's install");
    const r = f.sync();
    assert.equal(r.status, 1);
    assert.equal(
      r.stderr,
      "another sync is running (it holds versions/.sync.lock)\n",
    );
  } finally {
    process.kill(-first.pid!, "SIGKILL");
  }
});

test("a host without flock(1) fails the sync with the tool to install, not as a running sync", () => {
  const f = factory();
  // Every tool sync.sh calls before its lock, and no flock.
  const bin = mkdtempSync(join(tmpdir(), "no-flock-"));
  for (const tool of ["dirname", "uname", "mkdir"]) {
    const path = execFileSync("sh", ["-c", 'command -v "$1"', "sh", tool], {
      encoding: "utf8",
    }).trim();
    symlinkSync(path, join(bin, tool));
  }
  const r = spawnSync("/bin/sh", ["sync.sh"], {
    cwd: f.root,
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

test("a sync that can't fast-forward the root fails before it builds", () => {
  const f = factory();
  writeFileSync(join(f.root, "local"), "");
  f.git(f.root, "add", "local");
  f.git(f.root, "commit", "-q", "-m", "local");
  f.push();
  const r = f.sync();
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(join(f.root, "current")));
  assert.deepEqual(f.calls(), []);
});

test("the cap refuses a third Factory Version, naming the older one", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  assert.equal(f.sync().status, 0);
  await f.launch();
  await f.launch();
  const second = f.push();
  assert.equal(f.sync().status, 0);
  await f.launch();
  const third = f.push();
  const r = f.sync();
  assert.equal(r.status, 1);
  assert.equal(
    r.stderr,
    `two Factory Versions already have live runs, the older one ${f.first}; sync again when they end\n`,
  );
  assert.equal(f.current(), second);
  assert.ok(!existsSync(join(f.root, third)));
});

test("cleanup removes each idle old version with its images, and leaves one with a live run", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  const first = f.first;
  const sha = (v: string) => v.slice("versions/".length);
  assert.equal(f.sync().status, 0);
  const second = f.push();
  assert.equal(f.sync().status, 0);
  assert.ok(!existsSync(join(f.root, first)));
  assert.ok(
    f
      .calls()
      .includes(
        `docker rmi sandcastle:acme__w-${sha(first)} sandcastle-base:acme__w-${sha(first)}`,
      ),
    f.calls().join("\n"),
  );
  assert.doesNotMatch(
    f.git(f.root, "worktree", "list"),
    new RegExp(sha(first)),
  );

  const run = await f.launch();
  f.push();
  assert.equal(f.sync().status, 0);
  assert.ok(f.marked(second), "the live version keeps its marker");

  run.kill();
  await until(() => !live(f.root, second), "the run to end");
  f.flag("docker-fails", true);
  const failed = f.sync();
  assert.equal(failed.status, 0);
  assert.equal(
    failed.stderr,
    `warning: can't remove the images of ${second}; the next sync retries\n`,
  );
  assert.ok(existsSync(join(f.root, second)) && !f.marked(second));

  f.flag("docker-fails", false);
  assert.equal(f.sync().status, 0);
  assert.ok(!existsSync(join(f.root, second)));
});

/** A sync in the background, and its stderr so far. */
function backgroundSync(f: ReturnType<typeof factory>) {
  const sync = f.syncInBackground();
  let stderr = "";
  sync.stderr!.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((done) => sync.on("exit", done));
  return { sync, exited, stderr: () => stderr };
}

test("a sync to another State Version waits for the old runs, refuses new ones meanwhile, then switches", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  assert.equal(f.sync().status, 0);
  const run = await f.launch();
  const next = f.push(2);
  const s = backgroundSync(f);
  t.after(() => s.sync.kill("SIGKILL"));
  const waiting = `draining: waiting for the live runs on State Version 1 to end before ${next} (State Version 2) becomes current. New runs are refused until then; kill this sync to cancel\n`;
  await until(() => s.stderr() === waiting, "the sync to wait");

  assert.deepEqual(f.refusedLaunch(), {
    status: 1,
    refusal: {
      type: "result",
      outcome: "failed",
      reason:
        "the factory is updating: a sync waits for the live runs on State Version 1 to end; start this run again when the sync ends",
      retryable: true,
    },
  });
  assert.equal(f.current(), f.first);

  run.kill();
  assert.equal(await s.exited, 0, s.stderr());
  assert.equal(s.stderr(), waiting);
  assert.equal(f.current(), next);
  assert.ok(!existsSync(join(f.root, f.first)));
  await f.launch();
});

test("after the switch, the Drain holds until a Launcher still on the old version lets go, and that version goes", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  assert.equal(f.sync().status, 0);
  const run = await f.launch();
  const next = f.push(2);
  const s = backgroundSync(f);
  t.after(() => s.sync.kill("SIGKILL"));
  await until(() => s.stderr().startsWith("draining:"), "the sync to wait");
  // A Launcher that read the old current and holds its marker, not yet started its run.
  const launcher = spawn(
    "sh",
    [
      "-c",
      'exec 9<"$1/.ready"; flock -s 9; : > "$1/held"; while [ ! -e "$1/go" ]; do sleep 0.02; done',
      "sh",
      join(f.root, f.first),
    ],
    { stdio: "inherit" },
  );
  t.after(() => launcher.kill());
  await until(
    () => existsSync(join(f.root, f.first, "held")),
    "the Launcher to lock",
  );

  run.kill();
  await until(() => f.current() === next, "current to move");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.sync.exitCode, null, "the sync still holds the Drain");
  assert.equal(f.refusedLaunch().status, 1);

  writeFileSync(join(f.root, f.first, "go"), "");
  assert.equal(await s.exited, 0, s.stderr());
  assert.ok(!existsSync(join(f.root, f.first)));
});

test("killing a waiting sync ends the Drain: a new run starts on the old version", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  assert.equal(f.sync().status, 0);
  await f.launch();
  f.push(2);
  const s = backgroundSync(f);
  t.after(() => s.sync.kill("SIGKILL"));
  await until(() => s.stderr().startsWith("draining:"), "the sync to wait");
  // Only the sh process: its blocking flock child lives on and must not keep the Drain held.
  process.kill(s.sync.pid!, "SIGKILL");
  await s.exited;

  const run = await f.launch();
  assert.equal(f.current(), f.first);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(run.exitCode, null, "the run stays live");
});

test("a sync to the same State Version switches at once with a run live", async (t) => {
  const f = factory();
  t.after(f.stopRuns);
  assert.equal(f.sync().status, 0);
  const run = await f.launch();
  const next = f.push(1);
  const r = f.sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(f.current(), next);
  assert.ok(f.marked(f.first), "the live version stays");
  assert.equal(run.exitCode, null);
});
