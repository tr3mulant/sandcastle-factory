// work() against real git and fake docker, devcontainer and Sandcastle sandbox: no daemon, network or tokens.
import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative } from "node:path";
import type {
  CreateSandboxOptions,
  Sandbox,
  SandboxRunOptions,
} from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import {
  emit,
  eventsTo,
  exitCode,
  logTo,
  LIMITS,
  type ResultEvent,
} from "../src/events.ts";
import {
  CREDENTIALS,
  type Deps,
  resultOf,
  StopError,
  work,
} from "../src/work.ts";
import { DEVCONTAINER_CLI } from "../src/dockerfile.ts";
import { DEFAULT_SIGNATURE } from "../src/target.ts";
import { sandcastleError } from "./sandcastle-error.ts";
import { assertProtocol } from "./protocol.ts";

// Records each call's arguments, stdin, build context and --config check under $FAKE_DIR, and the call in $FAKE_DIR/trace.
// FAKE_LINES=N prints N lines; FAKE_FAIL=N makes the first N calls of FAKE_FAIL_TOOL (default docker) fail; FAKE_HANG=1 makes every call hang.
const FAKE = `#!/bin/sh
d=$FAKE_DIR; n=$(basename "$0")
i=$(( $(cat "$d/$n.count" 2>/dev/null || echo 0) + 1 )); echo "$i" > "$d/$n.count"
printf '%s\\n' "$n $*" >> "$d/calls"
printf 'call %s\\n' "$n $*" >> "$d/trace"
cat > "$d/$n.$i.stdin"
if [ -n "\${FAKE_HANG:-}" ]; then exec sleep 30; fi
for a; do last=$a; done
if [ "$n" = docker ] && [ "$1" = build ] && [ -d "$last" ]; then (cd "$last" && find . -type f | sort) > "$d/$n.$i.context"; fi
prev=; for a; do if [ "$prev" = --config ]; then if [ -f "$a" ]; then echo yes; else echo no; fi > "$d/$n.$i.config"; fi; prev=$a; done
if [ -n "\${FAKE_LINES:-}" ]; then seq 1 "$FAKE_LINES" | sed 's/^/output line /'; fi
if [ "$n" = "\${FAKE_FAIL_TOOL:-docker}" ] && [ "$i" -le "\${FAKE_FAIL:-0}" ]; then echo "fake $n failed" >&2; exit 1; fi
exit 0
`;

/**
 * Records each call in $FAKE_DIR/gh-calls. Prints the PRs in $FAKE_DIR/prs/<--head branch> (default none);
 * the issue as the Claim Gate sees it from $FAKE_DIR/gate (default ready-for-agent, unassigned), through its --jq;
 * the issue's labels from $FAKE_DIR/issue (default agent:working) otherwise; the token's owner is $FAKE_GH_LOGIN (default "me").
 * Saves a comment to $FAKE_DIR/comment, but a claim comment to the timeline: $FAKE_DIR/timeline/<n>, one event each in order of n,
 * where a comment's n is its ID (from 101 up, in timeline/next); the timeline API prints them as one page, through its --jq.
 * FAKE_GH_FAIL=1 fails every call like no network; FAKE_GH_FAIL_CMD="issue edit" (or that in $FAKE_DIR/fail-cmd) fails just that one;
 * that in $FAKE_DIR/fail-once fails it once; a number in $FAKE_DIR/fail-edits fails that many "issue edit" calls, the first ones.
 * FAKE_GH_RENDEZVOUS=<dir> holds each Claim Gate read until two runs have reached theirs, so both pass it before either
 * claims; it fails the read after 10 s alone.
 */
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DIR/gh-calls"
printf 'call gh %s\\n' "$*" >> "$FAKE_DIR/trace"
if [ "$1 $2" = "$(cat "$FAKE_DIR/fail-once" 2>/dev/null)" ]; then rm "$FAKE_DIR/fail-once"; echo "fake gh failed" >&2; exit 1; fi
if [ "$1 $2" = "issue edit" ] && [ "$(cat "$FAKE_DIR/fail-edits" 2>/dev/null || echo 0)" -gt 0 ]; then echo $(( $(cat "$FAKE_DIR/fail-edits") - 1 )) > "$FAKE_DIR/fail-edits"; echo "fake gh failed" >&2; exit 1; fi
if [ -n "\${FAKE_GH_FAIL:-}" ] || [ "$1 $2" = "\${FAKE_GH_FAIL_CMD:-$(cat "$FAKE_DIR/fail-cmd" 2>/dev/null)}" ]; then echo "fake gh failed" >&2; exit 1; fi
prev=; jq=; for a; do if [ "$prev" = --jq ]; then jq=$a; fi; prev=$a; done
t=$FAKE_DIR/timeline
case "$1 $2" in
  "issue view")
    if [ -n "$jq" ] && [ -n "\${FAKE_GH_RENDEZVOUS:-}" ]; then
      touch "$FAKE_GH_RENDEZVOUS/$$"; i=0
      while [ "$(ls "$FAKE_GH_RENDEZVOUS" | wc -l)" -lt 2 ]; do
        i=$((i + 1)); if [ "$i" -gt 200 ]; then echo "fake gh: no other run at the Claim Gate" >&2; exit 1; fi; sleep 0.05
      done
    fi
    if [ -n "$jq" ]; then { cat "$FAKE_DIR/gate" 2>/dev/null || echo '{"labels":[{"name":"ready-for-agent"}],"assignees":[]}'; } | jq -r "$jq"; exit; fi
    cat "$FAKE_DIR/issue" 2>/dev/null || echo '{"labels":[{"name":"agent:working"}],"assignees":[{"login":"'"\${FAKE_GH_LOGIN:-me}"'"}]}'; exit 0;;
  "issue comment")
    body=$(cat)
    case "$body" in
      *"<!-- factory-claim "*)
        # Locked until exit, so two runs' comments get two IDs, and no comment shows before one with a lower ID.
        mkdir -p "$t"; exec 9>>"$t/next"; flock 9; n=$(cat "$t/next"); id=$(( \${n:-100} + 1 )); echo "$id" > "$t/next"
        printf '%s' "$body" | jq -Rsc --argjson id "$id" --arg login "\${FAKE_GH_LOGIN:-me}" '{event: "commented", id: $id, body: ., user: {login: $login}}' > "$t/$id";;
      *) printf '%s' "$body" > "$FAKE_DIR/comment";;
    esac; exit 0;;
  "api user") echo "\${FAKE_GH_LOGIN:-me}"; exit 0;;
  "api repos/"*/timeline) for n in $(ls "$t" 2>/dev/null | grep -v next | sort -n); do cat "$t/$n"; done | jq -rs "$jq"; exit;;
  "api -X") case "$4" in */comments/*) rm "$t/\${4##*/}";; esac; exit;;
  "issue edit"|"label create") exit 0;;
esac
prev=; for a; do if [ "$prev" = --head ]; then head=$a; fi; prev=$a; done
cat "$FAKE_DIR/prs/$head" 2>/dev/null || echo "[]"
`;

/** Records the call in `trace`, then runs the real `command`. Some local calls don't pass the run's env, so `trace` is fixed here. */
const passThrough = (command: string, trace: string) => `#!/bin/sh
printf 'call %s\\n' "$(basename "$0") $*" >> '${trace}'
exec '${execFileSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).trim()}' "$@"
`;

/** Where the agent sees its run dir. */
const RUN_MOUNT = "/home/agent/.factory-run";

// What Sandcastle's sandbox.run() returns, as far as work() reads it.
const RETURNED = {
  commits: [],
  completionSignal: "<promise>COMPLETE</promise>",
};

/** What each call on the fake Sandbox does; an unset one succeeds. exec resolves to the install's exit code. */
type Box = {
  create?: () => void;
  exec?: (signal: AbortSignal) => Promise<number>;
  run?: (options: SandboxRunOptions) => object | Promise<object>;
  close?: () => object;
};

const composerJson = JSON.stringify({ require: { php: "^8.4" } });

type Setup = { devcontainerCli?: boolean; env?: Record<string, string> };

// A Target Repo acme/widget-api with these files, a bare remote for it, and a factory root.
function setup(
  files: Record<string, string>,
  { devcontainerCli = true, env = {} }: Setup = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "work-"));
  const root = join(dir, "factory");
  const fake = join(dir, "fake");
  const bin = join(dir, "bin");
  const source = join(dir, "source");
  for (const d of [root, fake, bin, source]) mkdirSync(d);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), text);
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { stdio: "pipe" },
    );
  git("-C", source, "init", "-q", "-b", "main");
  git("-C", source, "add", "-A");
  git("-C", source, "commit", "-q", "-m", "fixture");
  git(
    "clone",
    "-q",
    "--bare",
    source,
    join(dir, "remotes/acme/widget-api.git"),
  );
  writeFileSync(join(bin, "docker"), FAKE, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  for (const command of ["git", "tail"])
    writeFileSync(
      join(bin, command),
      passThrough(command, join(fake, "trace")),
      { mode: 0o755 },
    );
  // Outside root: code loads from beside the code, so root holds only state.
  const cli = join(dir, "devcontainer");
  if (devcontainerCli) writeFileSync(cli, FAKE, { mode: 0o755 });
  // Each Sandbox call is recorded in the trace, where --events lines interleave with it.
  const trace = (call: string) =>
    appendFileSync(join(fake, "trace"), `call ${call}\n`);
  const box: Box = {};
  const created: CreateSandboxOptions[] = [];
  const execs: string[] = [];
  const runs: SandboxRunOptions[] = [];
  const providers: NonNullable<Parameters<typeof docker>[0]>[] = [];
  let closes = 0;
  const deps: Deps = {
    createSandbox: async (options) => {
      trace("createSandbox");
      created.push(options);
      box.create?.();
      return {
        branch: options.branch,
        exec: async (command: string, { signal }: { signal: AbortSignal }) => {
          trace("exec");
          execs.push(command);
          return {
            stdout: "",
            stderr: "",
            exitCode: box.exec ? await box.exec(signal) : 0,
          };
        },
        run: async (o: SandboxRunOptions) => {
          trace("run");
          runs.push(o);
          return box.run ? box.run(o) : RETURNED;
        },
        close: async () => {
          trace("close");
          closes++;
          return box.close?.() ?? {};
        },
      } as unknown as Sandbox;
    },
    // The real provider, so a mount whose host dir doesn't exist yet still fails.
    docker: (options) => {
      providers.push(options!);
      return docker(options);
    },
    gitBaseUrl: `file://${dir}/remotes`,
    root,
    devcontainerCli: cli,
    logs: join(root, ".logs"),
  };
  const fullEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DIR: fake,
    CLAUDE_CODE_OAUTH_TOKEN: "c",
    GH_TOKEN: "g",
    ...env,
  };
  const clone = join(root, ".repos/acme/widget-api");
  const lines: string[] = [];
  // As main does before a run's first event.
  logTo(deps.logs);
  const workOn = (issue: string, ...args: string[]) => {
    const go = () => work(["acme/widget-api", issue, ...args], fullEnv, deps);
    return deps.events ? asFrontendSees(go, lines, join(fake, "trace")) : go();
  };
  return {
    root,
    bin,
    clone,
    fake,
    box,
    created,
    execs,
    runs,
    closes: () => closes,
    deps,
    env: fullEnv,
    work: (...args: string[]) => workOn("7", ...args),
    workOn,

    /** The host dir the last sandbox got mounted as its run dir, where add-package records. */
    mounted: () =>
      providers.at(-1)?.mounts?.find((m) => m.sandboxPath === RUN_MOUNT)
        ?.hostPath ?? assert.fail("no run dir mounted"),

    /** Under --events, the stdout lines of the last run. */
    lines,
    calls: () => readFileSync(join(fake, "calls"), "utf8").trim().split("\n"),
    faked: (file: string) => readFileSync(join(fake, file), "utf8"),

    /** A human adds ready-for-agent again, as before any later run of a claimed issue: earlier claim comments stop counting. */
    relabel: () =>
      timeline(fake, { event: "labeled", label: { name: "ready-for-agent" } }),
  };
}

/** Appends `event` to the fake issue's timeline, at the next comment ID unless `id` is given. */
function timeline(fake: string, event: object, id?: number) {
  const t = join(fake, "timeline");
  mkdirSync(t, { recursive: true });
  const n =
    id ??
    Number(
      readFileSync(join(t, "next"), { encoding: "utf8", flag: "a+" }) || 100,
    ) + 1;
  if (id === undefined) writeFileSync(join(t, "next"), `${n}`);
  writeFileSync(join(t, `${n}`), JSON.stringify(event));
}

/**
 * Runs `go` as main does under --events: its events as JSON lines into `lines` and `trace`, then its result (a throw
 * included) emitted after it returns, and checks every line against the Frontend Protocol schema.
 */
