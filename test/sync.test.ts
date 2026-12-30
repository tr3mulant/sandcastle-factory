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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A factory root: a real clone of a local bare origin, holding this checkout's sync.sh and
 * launcher.sh. npm and docker are stubs on PATH that append their calls to <dir>/calls. npm ci
 * installs a tsx that sleeps, so a run started through the Launcher stays live until killed.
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
mkdir -p node_modules/.bin && printf '#!/bin/sh\\nexec sleep 30\\n' > node_modules/.bin/tsx && chmod +x node_modules/.bin/tsx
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
  writeFileSync(join(work, ".gitignore"), "/versions/\n/current\n");
  let n = 0;
  /** A new commit on origin; returns its Factory Version's directory. */
  const push = () => {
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
    /** A run on current, through the Launcher; resolves once it holds its version's lock. */
    async launch() {
      const v = readlinkSync(join(root, "current"));
      const before = locks(root, v);
      const run = spawn("sh", ["launcher.sh"], { cwd: root, env });
      runs.push(run);
      await until(() => locks(root, v) > before, "the run to lock");
      return run;
    },
    stopRuns: () => runs.forEach((r) => r.kill()),
  };
}

/** The runs live on version v, counted as sync.sh's cap message counts them. */
function locks(root: string, v: string) {
  const marker = join(root, v, ".ready");
  if (!existsSync(marker)) return 0;
  const id = execFileSync("stat", ["-c", "%Hd:%Ld %i", marker], {
    encoding: "utf8",
  }).trim();
  return execFileSync("lslocks", ["-rn", "-o", "MAJ:MIN,INODE"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((l) => l === id).length;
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
  await until(() => f.exists("installing"), "the install to start");
  process.kill(-killed.pid!, "SIGKILL");
  await exited;
  assert.equal(f.current(), f.first);
  assert.ok(existsSync(join(f.root, next)) && !f.marked(next));

  f.flag("hang", false);
  const r = f.sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.current(), next);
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

test("the cap refuses a third Factory Version, naming the older one and its live runs", async (t) => {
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
    `two Factory Versions already have live runs: ${f.first} has 2; sync again when they end\n`,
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
  await until(() => locks(f.root, second) === 0, "the run to end");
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