async function asFrontendSees(
  go: () => Promise<ResultEvent>,
  lines: string[],
  trace: string,
) {
  lines.length = 0;
  eventsTo((line) => {
    lines.push(line);
    appendFileSync(trace, `${line}\n`);
  });
  try {
    const result = await resultOf(go());
    emit(result);
    assertProtocol(lines);
    return result;
  } finally {
    eventsTo();
  }
}

test("a run clones the Target Repo, builds its image and starts Sandcastle", async () => {
  const s = setup({ "composer.json": composerJson });
  await s.work();
  assert.ok(existsSync(join(s.clone, ".git")));
  assert.ok(
    readFileSync(join(s.clone, ".git/info/exclude"), "utf8")
      .split("\n")
      .includes(".sandcastle/"),
  );
  const dockerfile = s.faked("docker.1.stdin");
  assert.match(dockerfile, /^FROM php:8\.4-cli-trixie$/m);
  // The Factory Layer comes from beside the code: root has no src/.
  assert.ok(!existsSync(join(s.root, "src")));
  assert.ok(
    dockerfile.includes(
      readFileSync(
        new URL("../src/factory-layer.Dockerfile", import.meta.url),
        "utf8",
      ),
    ),
  );
  assert.match(
    s.calls()[0],
    /^docker build -t sandcastle:acme__widget-api-dev .* -f - .*\.overrides\/acme__widget-api$/,
  );
  assert.equal(s.runs.length, 1);
  const [created] = s.created;
  assert.equal(created.cwd, s.clone);
  assert.equal(created.branch, "agent/issue-7");
  assert.equal(created.baseBranch, "origin/HEAD");
  assert.equal(created.sandbox.name, "docker");
  // In the container's env, not the agent's: Sandcastle writes an agent's env into the docker exec command line, which any host user can read.
  assert.deepEqual(created.sandbox.env, {
    GH_TOKEN: "g",
    CLAUDE_CODE_OAUTH_TOKEN: "c",
  });
  const [options] = s.runs;
  assert.deepEqual(options.agent.env, {});
  assert.deepEqual(options.promptArgs, {
    ISSUE_NUMBER: "7",
    PACKAGES_ADDED: `${RUN_MOUNT}/packages-added`,
    INSTALL_FAILED: `${RUN_MOUNT}/install-failed`,
    SIGNATURE: DEFAULT_SIGNATURE,
  });
  assert.match(String(options.promptFile), /\/prompts\/work-issue\.md$/);
});

test("the prompt gets --signature verbatim, or the default with --events alone, in either mode", async () => {
  const md = "> [!NOTE]\n> 🤖 **Other agent** on duty";
  for (const events of [false, true]) {
    for (const [args, signature] of [
      [[], DEFAULT_SIGNATURE],
      [["--signature", md], md],
    ] as const) {
      const s = setup({ "composer.json": composerJson });
      s.deps.events = events;
      await logged(() => s.work(...args));
      assert.equal(
        s.runs[0]!.promptArgs?.SIGNATURE,
        signature,
        JSON.stringify({ events, args }),
      );
    }
  }
});

test("an empty --signature stops the run before the Claim Gate", async () => {
  const s = setup({ "composer.json": composerJson });
  await assert.rejects(
    s.work("--signature", " "),
    (e: Error) => e instanceof StopError && e.message.startsWith("usage: "),
  );
  assert.ok(
    !existsSync(join(s.fake, "gh-calls")) ||
      !/issue edit/.test(s.faked("gh-calls")),
  );
});

test("a second run fetches instead of cloning, and merges the agent's packages into the Package List", async () => {
  const s = setup({ "composer.json": composerJson });
  await s.work();
  s.relabel();
  // The dev's own line: the merge appends after it and never rewrites the file.
  const packages = join(s.root, ".overrides/acme__widget-api/packages");
  writeFileSync(packages, "git\n");
  s.box.run = () => {
    writeFileSync(join(s.mounted(), "packages-added"), "libpng-dev\n");
    return RETURNED;
  };
  await s.work();
  assert.equal(readFileSync(packages, "utf8"), "git\nlibpng-dev\n");
});

test("git uses the factory's token even when a credential helper is scoped to github.com", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  writeFileSync(
    join(home, ".gitconfig"),
    '[credential "https://github.com"]\n\thelper = "!f() { echo username=me; echo password=wrong; }; f"\n',
  );
  const out = execFileSync("git", [...CREDENTIALS, "credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      FACTORY_GH_TOKEN: "factory",
    },
  }).toString();
  assert.match(out, /^password=factory$/m);
});

test("B1: a lockfile over 1 MB is still read, so its install runs", async () => {
  const s = setup({
    "package.json": "{}",
    "package-lock.json": JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }),
  });
  await s.work();
  assert.match(s.execs.join("\n"), /'npm ci'/);
});

test("B1: a missing lockfile is still missing, so there's no install", async () => {
  const s = setup({ "package.json": "{}" });
  await s.work();
  assert.deepEqual(s.execs, []);
});

test("B1: a file over the 64 MiB cap stops the run and names the file", async () => {
  const s = setup({
    "composer.json": composerJson,
    "composer.lock": "x".repeat(64 * 1024 * 1024 + 1),
  });
  await assert.rejects(s.work(), /composer\.lock.*64 MiB/);
  assert.equal(s.runs.length, 0);
});

/** A log of `kind` for acme/widget-api in the factory's .logs/, stamped with a UTC second and ending `-<name>.log`. */
const logPath = (root: string, kind: "agents" | "builds", name: string) =>
  new RegExp(
    `^${join(root, ".logs", kind, "acme/widget-api")}/\\d{4}-\\d\\d-\\d\\dT\\d{6}Z-${name.replaceAll(".", "\\.")}\\.log$`,
  );

// 200 lines plus the fake's own failure line: the last 100 start at line 102.
const tail100 = [
  ...Array.from({ length: 99 }, (_, i) => `output line ${i + 102}`),
  "fake docker failed",
].join("\n");

test("B2: a build printing over 1 MB still passes", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_LINES: "150000" } },
  );
  await s.work();
  assert.equal(s.runs.length, 1);
});

// A run whose build fails twice: its failed result's reason and its console.error output.
async function failedBuild(s: ReturnType<typeof setup>, ...args: string[]) {
  let result: ResultEvent | undefined;
  const out = await logged(async () => (result = await s.work(...args)));
  assert.equal(result!.outcome, "failed");
  return {
    stop: result!.outcome === "failed" ? result!.reason : "",
    error: out.error.join("\n"),
  };
}

test("B2: a build that fails twice shows its last 100 lines, its log and the --fresh command", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_LINES: "200", FAKE_FAIL: "2" } },
  );
  const { stop, error } = await failedBuild(s);
  // Past the claim, so the issue is handed back; the comment carries the build's reason.
  assert.equal(
    stop,
    "run failed after claiming. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  );
  assert.match(
    s.faked("comment"),
    /image build failed twice for sandcastle:acme__widget-api-dev/,
  );
  assert.ok(error.startsWith(`${tail100}\n`), error.slice(0, 300));
  const log = error.match(/Full output: (\S+)$/m)?.[1] ?? "";
  assert.match(
    log,
    logPath(s.root, "builds", "7-build-sandcastle-acme__widget-api-dev"),
  );
  assert.ok(error.includes("npm run work -- acme/widget-api 7 --fresh"), error);
  assert.match(readFileSync(log, "utf8"), /^output line 1$/m);
  assert.equal(s.runs.length, 0);
});

test("B2: a build that fails once and then passes carries on", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_FAIL: "1" } },
  );
  await s.work();
  assert.equal(s.calls().length, 2);
  assert.equal(s.runs.length, 1);
});

const devcontainerJson = JSON.stringify({
  build: { dockerfile: "Dockerfile" },
});

test("S1: the devcontainer workspace includes export-ignored files", async () => {
  const s = setup({
    ".gitattributes": "/.devcontainer export-ignore\n",
    ".devcontainer/devcontainer.json": devcontainerJson,
    ".devcontainer/Dockerfile": "FROM debian:trixie\n",
  });
  await s.work();
  assert.match(s.calls()[0], /^devcontainer build /);
  assert.equal(s.faked("devcontainer.1.config"), "yes\n");
  assert.equal(
    execFileSync("git", ["-C", s.clone, "status", "--porcelain"]).toString(),
    "",
    "the clone's index and tree are untouched",
  );
});

test("M2: the run dir mounted into the sandbox is outside the image build context", async () => {
  const s = setup({ "composer.json": composerJson });
  await logged(() => s.work());
  const mounted = s.mounted();
  const context = s.calls()[0].split(" ").at(-1)!;
  assert.match(s.calls()[0], /^docker build /);
  const inside = relative(context, mounted);
  assert.ok(
    inside.startsWith("..") || isAbsolute(inside),
    `${mounted} is in ${context}`,
  );
});

/**
 * While run A's agent works on #7, with a recorded package and a file of its own in its run dir, run B starts on
 * `issue` in the same factory checkout and ends. Returns what B did, A's run dir as A's agent sees it after B, and
 * the Package List once A ends.
 */
async function overlap(issue: string) {
  const s = setup({ "composer.json": composerJson });
  openPr(s, "agent/issue-7");
  openPr(s, "agent/issue-8");
  let b: ResultEvent | Error | undefined;
  let after: { files: string[]; record: string } | undefined;
  let agents = 0;
  s.box.run = async () => {
    if (agents++) return RETURNED; // B's agent.
    const dir = s.mounted();
    writeFileSync(join(dir, "packages-added"), "libpng-dev\n");
    writeFileSync(join(dir, "scratch"), "x");
    // The fake has one timeline for every issue: a fresh ready-for-agent stands in for #8's own, so A's claim doesn't count there.
    if (issue !== "7") s.relabel();
    b = await s.workOn(issue).catch((e: Error) => e);
    after = {
      files: readdirSync(dir).sort(),
      record: readFileSync(join(dir, "packages-added"), "utf8"),
    };
    return RETURNED;
  };
  let a: ResultEvent | undefined;
  await logged(async () => (a = await s.work()));
  return {
    a: a!,
    b: b!,
    bRan: agents === 2,
    after: after!,
    packages: readFileSync(
      join(s.root, ".overrides/acme__widget-api/packages"),
      "utf8",
    ),
  };
}

/** An open PR from `branch` of acme/widget-api, so a run on it ends pr_opened. */
function openPr(s: ReturnType<typeof setup>, branch: string) {
  mkdirSync(dirname(join(s.fake, "prs", branch)), { recursive: true });
  writeFileSync(
    join(s.fake, "prs", branch),
    JSON.stringify([
      {
        number: 12,
        state: "OPEN",
        url: "https://github.com/acme/widget-api/pull/12",
        headRepositoryOwner: { login: "acme" },
      },
    ]),
  );
}

test("a run on another issue of the same repo leaves a live run's dir alone", async () => {
  const r = await overlap("8");
  assert.ok(r.bRan, "B ran its agent");
  assert.equal(r.b instanceof Error ? r.b.stack : r.b.outcome, "pr_opened");
  assert.deepEqual(r.after, {
    files: ["packages-added", "scratch"],
    record: "libpng-dev\n",
  });
  assert.equal(r.a.outcome, "pr_opened");
  assert.equal(r.packages, "libpng-dev\n");
});

test("a run on the same issue that loses the claim leaves the live run's dir alone", async () => {
  const r = await overlap("7");
  assert.ok(r.b instanceof StopError && r.b.message === "claim refused");
  assert.ok(!r.bRan, "B never ran its agent");
  assert.deepEqual(r.after, {
    files: ["packages-added", "scratch"],
    record: "libpng-dev\n",
  });
  assert.equal(r.a.outcome, "pr_opened");
  assert.equal(r.packages, "libpng-dev\n");
});

/**
 * A child process's script that runs work() as main does under --events, on `deps` but with a fake Sandcastle as in
 * setup(): its agent records `pkg` in its run dir and writes its agent log, as Sandcastle would.
 */
const runAlone = (
  deps: Pick<Deps, "root" | "gitBaseUrl" | "devcontainerCli" | "logs">,
  issue: string,
  pkg: string,
) => `
const src = (file) => import(new URL(file, ${JSON.stringify(new URL("../src/", import.meta.url).href)}));
const { emit, exitCode, jsonEvents, logTo } = await src("events.ts");
const { resultOf, work } = await src("work.ts");
const { docker } = await import(${JSON.stringify(import.meta.resolve("@ai-hero/sandcastle/sandboxes/docker"))});
const { mkdirSync, writeFileSync } = await import("node:fs");
const { dirname, join } = await import("node:path");
const deps = ${JSON.stringify(deps)};
let runDir;
logTo(deps.logs);
jsonEvents();
const result = await resultOf(work(["acme/widget-api", ${JSON.stringify(issue)}], process.env, {
  ...deps,
  events: true,
  docker: (options) => {
    runDir = options.mounts.find((m) => m.sandboxPath === ${JSON.stringify(RUN_MOUNT)}).hostPath;
    return docker(options);
  },
  createSandbox: async ({ branch }) => ({
    branch,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    run: async ({ logging }) => {
      writeFileSync(join(runDir, "packages-added"), ${JSON.stringify(`${pkg}\n`)});
      mkdirSync(dirname(logging.path), { recursive: true });
      writeFileSync(logging.path, "");
      return { ...${JSON.stringify(RETURNED)}, logFilePath: logging.path };
    },
    close: async () => ({}),
  }),
}));
emit(result);
process.exitCode = exitCode(result);
`;

/**
 * Two --events runs on `issues` of acme/widget-api, each its own process as in production, started at the same
 * moment in one factory root. Each has its own fake gh, but one timeline when both are on one issue, and both pass
 * the Claim Gate before either claims. Returns the root, and per run its issue, package, stdout events and exit code.
 */
async function together(issues: [string, string]) {
  const fakes = issues.map(() => setup({ "composer.json": composerJson }));
  const { root, deps } = fakes[0];
  if (issues[0] === issues[1]) {
    mkdirSync(join(fakes[0].fake, "timeline"));
    symlinkSync(
      join(fakes[0].fake, "timeline"),
      join(fakes[1].fake, "timeline"),
    );
  }
  const gate = join(dirname(root), "gate");
  mkdirSync(gate);
  const runs = await Promise.all(
    fakes.map(async (s, i) => {
      const [issue, pkg] = [issues[i], ["libpng-dev", "libzip-dev"][i]];
      openPr(s, `agent/issue-${issue}`);
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", runAlone(deps, issue, pkg)],
        {
          env: { ...s.env, FAKE_GH_RENDEZVOUS: gate },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
      const [code] = await once(child, "close");
      return {
        issue,
        pkg,
        events: assertProtocol(out.trimEnd().split("\n")),
        code,
      };
    }),
  );
  return { root, runs };
}

/** The events of `type` in `events`, without their timestamps. */
const ofType = (events: Record<string, unknown>[], type: string) =>
  events.filter((e) => e.type === type).map(({ ts: _ts, ...e }) => e);

test("two runs started at the same moment on two issues of one repo each claim theirs, open their own PR and log apart, and both their packages reach the Package List", async () => {
  const { root, runs } = await together(["7", "8"]);
  const builds = join(root, ".logs/builds/acme/widget-api");
  for (const { issue, pkg, events, code } of runs) {
    const result = events.at(-1);
    assert.match(
      result.log,
      logPath(root, "agents", `${issue}-claude-code-claude-opus-5-5`),
    );
    assert.ok(existsSync(result.log), result.log);
    assert.deepEqual(ofType(events, "result"), [
      {
        type: "result",
        outcome: "pr_opened",
        branch: `agent/issue-${issue}`,
        commits: 0,
        pr: "https://github.com/acme/widget-api/pull/12",
        log: result.log,
      },
    ]);
    assert.equal(code, 0);
    assert.deepEqual(ofType(events, "claim"), [
      { type: "claim", issue, claimed: true },
    ]);
    assert.deepEqual(
      ofType(events, "message").filter((e) =>
        String(e.text).startsWith("added to"),
      ),
      [
        {
          type: "message",
          level: "info",
          text: `added to Package List: ${pkg}`,
        },
      ],
    );
    assert.equal(
      readdirSync(builds).filter((f) =>
        logPath(
          root,
          "builds",
          `${issue}-build-sandcastle-acme__widget-api-dev`,
        ).test(join(builds, f)),
      ).length,
      1,
    );
  }
  assert.deepEqual(
    readFileSync(join(root, ".overrides/acme__widget-api/packages"), "utf8")
      .split(/(?<=\n)/)
      .sort(),
    ["libpng-dev\n", "libzip-dev\n"],
  );
  assert.deepEqual(readdirSync(join(root, ".runs/acme__widget-api")), []);
});

test("of two runs started at the same moment on one issue, one claims and opens its PR, and the other is refused and deletes its claim comment", async () => {
  const { root, runs } = await together(["7", "7"]);
  const won = runs.filter((r) => r.code === 0);
  const lost = runs.filter((r) => r.code !== 0);
  const results = JSON.stringify(runs.map((r) => r.events.at(-1)));
  assert.equal(won.length, 1, results);
  assert.equal(lost.length, 1, results);
  assert.deepEqual(ofType(won[0].events, "claim"), [
    { type: "claim", issue: "7", claimed: true },
  ]);
  assert.equal(won[0].events.at(-1).outcome, "pr_opened");
  assert.deepEqual(ofType(lost[0].events, "claim"), [
    {
      type: "claim",
      issue: "7",
      claimed: false,
      reason: "another run claimed #7 first (claim comment 101 by me)",
    },
  ]);
  assert.deepEqual(ofType(lost[0].events, "result"), [
    { type: "result", outcome: "failed", reason: "claim refused" },
  ]);
  assert.equal(lost[0].code, 1);
  assert.deepEqual(readdirSync(join(dirname(root), "fake/timeline")).sort(), [
    "101",
    "next",
  ]);
  assert.equal(
    readFileSync(join(root, ".overrides/acme__widget-api/packages"), "utf8"),
    `${won[0].pkg}\n`,
  );
});

test("a run removes its run dir when it ends, whether its agent opened a PR or failed", async () => {
  for (const fails of [false, true]) {
    const s = setup({ "composer.json": composerJson });
    openPr(s, "agent/issue-7");
    let dir = "";
    s.box.run = () => {
      dir = s.mounted();
      writeFileSync(join(dir, "packages-added"), "libpng-dev\n");
      if (fails) throw new Error("agent crashed");
      return RETURNED;
    };
    let result: ResultEvent | undefined;
    await logged(async () => (result = await s.work()));
    assert.equal(result!.outcome, fails ? "failed" : "pr_opened");
    assert.ok(dir && !existsSync(dir), `${dir} is left behind`);
    assert.equal(
      readFileSync(
        join(s.root, ".overrides/acme__widget-api/packages"),
        "utf8",
      ),
      "libpng-dev\n",
      "merged before the dir went",
    );
  }
});

test("a run dir that can't be removed only warns: the run keeps its outcome", async () => {
  const s = setup({ "composer.json": composerJson });
  openPr(s, "agent/issue-7");
  let locked = "";
  s.box.run = () => {
    // rmSync can't read a mode-000 dir, so it throws EACCES.
    locked = join(s.mounted(), "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o000);
    return RETURNED;
  };
  let result: ResultEvent | undefined;
  try {
    const out = await logged(async () => (result = await s.work()));
    assert.equal(result!.outcome, "pr_opened");
    assert.ok(
      out.error.some((line) => line.includes("can't remove")),
      out.error.join("\n"),
    );
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("M3: a build that fails twice with a Package List names the list to edit", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_FAIL: "2" } },
  );
  mkdirSync(join(s.root, ".overrides/acme__widget-api"), { recursive: true });
  writeFileSync(
    join(s.root, ".overrides/acme__widget-api/packages"),
    "no-such-package\n",
  );
  const { error } = await failedBuild(s);
  assert.ok(
    error.includes(
      `If the failure is in the Package List layer, edit ${join(s.root, ".overrides/acme__widget-api/packages")}`,
    ),
    error,
  );
});

test("M3: without a Package List, a failed build doesn't mention one", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_FAIL: "2" } },
  );
  const { error } = await failedBuild(s);
  assert.ok(!error.includes("Package List"), error);
});

test("the default devcontainer CLI is this checkout's, from npm ci", () => {
  assert.equal(
    DEVCONTAINER_CLI,
    fileURLToPath(
      new URL("../node_modules/.bin/devcontainer", import.meta.url),
    ),
  );
  assert.ok(existsSync(DEVCONTAINER_CLI));
});

test("M4: a devcontainer base with no devcontainer CLI installed stops with npm ci", async () => {
  const s = setup(
    { ".devcontainer/devcontainer.json": devcontainerJson },
    { devcontainerCli: false },
  );
  await assert.rejects(s.work(), /\/devcontainer is missing: run `npm ci`/);
  assert.ok(
    !existsSync(join(dirname(s.root), "fake/calls")),
    "nothing was built",
  );
});

test("P2: a failed devcontainer build names the devcontainer's image", async () => {
  const s = setup(
    { ".devcontainer/devcontainer.json": devcontainerJson },
    { env: { FAKE_FAIL: "2", FAKE_FAIL_TOOL: "devcontainer" } },
  );
  assert.match(
    (await failedBuild(s)).error,
    /image build failed twice for sandcastle-base:acme__widget-api-dev\./,
  );
});

// The run's console.error lines while work() runs, with the sandbox failing to start or the agent failing.
async function failedRun(at: "create" | "run") {
  const s = setup({ "composer.json": composerJson });
  s.box[at] = () => {
    throw new Error("failed");
  };
  const error = mock.method(console, "error", () => {});
  try {
    assert.equal((await s.work()).outcome, "failed");
    return error.mock.calls.map((c) => String(c.arguments[0])).join("\n");
  } finally {
    error.mock.restore();
  }
}

test("P2: the --fresh hint shows when the sandbox never started", async () => {
  assert.match(
    await failedRun("create"),
    /The sandbox didn't start\. If the error above is about the image, rebuild it from scratch:\n  npm run work -- acme\/widget-api 7 --fresh/,
  );
});

test("P2: no --fresh hint when the sandbox started and the run failed later", async () => {
  assert.doesNotMatch(await failedRun("run"), /--fresh/);
});

test("P3: --fresh pulls an image-only devcontainer's image before building it", async () => {
  const s = setup({
    ".devcontainer/devcontainer.json": JSON.stringify({
      image: "debian:trixie",
    }),
  });
  await s.work("--fresh");
  const calls = s.calls();
  assert.equal(calls[0], "docker pull debian:trixie");
  assert.match(calls[1], /^devcontainer build .*--no-cache/);
});

test("P3: a pull that fails twice says pull, not build, and no --fresh hint", async () => {
  const s = setup(
    {
      ".devcontainer/devcontainer.json": JSON.stringify({
        image: "debian:trixie",
      }),
    },
    { env: { FAKE_FAIL: "2" } },
  );
  const { error } = await failedBuild(s, "--fresh");
  assert.match(
    error.match(
      /image pull failed twice for debian:trixie\. Full output: (\S+)$/m,
    )?.[1] ?? error,
    logPath(s.root, "builds", "7-pull-debian-trixie"),
  );
  assert.doesNotMatch(error, /--fresh/);
});

test("the devcontainer checkout skips the LFS smudge filter, which would use the user's credentials", async () => {
  // A fake git-lfs as a smudge filter, recording whether git-lfs would have skipped smudging.
  const s = setup(
    {
      ".devcontainer/devcontainer.json": devcontainerJson,
      ".gitattributes": "big.bin filter=fake\n",
      "big.bin": "pointer\n",
    },
    {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "filter.fake.smudge",
        GIT_CONFIG_VALUE_0: "git-lfs smudge",
      },
    },
  );
  const fake = join(dirname(s.root), "fake");
  writeFileSync(
    join(dirname(s.root), "bin/git-lfs"),
    `#!/bin/sh\necho "\${GIT_LFS_SKIP_SMUDGE:-unset}" >> "${fake}/lfs"\ncat\n`,
    { mode: 0o755 },
  );
  await s.work();
  assert.equal(
    readFileSync(join(fake, "lfs"), "utf8").trim().split("\n").at(-1),
    "1",
  );
});

// A clone that already has these local agent/* branches, each with these PRs (newest first).
// A PR's head is in acme/widget-api itself unless it names another owner, and is the branch's tip.
async function withBranches(
  prs: Record<string, object[]>,
  env: Record<string, string> = {},
) {
  const s = setup({ "composer.json": composerJson }, { env });
  await s.work(); // clones; no agent/* branches yet, so no PR lookups
  s.relabel();
  for (const [branch, list] of Object.entries(prs)) {
    execFileSync("git", ["-C", s.clone, "branch", branch, "origin/HEAD"]);
    const headRefOid = execFileSync(
      "git",
      ["-C", s.clone, "rev-parse", branch],
      { encoding: "utf8" },
    ).trim();
    mkdirSync(dirname(join(s.fake, "prs", branch)), { recursive: true });
    writeFileSync(
      join(s.fake, "prs", branch),
      JSON.stringify(
        list.map((pr) => ({
          headRepositoryOwner: { login: "acme" },
          headRefOid,
          ...pr,
        })),
      ),
    );
  }
  const branches = () =>
    execFileSync(
      "git",
      [
        "-C",
        s.clone,
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads/",
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n");
  return { ...s, branches };
}

// work()'s console output, by stream.
async function logged(run: () => Promise<unknown>) {
  const log = mock.method(console, "log", () => {});
  const error = mock.method(console, "error", () => {});
  try {
    await run();
    const lines = (m: typeof log) =>
      m.mock.calls.map((c) => String(c.arguments[0]));
    return { log: lines(log), error: lines(error) };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

test("a run deletes local agent/* branches whose newest PR is merged or closed, and only those", async () => {
  const s = await withBranches({
    "agent/issue-1": [{ number: 11, state: "MERGED" }],
    "agent/issue-7": [
      { number: 17, state: "CLOSED" },
      { number: 12, state: "MERGED" },
    ],
    "agent/issue-3": [
      { number: 13, state: "OPEN" },
      { number: 10, state: "CLOSED" },
    ],
    "agent/issue-4": [],
    "feature/x": [{ number: 15, state: "MERGED" }],
  });
  let atRun: string[] = [];
  s.box.run = () => {
    atRun = s.branches();
    return RETURNED;
  };
  const out = await logged(() => s.work());
  // The run's own issue 7 starts fresh from origin/HEAD: its closed branch is gone before Sandcastle runs.
  assert.deepEqual(atRun, [
    "agent/issue-3",
    "agent/issue-4",
    "feature/x",
    "main",
  ]);
  assert.deepEqual(
    out.log.filter((l) => l.startsWith("pruned")),
    [
      "pruned agent/issue-1 (PR #11 merged)",
      "pruned agent/issue-7 (PR #17 closed)",
    ],
  );
});

test("a finished agent/* branch checked out in a worktree is kept, silently", async () => {
  const s = await withBranches({
    "agent/issue-1": [{ number: 11, state: "MERGED" }],
  });
  execFileSync("git", [
    "-C",
    s.clone,
    "worktree",
    "add",
    "-q",
    ".sandcastle/worktrees/w",
    "agent/issue-1",
  ]);
  const out = await logged(() => s.work());
  assert.ok(s.branches().includes("agent/issue-1"));
  assert.deepEqual(
    [...out.log, ...out.error].filter((l) => l.includes("agent/issue-1")),
    [],
  );
});

test("a failed PR lookup warns and the run carries on", async () => {
  const s = await withBranches(
    { "agent/issue-1": [{ number: 11, state: "MERGED" }] },
    { FAKE_GH_FAIL_CMD: "pr list" },
  );
  const out = await logged(() => s.work());
  assert.equal(s.runs.length, 2);
  assert.ok(s.branches().includes("agent/issue-1"));
  assert.match(out.error.join("\n"), /can't look up the PR for agent\/issue-1/);
});

test("a closed PR from a fork with the same branch name doesn't count as the branch's PR", async () => {
  const fork = { headRepositoryOwner: { login: "stranger" } };
  const s = await withBranches({
    "agent/issue-1": [{ number: 21, state: "CLOSED", ...fork }],
    "agent/issue-2": [
      { number: 22, state: "CLOSED", ...fork },
      { number: 20, state: "OPEN" },
    ],
    // A deleted fork has no owner; it's skipped like any other fork.
    "agent/issue-5": [
      { number: 25, state: "OPEN", headRepositoryOwner: null },
      { number: 24, state: "MERGED" },
    ],
  });
  await logged(() => s.work());
  assert.ok(s.branches().includes("agent/issue-1"));
  assert.ok(s.branches().includes("agent/issue-2"));
  assert.ok(!s.branches().includes("agent/issue-5"));
});

test("a finished agent/* branch with commits its PR never got is kept", async () => {
  const s = await withBranches({
    "agent/issue-1": [{ number: 11, state: "CLOSED" }],
  });
  // A run that committed but was blocked, so never pushed.
  const tip = execFileSync(
    "git",
    [
      "-C",
      s.clone,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit-tree",
      "-p",
      "agent/issue-1",
      "-m",
      "unpushed",
      "agent/issue-1^{tree}",
    ],
    { encoding: "utf8" },
  ).trim();
  execFileSync("git", ["-C", s.clone, "branch", "-f", "agent/issue-1", tip]);
  const out = await logged(() => s.work());
  assert.ok(s.branches().includes("agent/issue-1"));
  assert.deepEqual(
    [...out.log, ...out.error].filter((l) => l.includes("agent/issue-1")),
    [],
  );
});

/** The Step names in --events lines, in order. */
const steps = (lines: string[]) =>
  lines
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "step")
    .map((e) => e.name);

const LIMIT =
  "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)";

type Failed = {
  message?: string;
  tag?: string;
  at?: "create" | "run";
  commits?: number;
  issue?: object;
  prs?: object[];
  preserved?: boolean;
  breakClone?: boolean;
  ghFail?: string;
  events?: boolean;
  args?: string[];
};

/**
 * A claimed run whose agent makes `commits` commits on agent/issue-7 (unpushed) and then fails with `tag`, in the sandbox
 * call `at` (default run). `preserved`: closing the sandbox kept its worktree. `prs`: the branch's PRs; `breakClone`: the clone is gone by the hand-back, so git can't count;
 * `issue`: the issue as the agent left it; `ghFail`: the gh command that fails after the claim;
 * `events`: --events mode; `args`: extra flags for the run. Returns the failed result, its reason, exit code and resetsAt, the
 * console.error lines, the gh calls after the claim and the comment posted.
 */
async function runFailed({
  message = LIMIT,
  tag = "AgentError",
  at = "run",
  commits = 0,
  issue,
  prs,
  preserved,
  breakClone,
  ghFail,
  events,
  args = [],
}: Failed = {}) {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = events;
  let claimCalls = 0;
  if (prs) {
    mkdirSync(join(s.fake, "prs/agent"), { recursive: true });
    writeFileSync(
      join(s.fake, "prs/agent/issue-7"),
      JSON.stringify(
        prs.map((pr) => ({ headRepositoryOwner: { login: "acme" }, ...pr })),
      ),
    );
  }
  if (preserved)
    s.box.close = () => ({ preservedWorktreePath: "/host/worktree" });
  s.box[at] = () => {
    claimCalls = s.faked("gh-calls").trim().split("\n").length;
    if (issue) writeFileSync(join(s.fake, "issue"), JSON.stringify(issue));
    if (ghFail) writeFileSync(join(s.fake, "fail-cmd"), ghFail);
    // What Sandcastle's branch strategy and the agent leave behind in the host clone.
    execFileSync("git", [
      "-C",
      s.clone,
      "branch",
      "agent/issue-7",
      "origin/HEAD",
    ]);
    for (let i = 0; i < commits; i++) {
      const tip = execFileSync(
        "git",
        [
          "-C",
          s.clone,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit-tree",
          "-p",
          "agent/issue-7",
          "-m",
          `work ${i}`,
          "agent/issue-7^{tree}",
        ],
        { encoding: "utf8" },
      ).trim();
      execFileSync("git", [
        "-C",
        s.clone,
        "branch",
        "-f",
        "agent/issue-7",
        tip,
      ]);
    }
    if (breakClone) rmSync(join(s.clone, ".git"), { recursive: true });
    throw sandcastleError(tag, message);
  };
  let result: ResultEvent | undefined;
  const out = await logged(async () => (result = await s.work(...args)));
  assert.equal(result!.outcome, "failed");
  const failed = result as Extract<ResultEvent, { outcome: "failed" }>;
  const ghCalls = s.faked("gh-calls").trim().split("\n").slice(claimCalls);
  const comment = existsSync(join(s.fake, "comment"))
    ? s.faked("comment")
    : undefined;
  return {
    stop: failed.reason,
    exitCode: exitCode(failed),
    resetsAt: failed.resetsAt,
    result,
    error: out.error.join("\n"),
    ghCalls,
    comment,
    closes: s.closes(),
    lines: [...s.lines],
  };
}

test("a usage limit hands the issue back, comments, and stops with a short message", async () => {
  const r = await runFailed({ commits: 1 });
  assert.equal(
    r.stop,
    "usage limit hit, resets 7am (UTC). #7 handed back; 1 unpushed commit on agent/issue-7. Rerun after reset: npm run work -- acme/widget-api 7",
  );
  // Unassigned and ready-for-agent without agent:working is exactly what the Claim Gate lets through.
  assert.ok(
    r.ghCalls.includes(
      "issue edit 7 --repo acme/widget-api --remove-assignee @me --remove-label agent:working --add-label ready-for-agent",
    ),
    r.ghCalls.join("\n"),
  );
  assert.ok(
    r.comment!.startsWith(`${DEFAULT_SIGNATURE}\n\n## Agent run failed\n`),
    r.comment,
  );
  assert.match(r.comment!, /You've hit your 5-hour limit/);
  assert.match(r.comment!, /^Usage limit resets 7am \(UTC\)\.$/m);
  assert.match(
    r.comment!,
    /^#7 handed back; 1 unpushed commit on agent\/issue-7\. The next run continues from them\.$/m,
  );
  assert.match(r.comment!, /npm run work -- acme\/widget-api 7/);
  assert.doesNotMatch(r.error, /--fresh/);
});

test("the hand-back comment starts with --signature when one is given", async () => {
  const md = "> [!NOTE]\n> 🤖 **Other agent** on duty";
  const r = await runFailed({ args: ["--signature", md] });
  assert.ok(r.comment!.startsWith(`${md}\n\n## Agent run failed\n`), r.comment);
});

test("any other agent failure stops with its reason and the same hand-back, and no commits says so", async () => {
  const r = await runFailed({
    message: "claude-code exited with code 1:\nAPI Error: 500",
  });
  assert.equal(
    r.stop,
    "agent run failed. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  );
  assert.match(r.comment!, /API Error: 500/);
  assert.match(
    r.comment!,
    /^#7 handed back; no unpushed commits on agent\/issue-7\.$/m,
  );
  assert.doesNotMatch(r.comment!, /Usage limit/);
});

test("an issue the agent already moved to ready-for-human keeps its labels and assignee, and still gets the comment", async () => {
  const r = await runFailed({
    tag: "AgentIdleTimeoutError",
    message: "idle",
    issue: { labels: [{ name: "ready-for-human" }] },
  });
  assert.deepEqual(
    r.ghCalls.filter((c) => c.startsWith("issue edit")),
    [],
  );
  assert.match(r.stop, /#7 left as is \(no agent:working label\)/);
  assert.match(r.comment!, /^## Agent run failed$/m);
  // The Claim Gate refuses it, so no rerun advice.
  assert.doesNotMatch(r.stop + r.comment!, /Rerun/);
});

test("a failed hand-back still shows the agent's failure and says to reset the issue by hand", async () => {
  const r = await runFailed({ ghFail: "issue edit" });
  assert.match(
    r.stop,
    /^usage limit hit, resets 7am \(UTC\)\. Handing #7 back failed: .*fake gh failed/s,
  );
  assert.match(
    r.stop,
    /Reset it by hand: unassign it, remove agent:working, add ready-for-agent\. Rerun after reset: npm run work -- acme\/widget-api 7$/,
  );
});

test("a usage limit stops with exit code 75 and the reset's timestamp", async () => {
  const r = await runFailed();
  assert.equal(r.exitCode, 75);
  assert.match(r.resetsAt!, /^\d{4}-\d{2}-\d{2}T07:00:00Z$/);
});

test("any other agent failure stops with exit code 1 and no reset", async () => {
  const r = await runFailed({
    message: "claude-code exited with code 1:\nAPI Error: 500",
  });
  assert.equal(r.exitCode, 1);
  assert.equal(r.resetsAt, undefined);
});

test("a usage limit exits 75 however the hand-back went", async () => {
  for (const options of [
    { ghFail: "issue edit" },
    { ghFail: "issue comment" },
    { prs: [{ number: 12, state: "OPEN" }] },
  ]) {
    assert.equal(
      (await runFailed(options)).exitCode,
      75,
      JSON.stringify(options),
    );
  }
});

test("a usage limit whose reset doesn't convert still exits 75, without a timestamp", async () => {
  const r = await runFailed({
    message:
      "claude-code exited with code 1:\nYou've hit your limit · resets Dec 6, 7am (UTC)",
  });
  assert.equal(r.exitCode, 75);
  assert.equal(r.resetsAt, undefined);
});

/** A run the Claim Gate stops: its StopError message, console lines, gh calls and whether anything was built or run. */
async function refused(
  gate: object | undefined,
  s = setup({ "composer.json": composerJson }),
) {
  if (gate) writeFileSync(join(s.fake, "gate"), JSON.stringify(gate));
  let stop = "";
  const out = await logged(() =>
    s.work().then(
      () => assert.fail("work() should stop"),
      (e: Error) => {
        assert.ok(e instanceof StopError, e.stack);
        stop = e.message;
      },
    ),
  );
  return {
    stop,
    out,
    ghCalls: s.faked("gh-calls").trim().split("\n"),
    built: existsSync(join(s.fake, "calls")),
    ran: s.runs.length > 0,
  };
}

test("--events: a gate refusal is the version, the refused claim, then a failed result", async () => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  writeFileSync(
    join(s.fake, "gate"),
    JSON.stringify({ labels: [], assignees: [] }),
  );
  const result = await s.work();
  assert.deepEqual(result, {
    type: "result",
    outcome: "failed",
    reason: "claim refused",
  });
  const events = s.lines
    .map((l) => JSON.parse(l))
    .filter((e) => e.type !== "message" && e.type !== "lease");
  assert.deepEqual(
    events.map((e) => e.type),
    ["version", "claim", "result"],
  );
  assert.equal(events[1].claimed, false);
});

test("a gate refusal prints why, stops with claim refused, and builds nothing", async () => {
  const r = await refused({
    labels: [{ name: "ready-for-agent" }],
    assignees: [{ login: "someone" }],
  });
  assert.equal(r.stop, "claim refused");
  assert.ok(
    r.out.log.some((l) =>
      /^#7 not claimed: .*#7 is not labeled ready-for-agent, or is already assigned/.test(
        l,
      ),
    ),
    r.out.log.join("\n"),
  );
  assert.ok(
    !r.ghCalls.some((c) => c.startsWith("issue edit")),
    r.ghCalls.join("\n"),
  );
  assert.equal(r.built, false);
  assert.equal(r.ran, false);
});

test("a gh failure in the gate or the claim is a refusal with gh's error", async () => {
  for (const cmd of [
    "issue view",
    "label create",
    "issue edit",
    "issue comment",
  ]) {
    const s = setup({ "composer.json": composerJson });
    // As the gate saw it: a failed claim edit that changed nothing.
    writeFileSync(
      join(s.fake, "issue"),
      JSON.stringify({ labels: [{ name: "ready-for-agent" }], assignees: [] }),
    );
    writeFileSync(join(s.fake, "fail-cmd"), cmd);
    const r = await refused(undefined, s);
    assert.equal(r.stop, "claim refused", cmd);
    assert.ok(
      r.out.log.includes("#7 not claimed: fake gh failed"),
      `${cmd}: ${r.out.log.join("\n")}`,
    );
    assert.equal(r.built, false, cmd);
  }
});

test("a claim edit that fails after any of it landed is a claim, then a failed result the Frontend hands back", async () => {
  const issues = {
    "assigned to us": {
      labels: [{ name: "ready-for-agent" }],
      assignees: [{ login: "me" }],
    },
    "only labeled": { labels: [{ name: "agent:working" }], assignees: [] },
    "only ready-for-agent removed": { labels: [], assignees: [] },
    "read-back failed": undefined,
  };
  for (const [name, issue] of Object.entries(issues)) {
    const s = setup({ "composer.json": composerJson });
    s.deps.events = true;
    writeFileSync(join(s.fake, "fail-cmd"), "issue edit");
    if (issue) writeFileSync(join(s.fake, "issue"), JSON.stringify(issue));
    else writeFileSync(join(s.fake, "issue"), "not json");
    const result = await s.work();
    const events = s.lines
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "claim" || e.type === "result")
      .map(({ ts: _ts, ...e }) => e);
    assert.deepEqual(
      events,
      [
        { type: "claim", issue: "7", claimed: true },
        {
          type: "result",
          outcome: "failed",
          reason:
            "claiming #7 failed partway: fake gh failed\nready-for-agent may still be on #7, and then claim comment 101 wins every later tie: delete it before a rerun.",
        },
      ],
      name,
    );
    assert.deepEqual(
      { ...result, ts: undefined },
      { ...events[1], ts: undefined },
      name,
    );
    assert.equal(s.runs.length, 0, name);
  }
});

test("without --events, a claim edit that landed and then failed is handed back, whichever part landed", async () => {
  const issues = {
    "all landed": {
      labels: [{ name: "agent:working" }],
      assignees: [{ login: "me" }],
    },
    "only assigned": {
      labels: [{ name: "ready-for-agent" }],
      assignees: [{ login: "me" }],
    },
    "only ready-for-agent removed": { labels: [], assignees: [] },
  };
  for (const [name, issue] of Object.entries(issues)) {
    const s = setup({ "composer.json": composerJson });
    writeFileSync(join(s.fake, "fail-once"), "issue edit");
    writeFileSync(join(s.fake, "issue"), JSON.stringify(issue));
    let result: ResultEvent | undefined;
    await logged(async () => (result = await s.work()));
    assert.match(
      result?.outcome === "failed" ? result.reason : "",
      /^run failed after claiming\. #7 handed back;/,
      name,
    );
    assert.match(
      s.faked("gh-calls"),
      /^issue edit 7 .*--remove-assignee @me .*--add-label ready-for-agent/m,
      name,
    );
    assert.match(
      s.faked("comment"),
      /claiming #7 failed partway: fake gh failed/,
      name,
    );
  }
});

test("a claim edit that fails on an issue another runner claimed is a refusal", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(
    join(s.fake, "issue"),
    JSON.stringify({
      labels: [{ name: "agent:working" }],
      assignees: [{ login: "other" }],
    }),
  );
  writeFileSync(join(s.fake, "fail-cmd"), "issue edit");
  const r = await refused(undefined, s);
  assert.equal(r.stop, "claim refused");
  assert.ok(
    !r.ghCalls.some((c) => c.includes("--remove-assignee")),
    r.ghCalls.join("\n"),
  );
});

const CLAIM_EDIT =
  "issue edit 7 --repo acme/widget-api --add-assignee @me --add-label agent:working --remove-label ready-for-agent";

/** Another run's claim comment on #7, as the timeline returns it. */
const claimComment = (id: number, login: string) => ({
  event: "commented",
  id,
  user: { login },
  body: `${DEFAULT_SIGNATURE}\n\n<!-- factory-claim 00000000-0000-4000-8000-0000000000${id} -->\nClaimed by a factory run.`,
});

/**
 * Two factories, the second with the token of `login`, run #7 on one GitHub: the second starts while the first's
 * agent runs, and the fake gate still lets it through, as if both read the gate before either claimed.
 */
async function race(login: string) {
  const a = setup({ "composer.json": composerJson });
  const b = setup(
    { "composer.json": composerJson },
    { env: { FAKE_GH_LOGIN: login } },
  );
  mkdirSync(join(a.fake, "timeline"));
  symlinkSync(join(a.fake, "timeline"), join(b.fake, "timeline"));
  let second: Awaited<ReturnType<typeof refused>> | undefined;
  a.box.run = async () => {
    second = await refused(undefined, b);
    return RETURNED;
  };
  const first = await logged(() => a.work());
  return {
    first,
    ranFirst: a.runs.length,
    second: second!,
    timeline: readdirSync(join(a.fake, "timeline")).filter((f) => f !== "next"),
  };
}

test("of two runs under one login that both pass the Claim Gate, only the first claim comment's claims, and the other cleans up without a Hand-back", async () => {
  const r = await race("me");
  assert.ok(r.first.log.includes("claimed #7"), r.first.log.join("\n"));
  assert.equal(r.ranFirst, 1);
  assert.equal(r.second.stop, "claim refused");
  assert.ok(
    r.second.out.log.includes(
      "#7 not claimed: another run claimed #7 first (claim comment 101 by me)",
    ),
    r.second.out.log.join("\n"),
  );
  assert.equal(r.second.built, false);
  assert.equal(r.second.ran, false);
  // Its assignee is the winner's too, so it keeps it, and it never touches the labels.
  assert.deepEqual(
    r.second.ghCalls.filter((c) => c.startsWith("issue edit")),
    [CLAIM_EDIT],
  );
  assert.ok(
    r.second.ghCalls.includes(
      "api -X DELETE repos/acme/widget-api/issues/comments/102",
    ),
    r.second.ghCalls.join("\n"),
  );
  assert.deepEqual(r.timeline, ["101"]);
});

test("of two runs under different logins that both pass the Claim Gate, the second unassigns only itself", async () => {
  const r = await race("other");
  assert.ok(r.first.log.includes("claimed #7"), r.first.log.join("\n"));
  assert.equal(r.ranFirst, 1);
  assert.equal(r.second.stop, "claim refused");
  assert.ok(
    r.second.out.log.includes(
      "#7 not claimed: another run claimed #7 first (claim comment 101 by me)",
    ),
    r.second.out.log.join("\n"),
  );
  assert.equal(r.second.built, false);
  assert.equal(r.second.ran, false);
  assert.deepEqual(
    r.second.ghCalls.filter((c) => c.startsWith("issue edit")),
    [CLAIM_EDIT],
  );
  assert.ok(
    r.second.ghCalls.includes(
      "api -X DELETE repos/acme/widget-api/issues/7/assignees -f assignees[]=other",
    ),
    r.second.ghCalls.join("\n"),
  );
  assert.ok(
    r.second.ghCalls.includes(
      "api -X DELETE repos/acme/widget-api/issues/comments/102",
    ),
    r.second.ghCalls.join("\n"),
  );
  assert.deepEqual(r.timeline, ["101"]);
});

test("--events: a run whose claim comment came after a rival's is an ordinary refused claim", async () => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  // Both posted before either read back.
  timeline(s.fake, claimComment(50, "rival"), 50);
  const result = await s.work();
  assert.deepEqual(result, {
    type: "result",
    outcome: "failed",
    reason: "claim refused",
  });
  const claims = s.lines
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "claim")
    .map(({ ts: _ts, ...e }) => e);
  assert.deepEqual(claims, [
    {
      type: "claim",
      issue: "7",
      claimed: false,
      reason: "another run claimed #7 first (claim comment 50 by rival)",
    },
  ]);
  const ghCalls = s.faked("gh-calls").trim().split("\n");
  assert.ok(
    ghCalls.includes(
      "api -X DELETE repos/acme/widget-api/issues/7/assignees -f assignees[]=me",
    ),
    ghCalls.join("\n"),
  );
  assert.ok(
    ghCalls.includes("api -X DELETE repos/acme/widget-api/issues/comments/101"),
    ghCalls.join("\n"),
  );
  assert.equal(s.runs.length, 0);
  assert.ok(!existsSync(join(s.fake, "calls")));
});

test("a claim edit that failed partway on an issue a rival's claim comment already holds is a refusal with no Hand-back", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(join(s.fake, "fail-once"), "issue edit");
  writeFileSync(
    join(s.fake, "issue"),
    JSON.stringify({
      labels: [{ name: "agent:working" }],
      assignees: [{ login: "me" }],
    }),
  );
  // The rival's claim edit landed whole, so this run's read-back saw a claim it took for its own.
  timeline(s.fake, claimComment(50, "me"), 50);
  const r = await refused(undefined, s);
  assert.equal(r.stop, "claim refused");
  assert.ok(
    r.out.log.includes(
      "#7 not claimed: another run claimed #7 first (claim comment 50 by me)",
    ),
    r.out.log.join("\n"),
  );
  assert.ok(
    !r.ghCalls.some(
      (c) =>
        c.includes("--remove-assignee") ||
        c.includes("--add-label ready-for-agent"),
    ),
    r.ghCalls.join("\n"),
  );
  assert.equal(r.built, false);
});

test("a claim edit that failed partway takes ready-for-agent off before the Hand-back puts it back", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(join(s.fake, "fail-once"), "issue edit");
  writeFileSync(
    join(s.fake, "issue"),
    JSON.stringify({
      labels: [{ name: "ready-for-agent" }],
      assignees: [{ login: "me" }],
    }),
  );
  await logged(() => s.work());
  const edits = s
    .faked("gh-calls")
    .trim()
    .split("\n")
    .filter((c) => c.startsWith("issue edit"))
    .slice(1);
  assert.deepEqual(edits, [
    "issue edit 7 --repo acme/widget-api --remove-label ready-for-agent",
    "issue edit 7 --repo acme/widget-api --remove-assignee @me --remove-label agent:working --add-label ready-for-agent",
  ]);
});

test("a partial claim that can't take ready-for-agent off says to delete its claim comment before a rerun", async () => {
  const alert =
    /claim comment 101 wins every later tie: delete it before a rerun\./;
  // The Hand-back's edit fails too, then succeeds: the dev's line carries the alert either way.
  for (const failing of [
    ["fail-cmd", "issue edit"],
    ["fail-edits", "2"],
  ]) {
    const s = setup({ "composer.json": composerJson });
    writeFileSync(join(s.fake, failing[0]), failing[1]);
    let result: ResultEvent | undefined;
    await logged(async () => (result = await s.work()));
    const reason = result?.outcome === "failed" ? result.reason : "";
    assert.match(reason, alert, failing[0]);
    assert.equal(reason.match(new RegExp(alert, "g"))?.length, 1, failing[0]);
    if (failing[0] === "fail-edits") {
      assert.match(reason, /#7 handed back;/);
      assert.match(s.faked("comment"), alert);
    }
  }
});

const READY = { event: "labeled", label: { name: "ready-for-agent" } };

test("a run whose issue was handed back while it claimed it unassigns itself, deletes its claim comment and is refused", async () => {
  const s = setup({ "composer.json": composerJson });
  // Another run's Hand-back put ready-for-agent back after this run's claim comment (101).
  timeline(s.fake, READY, 150);
  const r = await refused(undefined, s);
  assert.equal(r.stop, "claim refused");
  assert.ok(
    r.out.log.includes(
      "#7 not claimed: #7 was handed back while this run was claiming it",
    ),
    r.out.log.join("\n"),
  );
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => c.startsWith("issue edit") || c.startsWith("api -X"),
    ),
    [
      CLAIM_EDIT,
      "api -X DELETE repos/acme/widget-api/issues/7/assignees -f assignees[]=me",
      "api -X DELETE repos/acme/widget-api/issues/comments/101",
    ],
  );
  assert.equal(r.built, false);
});

test("a run whose issue was handed back and claimed again under its own login leaves the assignee alone", async () => {
  const s = setup({ "composer.json": composerJson });
  timeline(s.fake, READY, 150);
  timeline(s.fake, claimComment(160, "me"), 160);
  const r = await refused(undefined, s);
  assert.ok(
    r.out.log.includes(
      "#7 not claimed: another run claimed #7 first (claim comment 160 by me)",
    ),
    r.out.log.join("\n"),
  );
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => c.startsWith("issue edit") || c.startsWith("api -X"),
    ),
    [CLAIM_EDIT, "api -X DELETE repos/acme/widget-api/issues/comments/101"],
  );
});

test("a run that wins the tie on an issue a Hand-back partly undid makes its claim edit again before it builds", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(
    join(s.fake, "issue"),
    JSON.stringify({ labels: [], assignees: [] }),
  );
  let ghAtRun: string[] = [];
  s.box.create = () => {
    ghAtRun = s.faked("gh-calls").trim().split("\n");
  };
  const out = await logged(() => s.work());
  assert.deepEqual(
    ghAtRun.filter((c) => c.startsWith("issue edit")),
    [CLAIM_EDIT, CLAIM_EDIT],
  );
  assert.ok(out.log.includes("claimed #7"), out.log.join("\n"));
});

test("a claim comment from before the issue last got ready-for-agent doesn't count", async () => {
  const s = setup({ "composer.json": composerJson });
  timeline(s.fake, claimComment(50, "rival"), 50);
  timeline(
    s.fake,
    { event: "labeled", label: { name: "ready-for-agent" } },
    60,
  );
  const out = await logged(() => s.work());
  assert.ok(out.log.includes("claimed #7"), out.log.join("\n"));
  assert.equal(s.runs.length, 1);
});

test("a claim read-back that fails once is retried", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(
    join(s.fake, "fail-once"),
    "api repos/acme/widget-api/issues/7/timeline",
  );
  const out = await logged(() => s.work());
  assert.ok(out.log.includes("claimed #7"), out.log.join("\n"));
  assert.equal(s.runs.length, 1);
});

test("a claim read-back that fails twice is a refusal with no Hand-back or cleanup", async () => {
  const s = setup({ "composer.json": composerJson });
  writeFileSync(
    join(s.fake, "fail-cmd"),
    "api repos/acme/widget-api/issues/7/timeline",
  );
  const r = await refused(undefined, s);
  assert.equal(r.stop, "claim refused");
  assert.ok(
    r.out.log.includes(
      "#7 not claimed: can't read back the claim comments on #7: fake gh failed",
    ),
    r.out.log.join("\n"),
  );
  // Only the claim edit: whoever won keeps the issue, and this run's comment stays, as it may be the winner's.
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => c.startsWith("issue edit") || c.startsWith("api -X"),
    ),
    [CLAIM_EDIT],
  );
  assert.equal(r.built, false);
  assert.equal(r.ran, false);
});

test("a sandbox that never starts after the claim hands the issue back", async () => {
  const s = setup({ "composer.json": composerJson });
  s.box.create = () => {
    throw sandcastleError("DockerError", "docker daemon not running");
  };
  let result: ResultEvent | undefined;
  await logged(async () => (result = await s.work()));
  assert.match(
    result?.outcome === "failed" ? result.reason : "",
    /^run failed after claiming\. #7 handed back;/,
  );
  assert.match(s.faked("comment"), /docker daemon not running/);
});

test("a failed comment after a hand-back says the hand-back worked", async () => {
  const r = await runFailed({ ghFail: "issue comment" });
  assert.match(
    r.stop,
    /^usage limit hit, resets 7am \(UTC\)\. #7 handed back, but commenting on it failed: .*fake gh failed/s,
  );
  assert.doesNotMatch(r.stop, /Reset it by hand/);
  assert.match(r.stop, /You've hit your 5-hour limit/);
});

test("a failed comment on an issue that wasn't handed back doesn't claim it was", async () => {
  const r = await runFailed({
    issue: { labels: [{ name: "ready-for-human" }] },
    ghFail: "issue comment",
  });
  assert.match(
    r.stop,
    /#7 left as is \(no agent:working label\), but commenting on it failed/,
  );
});

test("an issue whose PR is open stays claimed, and the comment names the PR", async () => {
  // The agent pushed and opened the PR, then exited non-zero.
  const r = await runFailed({ prs: [{ number: 12, state: "OPEN" }] });
  assert.deepEqual(
    r.ghCalls.filter((c) => c.startsWith("issue edit")),
    [],
  );
  assert.match(r.stop, /#7 left claimed \(PR #12 is open\).* Review PR #12\.$/);
  assert.match(r.comment!, /^Review PR #12\.$/m);
});

test("a closed PR from an earlier run doesn't stop the hand-back", async () => {
  const r = await runFailed({ prs: [{ number: 12, state: "CLOSED" }] });
  assert.match(r.stop, /#7 handed back/);
});

test("a failed commit count doesn't stop the hand-back", async () => {
  const r = await runFailed({ breakClone: true });
  assert.ok(
    r.ghCalls.some((c) => c.startsWith("issue edit")),
    r.ghCalls.join("\n"),
  );
  assert.match(
    r.stop,
    /#7 handed back; unknown number of unpushed commits on agent\/issue-7\./,
  );
});

test("a failed agent run still closes the sandbox, and uncommitted changes it kept are reported", async () => {
  const r = await runFailed({ preserved: true });
  assert.equal(r.closes, 1);
  assert.match(r.comment!, /uncommitted changes kept in Sandcastle's worktree/);
  assert.doesNotMatch(r.comment!, /\/host\/worktree/);
});

test("a hook timeout after the claim hands the issue back and doesn't call it an agent failure", async () => {
  const r = await runFailed({
    tag: "HookTimeoutError",
    message: "Hook timed out after 600000ms",
    at: "create",
  });
  assert.equal(
    r.stop,
    "run failed after claiming. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  );
  assert.ok(
    r.ghCalls.includes(
      "issue edit 7 --repo acme/widget-api --remove-assignee @me --remove-label agent:working --add-label ready-for-agent",
    ),
    r.ghCalls.join("\n"),
  );
  assert.match(r.comment!, /^## Run failed after claiming$/m);
  assert.match(r.comment!, /Hook timed out after 600000ms/);
  assert.doesNotMatch(r.stop + r.comment!, /[Aa]gent run failed/);
  // No stack: past the --fresh hint, the one line comes from main, like the agent path.
  assert.doesNotMatch(r.error, /\n\s+at /);
});

test("a failed gh auth setup-git after the claim hands the issue back", async () => {
  const r = await runFailed({
    tag: "ExecError",
    message: "Command failed: gh auth setup-git",
    at: "create",
  });
  assert.match(r.stop, /^run failed after claiming\. #7 handed back;/);
  assert.match(r.comment!, /gh auth setup-git/);
});

test("a non-agent failure after the agent opened its PR leaves the issue claimed and names the PR", async () => {
  // A teardown sync error, say, after the PR went up.
  const r = await runFailed({
    tag: "SyncError",
    message: "sync failed",
    prs: [{ number: 12, state: "OPEN" }],
  });
  assert.deepEqual(
    r.ghCalls.filter((c) => c.startsWith("issue edit")),
    [],
  );
  assert.match(
    r.stop,
    /^run failed after claiming\. #7 left claimed \(PR #12 is open\).* Review PR #12\.$/,
  );
  assert.match(r.comment!, /^Review PR #12\.$/m);
});

test("a run prints its build, claim, Steps and install, then relays the agent's tool calls and prose (minus the completion signal) but not raw lines", async () => {
  const s = setup({ "package.json": "{}", "package-lock.json": "{}" });
  s.box.exec = async () => 1;
  s.box.run = (options) => {
    assert.equal(options.logging?.type, "file");
    const send =
      options.logging.type === "file"
        ? options.logging.onAgentStreamEvent!
        : () => {};
    const timestamp = new Date();
    send({ type: "raw", line: '{"type":"system"}', iteration: 1, timestamp });
    send({
      type: "toolCall",
      name: "Bash",
      formattedArgs: "npm test",
      iteration: 1,
      timestamp,
    });
    send({
      type: "text",
      message: "All done.\n\n<promise>COMPLETE</promise>",
      iteration: 1,
      timestamp,
    });
    send({
      type: "text",
      message: "<promise>COMPLETE</promise>",
      iteration: 1,
      timestamp,
    });
    return RETURNED;
  };
  const prose: string[] = [];
  const write = mock.method(
    process.stdout,
    "write",
    (chunk: string) => prose.push(chunk) > 0,
  );
  const out = await logged(() => s.work()).finally(() => write.mock.restore());
  assert.deepEqual(
    out.log.filter((l) => !l.startsWith("detected")),
    [
      "claimed #7",
      "building image sandcastle:acme__widget-api-dev (a first build can take a few minutes)",
      "image ready: sandcastle:acme__widget-api-dev",
      "starting the sandbox",
      "installing dependencies",
      "install failed, handed to the agent",
      "starting the agent",
      "▸ Bash: npm test",
      "closing the sandbox",
    ],
  );
  assert.equal(prose.join(""), "All done.\n\n");
});

test("the agent logs everything, raw lines included, to an agent log in .logs/, and no session is captured", async () => {
  const s = setup({ "composer.json": composerJson });
  await logged(() => s.work());
  const [{ logging, agent }] = s.runs;
  assert.equal(logging?.type, "file");
  assert.match(
    logging.type === "file" ? logging.path : "",
    logPath(s.root, "agents", "7-claude-code-claude-opus-5-5"),
  );
  assert.equal(logging.verbose, true);
  assert.equal(agent.name, "claude-code");
  assert.equal(agent.captureSessions, false);
});

test("a run whose agent throws names the agent log it left in its result", async () => {
  const s = setup({ "composer.json": composerJson });
  let path = "";
  s.box.run = (options) => {
    if (options.logging?.type === "file") path = options.logging.path;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "raw line\n");
    throw sandcastleError("AgentError", "the agent crashed");
  };
  let result: ResultEvent | undefined;
  await logged(async () => {
    result = await s.work();
  });
  assert.match(
    path,
    logPath(s.root, "agents", "7-claude-code-claude-opus-5-5"),
  );
  assert.equal(result?.outcome === "failed" && result.log, path);
});

/** The factory log's lines under `root`, every day's file. */
const factoryLog = (root: string) => {
  const dir = join(root, ".logs/factory");
  return readdirSync(dir)
    .sort()
    .flatMap((day) =>
      readFileSync(join(dir, day), "utf8").trimEnd().split("\n"),
    )
    .map((line) => JSON.parse(line));
};

/** A run whose agent prints text and a tool call, its result emitted after work() returns as main does. */
async function loggedRun(events: boolean) {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = events;
  s.box.run = (options) => {
    const send =
      options.logging?.type === "file"
        ? options.logging.onAgentStreamEvent!
        : () => {};
    send({
      type: "toolCall",
      name: "Bash",
      formattedArgs: "npm test",
      iteration: 1,
      timestamp: new Date(),
    });
    send({
      type: "text",
      message: "All done.",
      iteration: 1,
      timestamp: new Date(),
    });
    return RETURNED;
  };
  await logged(async () => {
    const result = await s.work();
    // asFrontendSees emits it under --events.
    if (!events) emit(result);
  });
  return s;
}

test("the factory log has the claim, each Step and the result with the repo and issue, and no lease, text or toolCall, in both modes", async () => {
  for (const events of [false, true]) {
    const s = await loggedRun(events);
    const lines = factoryLog(s.root);
    const types = lines.map((l) => l.type);
    for (const type of ["claim", "build", "step", "result"])
      assert.ok(
        types.includes(type),
        `${type} in ${types.join(",")} (events: ${events})`,
      );
    for (const type of ["lease", "text", "toolCall"])
      assert.ok(
        !types.includes(type),
        `${type} in ${types.join(",")} (events: ${events})`,
      );
    const fields = ({ repo, issue }: { repo?: string; issue?: string }) => ({
      repo,
      issue,
    });
    for (const line of lines.filter(
      (l) => l.type === "claim" || l.type === "step" || l.type === "result",
    )) {
      assert.deepEqual(
        fields(line),
        { repo: "acme/widget-api", issue: "7" },
        JSON.stringify(line),
      );
    }
    const agent = lines.find((l) => l.type === "step" && l.name === "agent");
    const logging = s.runs[0].logging;
    assert.deepEqual(
      { ...agent, ts: undefined },
      {
        type: "step",
        ts: undefined,
        name: "agent",
        repo: "acme/widget-api",
        issue: "7",
        agent: "claude-code",
        model: "claude-opus-5-5",
        log: logging?.type === "file" && logging.path,
      },
    );
  }
});

test("--events: stdout has none of the factory log's extra fields, and the factory log has each of its lines but leases, text and tool calls", async () => {
  const s = await loggedRun(true);
  const stdout = s.lines.map((l) => JSON.parse(l));
  for (const event of stdout)
    for (const key of ["repo", "agent", "model"])
      assert.ok(!(key in event), JSON.stringify(event));
  assert.deepEqual(
    Object.keys(stdout.find((e) => e.type === "step" && e.name === "agent")),
    ["type", "ts", "name"],
  );
  const logged = stdout.filter(
    (e) => !["lease", "text", "toolCall"].includes(e.type),
  );
  const lines = factoryLog(s.root);
  assert.equal(lines.length, logged.length);
  for (const [i, event] of logged.entries())
    assert.deepEqual(
      Object.fromEntries(Object.keys(event).map((k) => [k, lines[i][k]])),
      event,
    );
});

test("a run deletes .logs/ files over 30 days old and keeps newer ones", async () => {
  const s = setup({ "composer.json": composerJson });
  const old = join(s.root, ".logs/agents/acme/widget-api/old.log");
  const recent = join(s.root, ".logs/agents/acme/widget-api/recent.log");
  mkdirSync(dirname(old), { recursive: true });
  for (const [file, days] of [
    [old, 31],
    [recent, 29],
  ] as const) {
    writeFileSync(file, "x");
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    utimesSync(file, at, at);
  }
  await logged(() => s.work());
  assert.ok(!existsSync(old));
  assert.ok(existsSync(recent));
});

test("a factory log that can't be written warns once and the run carries on", async () => {
  const s = setup({ "composer.json": composerJson });
  mkdirSync(join(s.root, ".logs"));
  writeFileSync(join(s.root, ".logs/factory"), "not a folder");
  const out = await logged(() => s.work());
  assert.equal(
    out.error.filter((l) => l.includes("can't write the factory log")).length,
    1,
    out.error.join("\n"),
  );
  assert.equal(s.runs.length, 1);
});

test("--events: a factory log that can't be written still opens the stream with version, and warns once", async () => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  mkdirSync(join(s.root, ".logs"));
  writeFileSync(join(s.root, ".logs/factory"), "not a folder");
  await logged(() => s.work());
  const stdout = s.lines.map((l) => JSON.parse(l));
  assert.equal(stdout[0].type, "version", s.lines[0]);
  assert.equal(
    stdout.filter(
      (e) =>
        e.type === "message" && e.text.includes("can't write the factory log"),
    ).length,
    1,
  );
  assert.equal(s.runs.length, 1);
});

test("a returned run's result names its open PR", async () => {
  const s = setup({ "composer.json": composerJson });
  mkdirSync(join(s.fake, "prs/agent"), { recursive: true });
  writeFileSync(
    join(s.fake, "prs/agent/issue-7"),
    JSON.stringify([
      {
        number: 9,
        url: "https://github.com/acme/widget-api/pull/9",
        state: "OPEN",
        headRepositoryOwner: { login: "acme" },
      },
    ]),
  );
  let result;
  await logged(async () => (result = await s.work()));
  assert.deepEqual(result, {
    type: "result",
    outcome: "pr_opened",
    branch: "agent/issue-7",
    commits: 0,
    pr: "https://github.com/acme/widget-api/pull/9",
  });
});

// A claimed run that returns without throwing, with `signal` (default none): its result and the gh calls and comment.
async function runReturned({
  signal,
  issue,
  prs,
  events,
}: { signal?: string; issue?: object; prs?: object[]; events?: boolean } = {}) {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = events;
  let claimCalls = 0;
  if (prs) {
    mkdirSync(join(s.fake, "prs/agent"), { recursive: true });
    writeFileSync(
      join(s.fake, "prs/agent/issue-7"),
      JSON.stringify(
        prs.map((pr) => ({ headRepositoryOwner: { login: "acme" }, ...pr })),
      ),
    );
  }
  s.box.run = () => {
    claimCalls = s.faked("gh-calls").trim().split("\n").length;
    if (issue) writeFileSync(join(s.fake, "issue"), JSON.stringify(issue));
    execFileSync("git", [
      "-C",
      s.clone,
      "branch",
      "agent/issue-7",
      "origin/HEAD",
    ]);
    return {
      commits: [],
      logFilePath: "/host/l.log",
      ...(signal ? { completionSignal: signal } : {}),
    };
  };
  let result;
  await logged(async () => (result = await s.work()));
  const ghCalls = s.faked("gh-calls").trim().split("\n").slice(claimCalls);
  const comment = existsSync(join(s.fake, "comment"))
    ? s.faked("comment")
    : undefined;
  return { result: result!, ghCalls, comment };
}

test("a run that stops without finishing hands the issue back, and its result is the hand-back line", async () => {
  const r = await runReturned();
  assert.ok(
    r.ghCalls.includes(
      "issue edit 7 --repo acme/widget-api --remove-assignee @me --remove-label agent:working --add-label ready-for-agent",
    ),
    r.ghCalls.join("\n"),
  );
  assert.match(r.comment!, /^## Agent run failed$/m);
  assert.match(
    r.comment!,
    /the agent stopped without finishing \(0 commits on agent\/issue-7\)/,
  );
  // The host log path stays out of the public comment, but the dev still gets it.
  assert.doesNotMatch(r.comment!, /\/host\/l\.log/);
  assert.deepEqual(r.result, {
    type: "result",
    outcome: "failed",
    log: "/host/l.log",
    reason:
      "agent run failed. #7 handed back; no unpushed commits on agent/issue-7. Rerun: npm run work -- acme/widget-api 7",
  });
});

test("a run that stops without a signal but with its PR open opened a PR, and the issue stays claimed", async () => {
  const r = await runReturned({
    prs: [
      {
        number: 9,
        url: "https://github.com/acme/widget-api/pull/9",
        state: "OPEN",
      },
    ],
  });
  assert.deepEqual(
    r.ghCalls.filter((c) => c.startsWith("issue ")),
    [],
  );
  assert.equal(r.result.outcome, "pr_opened");
});

test("a run that stops without finishing after losing agent:working to a human leaves the issue as is and still fails", async () => {
  const r = await runReturned({ issue: { labels: [] } });
  assert.deepEqual(
    r.ghCalls.filter((c) => c.startsWith("issue edit")),
    [],
  );
  assert.equal(r.result.outcome, "failed");
  assert.match(
    r.result.outcome === "failed" ? r.result.reason : "",
    /#7 left as is \(no agent:working label\)/,
  );
});

test("a run whose agent marked the issue ready-for-human is blocked and never touches the issue", async () => {
  const r = await runReturned({
    signal: "<promise>COMPLETE</promise>",
    issue: { labels: [{ name: "ready-for-human" }] },
  });
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => c.startsWith("issue ") && !c.startsWith("issue view"),
    ),
    [],
  );
  assert.deepEqual(r.result, {
    type: "result",
    outcome: "blocked",
    branch: "agent/issue-7",
    commits: 0,
    log: "/host/l.log",
  });
});

test("a run that signals completion with no PR and no ready-for-human failed, and hands the issue back", async () => {
  const r = await runReturned({ signal: "<promise>COMPLETE</promise>" });
  assert.equal(r.result.outcome, "failed");
  assert.ok(
    r.ghCalls.some((c) => c.includes("--add-label ready-for-agent")),
    r.ghCalls.join("\n"),
  );
  assert.match(
    r.comment!,
    /the agent finished without opening a PR or marking the issue ready-for-human/,
  );
});

test("a failed label lookup fails the run with gh's error, never a guessed status", async () => {
  for (const events of [false, true]) {
    const s = setup({ "composer.json": composerJson });
    s.deps.events = events;
    // Only after the claim: the Claim Gate's own issue view must pass.
    s.box.run = () => {
      writeFileSync(join(s.fake, "fail-cmd"), "issue view");
      return RETURNED;
    };
    let result: ResultEvent | undefined;
    await logged(async () => (result = await s.work()));
    assert.equal(result!.outcome, "failed");
    assert.match(
      result!.outcome === "failed" ? result!.reason : "",
      /can't check whether #7 is blocked: .*fake gh failed/s,
      `events: ${events}`,
    );
  }
});

test("the Claim Gate and the claim run on the host before the image build, then the claim is printed", async () => {
  const s = setup({ "composer.json": composerJson });
  let ghAtRun: string[] = [];
  s.box.create = () => {
    ghAtRun = s.faked("gh-calls").trim().split("\n");
  };
  const out = await logged(() => s.work());
  assert.deepEqual(
    ghAtRun.filter((c) => !c.startsWith("pr list")),
    [
      "issue view 7 --repo acme/widget-api --json labels,assignees --jq " +
        ghAtRun.find((c) => c.startsWith("issue view"))!.split(" --jq ")[1],
      "label create agent:working --repo acme/widget-api --color FBCA04 --description An agent is working on this issue --force",
      "issue edit 7 --repo acme/widget-api --add-assignee @me --add-label agent:working --remove-label ready-for-agent",
      "issue comment 7 --repo acme/widget-api --body-file -",
      "api repos/acme/widget-api/issues/7/timeline --paginate --jq " +
        ghAtRun.find((c) => c.startsWith("api repos/"))!.split(" --jq ")[1],
      "issue view 7 --repo acme/widget-api --json labels,assignees",
    ],
  );
  assert.ok(
    JSON.parse(s.faked("timeline/101")).body.startsWith(
      `${DEFAULT_SIGNATURE}\n\n<!-- factory-claim `,
    ),
  );
  const lines = out.log.filter(
    (l) => !l.startsWith("detected") && !l.startsWith("using"),
  );
  assert.deepEqual(lines.slice(0, 2), [
    "claimed #7",
    "building image sandcastle:acme__widget-api-dev (a first build can take a few minutes)",
  ]);
  // Only git's credential setup runs as the sandbox starts: no gate or claim there.
  assert.deepEqual(s.created[0].hooks, {
    sandbox: { onSandboxReady: [{ command: "gh auth setup-git" }] },
  });
});

test("--events: a usage limit leaves the issue alone, exits 75, and the failed result carries resets and the kept work", async () => {
  const r = await runFailed({ commits: 1, events: true });
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => !c.startsWith("pr list") && !c.startsWith("issue view"),
    ),
    [],
  );
  assert.equal(r.comment, undefined);
  assert.match(
    r.result?.outcome === "failed" ? (r.result.resetsAt ?? "") : "",
    /^\d{4}-\d{2}-\d{2}T07:00:00Z$/,
  );
  assert.deepEqual(r.result, {
    type: "result",
    outcome: "failed",
    reason:
      "claude-code exited with code 1:\nYou've hit your 5-hour limit · resets 7am (UTC)",
    resets: "7am (UTC)",
    resetsAt: r.result?.outcome === "failed" ? r.result.resetsAt : undefined,
    kept: "1 unpushed commit on agent/issue-7",
  });
  assert.equal(exitCode(r.result!), 75);
});

test("--events: a failure with nothing kept and no usage limit has neither resets nor kept", async () => {
  const r = await runFailed({
    tag: "HookTimeoutError",
    message: "Hook timed out after 600000ms",
    at: "create",
    events: true,
  });
  // The sandbox never started, so there's nothing to close.
  assert.deepEqual(steps(r.lines), ["sandbox"]);
  assert.deepEqual(r.result, {
    type: "result",
    outcome: "failed",
    reason: "Hook timed out after 600000ms",
  });
  assert.equal(exitCode(r.result!), 1);
  assert.equal(r.comment, undefined);
});

test("--events: uncommitted changes Sandcastle kept are the kept work", async () => {
  const r = await runFailed({ message: "boom", preserved: true, events: true });
  assert.ok(steps(r.lines).includes("close"), r.lines.join("\n"));
  assert.equal(
    r.result?.outcome === "failed" && r.result.kept,
    "no unpushed commits on agent/issue-7, uncommitted changes kept in Sandcastle's worktree",
  );
});

test("--events: a run that stops without finishing leaves the issue alone, and its reason is the plain failure", async () => {
  const r = await runReturned({ events: true });
  assert.deepEqual(
    r.ghCalls.filter(
      (c) => c.startsWith("issue ") && !c.startsWith("issue view"),
    ),
    [],
  );
  assert.equal(r.comment, undefined);
  assert.deepEqual(r.result, {
    type: "result",
    outcome: "failed",
    log: "/host/l.log",
    reason: "the agent stopped without finishing (0 commits on agent/issue-7)",
  });
});

test("--events: a build that hangs past FACTORY_BUILD_TIMEOUT fails the run with a hint, inside its lease", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_HANG: "1", FACTORY_BUILD_TIMEOUT: "1" } },
  );
  s.deps.events = true;
  const result = await s.work();
  assert.equal(result.outcome, "failed");
  const failed = s.lines
    .map((l) => JSON.parse(l))
    .find((e) => e.type === "build" && e.phase === "failed");
  assert.match(
    failed.hints.join("\n"),
    /timed out after 1 s: set FACTORY_BUILD_TIMEOUT \(seconds\)/,
  );
  assert.equal(s.runs.length, 0);
});

test("--events: a clone that hangs past FACTORY_CLONE_TIMEOUT fails the run with a hint, inside its lease", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FACTORY_CLONE_TIMEOUT: "1" } },
  );
  s.deps.events = true;
  writeFileSync(join(s.bin, "git"), "#!/bin/sh\nexec sleep 30\n", {
    mode: 0o755,
  });
  const result = await s.work();
  assert.equal(result.outcome, "failed");
  assert.match(
    result.outcome === "failed" ? result.reason : "",
    /git timed out after 1 s: set FACTORY_CLONE_TIMEOUT \(seconds\)/,
  );
});

test("a host without flock(1) stops the run with the tool to install", async () => {
  const s = setup({ "composer.json": composerJson });
  const path = process.env.PATH;
  process.env.PATH = s.fake; // no flock in here
  try {
    assert.deepEqual(await s.work(), {
      type: "result",
      outcome: "failed",
      reason:
        process.platform === "darwin"
          ? "flock(1) not found: run brew install flock, the factory needs it for its locks"
          : "flock(1) not found: install util-linux, the factory needs it for its locks",
    });
  } finally {
    process.env.PATH = path;
  }
});

/** A process holding `file` under the root with flock(1) in `mode` until killed; resolves once it holds it. */
async function hold(t: TestContext, file: string, mode: "-s" | "-x") {
  mkdirSync(dirname(file), { recursive: true });
  const held = `${file}.held`;
  const holder = spawn(
    "sh",
    [
      "-c",
      `exec 9>>"$1"; flock ${mode} 9; : > "$2"; exec sleep 30`,
      "sh",
      file,
      held,
    ],
    { stdio: "inherit" },
  );
  t.after(() => holder.kill());
  while (!existsSync(held)) await new Promise((r) => setTimeout(r, 20));
}

test("--events: a start while a sync holds the Drain is a retryable failed result before any claim, git or gh call", async (t) => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  // A sync draining State Version 1, which one live run is on.
  mkdirSync(join(s.root, ".drain"));
  writeFileSync(join(s.root, ".drain/drain.lock"), "1\n");
  await hold(t, join(s.root, ".drain/drain.lock"), "-x");
  await hold(t, join(s.root, ".drain/state-1.lock"), "-s");
  const result = await s.work();
  assert.deepEqual(result, {
    type: "result",
    outcome: "failed",
    reason:
      "the factory is updating: a sync waits for 1 run on State Version 1 to end; start this run again when the sync ends",
    retryable: true,
  });
  assert.equal(exitCode(result), 1);
  assert.deepEqual(
    s.lines.map((l) => JSON.parse(l).type),
    ["version", "lease", "result"],
  );
  assert.ok(!existsSync(join(s.fake, "gh-calls")));
  assert.doesNotMatch(s.faked("trace"), /^call /m);
});

test("a run that can't get the repo lock within FACTORY_CLONE_TIMEOUT stops before it clones or fetches", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FACTORY_CLONE_TIMEOUT: "1" } },
  );
  const locks = join(s.root, ".repos/.locks");
  const lockFile = join(locks, "acme__widget-api");
  const held = join(s.fake, "held");
  mkdirSync(locks, { recursive: true });
  // Another run, holding the lock in one process, so killing it frees the lock.
  const other = spawn(
    "sh",
    [
      "-c",
      'exec 9>>"$1"; flock 9; : > "$2"; exec sleep 30',
      "sh",
      lockFile,
      held,
    ],
    { stdio: "ignore" },
  );
  try {
    while (!existsSync(held)) await new Promise((done) => setTimeout(done, 10));
    await assert.rejects(
      s.work(),
      (e: Error) =>
        e instanceof StopError &&
        e.message ===
          `another run on acme/widget-api holds ${lockFile}; gave up after 1 s: set FACTORY_CLONE_TIMEOUT (seconds) to wait longer`,
    );
    const trace = readFileSync(join(s.fake, "trace"), {
      encoding: "utf8",
      flag: "a+",
    });
    assert.doesNotMatch(trace, /^call git .*\b(clone|fetch)\b/m);
    assert.ok(!existsSync(join(s.fake, "gh-calls")));
  } finally {
    other.kill();
  }
});

test("a FACTORY_CLONE_TIMEOUT or FACTORY_BUILD_TIMEOUT that isn't whole seconds up to a day stops the run before any gh call", async () => {
  for (const name of ["FACTORY_CLONE_TIMEOUT", "FACTORY_BUILD_TIMEOUT"]) {
    for (const value of ["30m", "0", "-5", "1.5", "86401", "9".repeat(400)]) {
      const s = setup(
        { "composer.json": composerJson },
        { env: { [name]: value } },
      );
      await assert.rejects(
        s.work(),
        (e: Error) =>
          e instanceof StopError &&
          e.message ===
            `${name} must be a whole number of seconds from 1 to 86400, got "${value}"`,
      );
      assert.ok(!existsSync(join(s.fake, "gh-calls")), `${name}=${value}`);
    }
  }
});

test("an empty FACTORY_CLONE_TIMEOUT or FACTORY_BUILD_TIMEOUT keeps the default", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FACTORY_CLONE_TIMEOUT: "", FACTORY_BUILD_TIMEOUT: "" } },
  );
  await s.work();
  assert.equal(s.runs.length, 1);
});

/** Runs `go` with `bin` first on the factory's own PATH, which the local git calls and tail use. */
async function onPath<T>(bin: string, go: () => Promise<T>) {
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    return await go();
  } finally {
    process.env.PATH = path;
  }
}

/** Asserts that the line right before each subprocess call in the trace is a `lease` whose `within` outlasts that call's timeout. Returns the calls. */
function assertLeased(trace: string, buildTimeout = 1800) {
  const lines = trace.trimEnd().split("\n");
  const calls = lines.filter((l) => l.startsWith("call "));
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith("call ")) continue;
    const [, name] = line.split(" ");
    const timeout =
      name === "git"
        ? (/ (clone|fetch|checkout) /.test(line)
            ? LIMITS.network
            : LIMITS.local
          ).timeout
        : name === "gh"
          ? LIMITS.gh.timeout
          : name === "tail"
            ? LIMITS.local.timeout
            : name === "createSandbox"
              ? LIMITS.sandbox.timeout
              : name === "exec"
                ? LIMITS.install.timeout
                : name === "run"
                  ? LIMITS.agent.timeout
                  : name === "close"
                    ? LIMITS.close.timeout
                    : buildTimeout;
    const before = lines[i - 1] ?? "";
    assert.ok(
      !before.startsWith("call ") &&
        JSON.parse(before).type === "lease" &&
        JSON.parse(before).within > timeout,
      `${line}\nafter: ${before}`,
    );
  }
  return calls;
}

test("--events: every subprocess call and each Step of the agent run come right after a lease that outlasts their timeout", async () => {
  const s = setup({
    ".devcontainer/devcontainer.json": devcontainerJson,
    "composer.json": composerJson,
  });
  s.deps.events = true;
  await onPath(s.bin, async () => {
    await s.work();
    s.relabel();
    await s.work();
  });
  const calls = assertLeased(s.faked("trace"));
  for (const call of [
    /^call git .* clone /,
    /^call git .* fetch /,
    /^call git .* for-each-ref /,
    /^call git .* ls-tree /,
    /^call git .* checkout /,
    /^call gh issue edit /,
    /^call devcontainer build /,
    /^call docker build /,
    /^call createSandbox$/,
    /^call exec$/,
    /^call run$/,
    /^call close$/,
    /^call gh pr list /,
  ]) {
    assert.ok(
      calls.some((c) => call.test(c)),
      `${call} in\n${calls.join("\n")}`,
    );
  }
});

test("--events: in a failed build, the retry and the tail of its log come right after a lease too", async () => {
  const s = setup(
    { "composer.json": composerJson },
    { env: { FAKE_FAIL: "2" } },
  );
  s.deps.events = true;
  assert.equal((await onPath(s.bin, s.work)).outcome, "failed");
  const calls = assertLeased(s.faked("trace"));
  assert.equal(
    calls.filter((c) => c.startsWith("call docker build ")).length,
    2,
  );
  assert.ok(
    calls.some((c) => c.startsWith("call tail ")),
    calls.join("\n"),
  );
});

/** The --events lines from `step sandbox` on, as `type` or `step <name>`, with each lease's `within`. */
const fromSteps = (lines: string[]) => {
  const events = lines
    .map((l) => JSON.parse(l))
    .map((e) =>
      e.type === "step"
        ? `step ${e.name}`
        : e.type === "lease"
          ? `lease ${e.within}`
          : e.type === "install"
            ? `install ${e.ok}`
            : e.type,
    );
  return events.slice(events.indexOf("step sandbox"));
};

test("--events: the agent run is step sandbox, step install, install, step agent, step close, each Step with its own lease", async () => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  await s.work();
  assert.deepEqual(fromSteps(s.lines).slice(0, 9), [
    "step sandbox",
    `lease ${LIMITS.sandbox.within}`,
    "step install",
    `lease ${LIMITS.install.within}`,
    "install true",
    "step agent",
    `lease ${LIMITS.agent.within}`,
    "step close",
    `lease ${LIMITS.close.within}`,
  ]);
  assert.equal(s.closes(), 1);
});

test("--events: with no install commands there is no install Step and no install event", async () => {
  const s = setup({ "package.json": "{}" });
  s.deps.events = true;
  await s.work();
  assert.deepEqual(fromSteps(s.lines).slice(0, 4), [
    "step sandbox",
    `lease ${LIMITS.sandbox.within}`,
    "step agent",
    `lease ${LIMITS.agent.within}`,
  ]);
  assert.deepEqual(s.execs, []);
});

test("--events: a failed install is reported when it ends, and the agent still runs", async () => {
  const s = setup({ "composer.json": composerJson });
  s.deps.events = true;
  s.box.exec = async () => 1;
  await s.work();
  assert.deepEqual(fromSteps(s.lines).slice(3, 6), [
    `lease ${LIMITS.install.within}`,
    "install false",
    "step agent",
  ]);
  assert.equal(s.runs.length, 1);
});

test("an install past its timeout is aborted, reported failed, and leaves the reason for the prompt", async () => {
  const s = setup({ "composer.json": composerJson });
  s.box.exec = (signal) =>
    new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  let installFailed = "";
  s.box.run = () => {
    installFailed = readFileSync(join(s.mounted(), "install-failed"), "utf8");
    return RETURNED;
  };
  const install = LIMITS.install;
  LIMITS.install = { timeout: 0.05, within: 1 };
  try {
    const out = await logged(() => s.work());
    assert.ok(
      out.log.includes("install failed, handed to the agent"),
      out.log.join("\n"),
    );
  } finally {
    LIMITS.install = install;
  }
  assert.equal(installFailed, "install timed out after 0.05 s\n");
  assert.equal(s.runs.length, 1);
});

test("a sandbox that fails to close only warns, and the run keeps its result", async () => {
  const s = setup({ "composer.json": composerJson });
  s.box.close = () => {
    throw new Error("docker rm failed");
  };
  s.box.run = () => ({
    commits: [],
    logFilePath: "/host/l.log",
    completionSignal: "<promise>COMPLETE</promise>",
  });
  writeFileSync(
    join(s.fake, "issue"),
    JSON.stringify({ labels: [{ name: "ready-for-human" }] }),
  );
  let result;
  const out = await logged(async () => (result = await s.work()));
  assert.deepEqual(result, {
    type: "result",
    outcome: "blocked",
    branch: "agent/issue-7",
    commits: 0,
    log: "/host/l.log",
  });
  assert.ok(
    out.error.includes("warning: can't close the sandbox: docker rm failed"),
    out.error.join("\n"),
  );
});
