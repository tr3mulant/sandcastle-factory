import {
  claudeCode,
  type CreateSandboxOptions,
  type Sandbox,
  type SandboxRunResult,
} from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEVCONTAINER_CLI, FACTORY_CONTEXT } from "./dockerfile.ts";
import { registerRun } from "./drain.ts";
import {
  emit,
  lease,
  LIMITS,
  type Limit,
  logContext,
  plural,
  resultEvent,
  type ResultEvent,
  step,
} from "./events.ts";
import { agentLog, buildLog, pruneLogs } from "./logs.ts";
import { resetsAt, runFailure, type RunFailure } from "./run-failure.ts";
import { installScript, mergePackageList, planRun } from "./run-plan.ts";
import { branchName, LABELS, lockPath } from "./state.ts";
import { isStop, type Stop } from "./stop.ts";
import { parseTarget } from "./target.ts";

/** A reason the run can't go ahead before the claim: main prints only its message. */
export class StopError extends Error {}

export type Deps = {
  /** Sandcastle's createSandbox(), on a worktree of its own. */
  createSandbox: (options: CreateSandboxOptions) => Promise<Sandbox>;

  /** Sandcastle's docker() sandbox provider, which bind-mounts the run's dir into the sandbox. */
  docker?: typeof docker;

  /** Where Target Repos are cloned from, as <gitBaseUrl>/<owner>/<repo>.git. */
  gitBaseUrl?: string;

  /** The factory's state folder, holding .repos/, .overrides/ and .runs/. Code loads from beside the code, not from here. */
  root?: string;

  /** The devcontainer CLI: DEVCONTAINER_CLI by default; tests pass a fake. */
  devcontainerCli?: string;

  /** The folder of every log the run writes: .logs/ in the factory checkout. main points the factory log at it too. */
  logs: string;

  /** --events mode: the Frontend is the only one that hands the issue back, so the factory never does. */
  events?: boolean;
};

/**
 * The git arguments that make the factory's token the only credential: a one-shot helper reading
 * it from the environment, so it never lands in the clone's .git/config or remote URL.
 */
export const CREDENTIALS = [
  "-c",
  "credential.helper=",
  "-c",
  'credential.helper=!f() { echo username=x-access-token; echo "password=$FACTORY_GH_TOKEN"; }; f',
];

/** The most of one Target Repo file Detection reads. */
const MAX_FILE = 64 * 1024 * 1024;

/** The exact model ID the agent runs, as it goes to the provider and into the agent log's name. */
const MODEL = "claude-opus-5-5";

const PROMPT = fileURLToPath(
  new URL("../prompts/work-issue.md", import.meta.url),
);
/** What the prompt tells the agent to print when it's done; it ends Sandcastle's loop. */
const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

/** A claim comment on the issue: its comment ID, the run ID in its marker line, and who posted it. */
type Claim = { id: number; run: string; login: string };

/** Starts a claim comment's marker line; the run ID and ` -->` follow. */
export const CLAIM_MARKER = "<!-- factory-claim ";

/**
 * The issue timeline's --jq, run on each page: one JSON line per ready-for-agent label (`{}`) and
 * per claim comment (a Claim), in order, so the output stays small.
 */
export const CLAIMS = [
  `.[]`,
  `| if .event == "labeled" and .label.name == "${LABELS.ready}" then {}`,
  `elif .event == "commented" then`,
  `(.body // "" | split("\\n")[] | capture("^${CLAIM_MARKER}(?<run>[0-9a-f-]+) -->$")) as {$run}`,
  `| {id, run: $run, login: .user.login}`,
  `else empty end`,
  `| tojson`,
].join(" ");

/**
 * True when every commit on `branch` is in the PR's head, so deleting the branch loses nothing.
 * False when the branch has commits the PR never got, or the head commit isn't in the clone.
 */
function onPr(clone: string, branch: string, headRefOid: string): boolean {
  try {
    execFileSync(
      "git",
      ["-C", clone, "merge-base", "--is-ancestor", branch, headRefOid],
      { stdio: "pipe", timeout: lease(LIMITS.local) },
    );
    return true;
  } catch {
    return false;
  }
}

/** The longest timeout an environment variable may set, in seconds: a day. */
const MAX_LIMIT = 86_400;

/**
 * The limit `name` sets in whole seconds, keeping `fallback`'s slack for its lease. Unset or empty keeps `fallback`.
 * Anything else, or more than a day, stops the run, so `30m` fails loudly instead of being misread.
 */
function envLimit(
  env: Record<string, string | undefined>,
  name: string,
  fallback: Limit,
): Limit {
  const value = env[name];
  if (!value) return fallback;
  if (!/^\d+$/.test(value) || Number(value) === 0 || Number(value) > MAX_LIMIT)
    throw new StopError(
      `${name} must be a whole number of seconds from 1 to ${MAX_LIMIT}, got ${JSON.stringify(value)}`,
    );
  return {
    timeout: Number(value),
    within: Number(value) + fallback.within - fallback.timeout,
  };
}

/** Runs gh and returns its stdout; throws with gh's stderr in the message. */
function gh(
  env: Record<string, string | undefined>,
  args: string[],
  input?: string,
) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: "pipe",
    env,
    input,
    timeout: lease(LIMITS.gh),
  });
}

/** gh's error for a person: its stderr, else the error's message. */
function ghReason(error: unknown) {
  const { stderr, message } = error as { stderr?: string; message: string };
  return (stderr || message).trim();
}

/** The newest PR from `branch` of the Target Repo itself; throws if gh fails. */
function newestPr(
  repo: string,
  branch: string,
  env: Record<string, string | undefined>,
) {
  const owner = repo.split("/")[0]!.toLowerCase();
  // --head matches the branch name in forks too, so keep only PRs from the Target Repo itself.
  // ponytail: looks at the newest 20 PRs for the name; enough unless forks reuse it heavily
  const json = gh(env, [
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    branch,
    "--state",
    "all",
    "--limit",
    "20",
    "--json",
    "number,url,state,headRefOid,headRepositoryOwner",
  ]);
  // headRepositoryOwner is null when the PR's fork was deleted.
  type Pr = {
    number: number;
    url: string;
    state: "OPEN" | "CLOSED" | "MERGED";
    headRefOid: string;
    headRepositoryOwner: { login: string } | null;
  };
  // gh lists newest first.
  return (JSON.parse(json) as Pr[]).find(
    (p) => p.headRepositoryOwner?.login.toLowerCase() === owner,
  );
}

/**
 * Deletes the clone's local agent/* branches whose newest PR is merged or closed, so they don't
 * pile up and a re-run branches fresh from origin/HEAD. Keeps open PRs, branches with no PR,
 * branches with commits their PR never got, and branches checked out in a worktree. Only warns
 * on failure: cleanup never stops a run.
 */
function pruneBranches(
  clone: string,
  repo: string,
  env: Record<string, string | undefined>,
) {
  const warn = (what: string, error: unknown) =>
    emit({
      type: "message",
      level: "warning",
      text: `${what}: ${(error as Error).message.trim()}`,
    });
  let refs: string;
  try {
    refs = execFileSync(
      "git",
      [
        "-C",
        clone,
        "for-each-ref",
        "--format=%(refname:short) %(worktreepath)",
        `refs/heads/${branchName("*")}`,
      ],
      { encoding: "utf8", stdio: "pipe", timeout: lease(LIMITS.local) },
    );
  } catch (error) {
    return warn(`can't list ${branchName("*")} branches`, error);
  }
  for (const line of refs.split("\n")) {
    const [branch, worktree] = line.split(" ");
    if (!branch || worktree) continue;
    try {
      const pr = newestPr(repo, branch, env);
      if (!pr || pr.state === "OPEN" || !onPr(clone, branch, pr.headRefOid))
        continue;
      execFileSync("git", ["-C", clone, "branch", "-D", branch], {
        stdio: "pipe",
        timeout: lease(LIMITS.local),
      });
      emit({
        type: "message",
        level: "info",
        text: `pruned ${branch} (PR #${pr.number} ${pr.state.toLowerCase()})`,
      });
    } catch (error) {
      warn(`can't look up the PR for ${branch} or delete it`, error);
    }
  }
}

/** The work a failed run leaves on the host: the agent's unpushed commits and Sandcastle's kept worktree. */
function keptWork(clone: string, branch: string, dirty: boolean) {
  // The agent's commits no origin ref has: Sandcastle leaves them on the clone's branch. No branch counts 0.
  let count: number | undefined;
  try {
    count = Number(
      execFileSync(
        "git",
        [
          "-C",
          clone,
          "rev-list",
          "--count",
          "--ignore-missing",
          `refs/heads/${branch}`,
          "--not",
          "--remotes=origin",
        ],
        { encoding: "utf8", stdio: "pipe", timeout: lease(LIMITS.local) },
      ),
    );
  } catch {
    // Unknown, said so in the line; the caller's hand-back or result matters more.
  }
  const kept = [
    count === undefined
      ? `unknown number of unpushed commits on ${branch}`
      : `${count ? plural(count, "unpushed commit") : "no unpushed commits"} on ${branch}`,
    ...(dirty ? ["uncommitted changes kept in Sandcastle's worktree"] : []),
  ].join(", ");
  return { count, kept, any: count !== 0 || dirty };
}

/**
 * After the run failed or stopped unfinished past the claim: hands the issue back to the Claim
 * Gate and comments why on it. Leaves the issue alone if its PR is open or it lost agent:working
 * (the agent marked itself blocked, or a human took over), unless `partialClaim`: a claim edit that
 * failed partway may never have added agent:working, and no agent ran to remove it. Returns one line for the dev; if a step
 * fails, the line still names the failure and says what to finish by hand. `alert` is the part of the reason
 * the dev must act on before a rerun: the line carries it even when the comment has the reason.
 */
function handBack(
  failure: RunFailure,
  {
    clone,
    repo,
    issue,
    branch,
    signature,
    env,
    partialClaim,
    alert,
  }: {
    clone: string;
    repo: string;
    issue: string;
    branch: string;
    signature: string;
    env: Record<string, string | undefined>;
    partialClaim: boolean;
    alert: string;
  },
) {
  const resets = failure.kind === "usage-limit" ? failure.resets : undefined;
  const heading = failure.agent
    ? "Agent run failed"
    : "Run failed after claiming";
  const lead = resets
    ? `usage limit hit, resets ${resets}.`
    : `${heading.toLowerCase()}.`;
  const rerun = `Rerun${resets ? " after reset" : ""}: npm run work -- ${repo} ${issue}`;

  const { count, kept } = keptWork(clone, branch, failure.dirty);

  let status: string;
  let next: string;
  try {
    const pr = newestPr(repo, branch, env);
    const { labels } = JSON.parse(
      gh(env, ["issue", "view", issue, "--repo", repo, "--json", "labels"]),
    ) as { labels: { name: string }[] };
    if (pr?.state === "OPEN") {
      // A finished run keeps agent:working while its PR is open; a rerun would duplicate it.
      [status, next] = [
        `left claimed (PR #${pr.number} is open)`,
        `Review PR #${pr.number}.`,
      ];
    } else if (partialClaim || labels.some((l) => l.name === LABELS.working)) {
      gh(env, [
        "issue",
        "edit",
        issue,
        "--repo",
        repo,
        "--remove-assignee",
        "@me",
        "--remove-label",
        LABELS.working,
        "--add-label",
        LABELS.ready,
      ]);
      [status, next] = ["handed back", rerun];
    } else {
      [status, next] = [
        `left as is (no ${LABELS.working} label)`,
        `The Claim Gate takes it again once it is ${LABELS.ready}.`,
      ];
    }
  } catch (error) {
    // Nor will the comment carry the reason: show it here.
    return `${lead} Handing #${issue} back failed: ${(error as Error).message.trim()}\n${failure.reason}\nReset it by hand: unassign it, remove ${LABELS.working}, add ${LABELS.ready}. ${rerun}`;
  }

  try {
    gh(
      env,
      ["issue", "comment", issue, "--repo", repo, "--body-file", "-"],
      [
        signature,
        `## ${heading}`,
        ...(failure.reason ? ["```text\n" + failure.reason + "\n```"] : []),
        ...(resets ? [`Usage limit resets ${resets}.`] : []),
        `#${issue} ${status}; ${kept}.${count ? " The next run continues from them." : ""}`,
        next,
      ].join("\n\n"),
    );
  } catch (error) {
    // The comment would have carried the reason: show it here instead.
    return `${lead} #${issue} ${status}, but commenting on it failed: ${(error as Error).message.trim()}\n${failure.reason}\n${next}`;
  }
  return `${lead} #${issue} ${status}; ${kept}. ${next}${alert}`;
}

function stopOn<T extends object>(result: T | Stop): T {
  if (isStop(result)) throw new StopError(result.stop);
  return result;
}

/** A run's `result` event, whatever happened: a StopError or any other error becomes a failed result. Every run ends with exactly one. */
export function resultOf(run: Promise<ResultEvent>): Promise<ResultEvent> {
  return run.catch((error): ResultEvent => {
    if (error instanceof StopError)
      return { type: "result", outcome: "failed", reason: error.message };
    // Unexpected: the whole error for the dev, then its trimmed reason as the result.
    emit({
      type: "message",
      level: "error",
      text: error instanceof Error && error.stack ? error.stack : String(error),
    });
    return {
      type: "result",
      outcome: "failed",
      reason: runFailure(error).reason,
    };
  });
}

/** Runs one issue and returns its `result` event, failed ones past the claim included; throws StopError when it stops before the claim. */
export async function work(
  args: readonly string[],
  env: Record<string, string | undefined>,
  deps: Deps,
): Promise<ResultEvent> {
  const {
    gitBaseUrl = "https://github.com",
    root = process.cwd(),
    devcontainerCli: devcontainer = DEVCONTAINER_CLI,
    logs,
  } = deps;
  // First, so a run that a Drain refuses has done nothing.
  const refused = registerRun(root);
  if (refused) return refused;
  const at = (path: string) => resolve(root, path);
  const read = (path: string) => {
    try {
      return readFileSync(at(path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  // Logs older than 30 days go first.
  try {
    pruneLogs(logs, new Date());
  } catch (error) {
    emit({
      type: "message",
      level: "warning",
      text: `can't delete old logs in ${logs}: ${(error as Error).message}`,
    });
  }
  const { repo, tag, ghToken, clonePath } = stopOn(parseTarget(args, env));
  logContext({ repo });
  const clone = at(clonePath);
  const cloneLimit = envLimit(env, "FACTORY_CLONE_TIMEOUT", LIMITS.network);
  const buildLimit = envLimit(env, "FACTORY_BUILD_TIMEOUT", LIMITS.build);

  // Clone, fetch and the devcontainer checkout move a whole tree, so they share the clone limit and its hint.
  const cloneTimedOut = (error: unknown) =>
    (error as NodeJS.ErrnoException).code === "ETIMEDOUT"
      ? new Error(
          `git timed out after ${cloneLimit.timeout} s: set FACTORY_CLONE_TIMEOUT (seconds) to give it longer`,
        )
      : error;
  const git = (...gitArgs: string[]) => {
    try {
      // git's stdout to stderr: in --events mode stdout carries only events. No prompt: a missing credential fails instead of waiting.
      execFileSync("git", [...CREDENTIALS, ...gitArgs], {
        stdio: ["inherit", 2, 2],
        env: { ...env, FACTORY_GH_TOKEN: ghToken, GIT_TERMINAL_PROMPT: "0" },
        timeout: lease(cloneLimit),
      });
    } catch (error) {
      throw cloneTimedOut(error);
    }
  };
  // Two runs on one Target Repo share its clone, and two clones or fetches into it at once fail.
  // flock(1) locks the open file description this process shares with it, so the lock stays held after flock exits.
  const lockFile = at(lockPath(tag));
  mkdirSync(dirname(lockFile), { recursive: true });
  const lock = openSync(lockFile, "a");
  try {
    try {
      execFileSync("flock", ["3"], {
        stdio: ["ignore", 2, 2, lock],
        timeout: lease(cloneLimit),
      });
    } catch (error) {
      // registerRun() already found flock(1).
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw error;
      throw new StopError(
        `another run on ${repo} holds ${lockFile}; gave up after ${cloneLimit.timeout} s: set FACTORY_CLONE_TIMEOUT (seconds) to wait longer`,
      );
    }
    if (!existsSync(clone)) git("clone", `${gitBaseUrl}/${repo}.git`, clone);
    else git("-C", clone, "fetch", "origin");
    const exclude = `${clone}/.git/info/exclude`;
    if (
      !readFileSync(exclude, { encoding: "utf8", flag: "a+" })
        .split("\n")
        .includes(".sandcastle/")
    ) {
      appendFileSync(exclude, "\n.sandcastle/\n"); // Sandcastle's scratch folder, ignored locally only
    }
  } finally {
    closeSync(lock);
  }
  const ghEnv = { ...env, GH_TOKEN: ghToken };
  pruneBranches(clone, repo, ghEnv);

  // The Target Repo's files as of origin/HEAD, so a stale or dirty working tree never matters.
  // Only a path that isn't in the tree is missing: any other failure stops the run.
  const gitRead = (file: string, gitArgs: string[]) => {
    try {
      return execFileSync("git", ["-C", clone, ...gitArgs], {
        encoding: "utf8",
        stdio: "pipe",
        maxBuffer: MAX_FILE,
        timeout: lease(LIMITS.local),
      });
    } catch (error) {
      const reason =
        (error as NodeJS.ErrnoException).code === "ENOBUFS"
          ? "it's over 64 MiB"
          : (error as Error).message;
      throw new StopError(`can't read ${file} in ${repo}: ${reason}`);
    }
  };
  const has = (file: string) =>
    gitRead(file, ["ls-tree", "--name-only", "origin/HEAD", "--", file]) !== "";
  const plan = stopOn(
    planRun(
      args,
      env,
      { read, exists: (path) => existsSync(at(path)) },
      {
        read: (file) =>
          has(file)
            ? gitRead(file, ["show", `origin/HEAD:${file}`])
            : undefined,
        exists: has,
      },
    ),
  );
  const { issue, fresh, freshCommand } = plan.target;
  logContext({ issue });
  const branch = branchName(issue);

  // Docker's layer cache decides what rebuilds. One identical retry heals network glitches.
  // Output goes to a log of its own, never into memory, which the retry overwrites; a second failure shows its end.
  function build(
    image: string,
    command: string,
    buildArgs: string[],
    {
      input,
      hint,
      action = "build",
    }: { input?: string; hint?: string; action?: "build" | "pull" } = {},
  ) {
    const log = buildLog(logs, { repo, issue, action, image }, new Date());
    mkdirSync(dirname(log), { recursive: true });
    emit({ type: "build", action, image, phase: "start" });
    for (let attempt = 1; ; attempt++) {
      const fd = openSync(log, "w");
      const result = spawnSync(command, buildArgs, {
        input,
        stdio: ["pipe", fd, fd],
        env,
        timeout: lease(buildLimit),
      });
      closeSync(fd);
      if (result.status === 0)
        return emit({ type: "build", action, image, phase: "done" });
      if (attempt === 2) {
        const tail = execFileSync("tail", ["-n", "100", log], {
          encoding: "utf8",
          timeout: lease(LIMITS.local),
        }).trimEnd();
        const timedOut =
          (result.error as NodeJS.ErrnoException | undefined)?.code ===
          "ETIMEDOUT";
        emit({
          type: "build",
          action,
          image,
          phase: "failed",
          log,
          output: [tail, ...(result.error ? [String(result.error)] : [])]
            .filter(Boolean)
            .join("\n"),
          hints: [
            ...(timedOut
              ? [
                  `The ${action} timed out after ${buildLimit.timeout} s: set FACTORY_BUILD_TIMEOUT (seconds) to give it longer.`,
                ]
              : []),
            ...(hint ? [hint] : []),
            ...(fresh ? [] : [`To rebuild from scratch:\n  ${freshCommand}`]),
          ],
        });
        throw new Error(`image ${action} failed twice for ${image}`);
      }
      emit({ type: "build", action, image, phase: "retry" });
    }
  }

  emit({ type: "message", level: "info", text: plan.base.source });
  // A plain git pull brings code, not dependencies: say so rather than report a failed build.
  if (plan.base.devcontainer && !existsSync(devcontainer))
    throw new StopError(
      `${devcontainer} is missing: run \`npm ci\` in the factory checkout`,
    );

  // The Claim Gate and the claim, on the host before anything slow, so the caller knows the claim
  // before an image build or install can fail. The gate refuses unless a human approved the
  // issue (ready-for-agent) and nobody has claimed it (no assignee); any gh failure refuses too.
  // Typed, so the compiler knows the code after a call is unreachable.
  const refuse: (reason: string) => never = (reason) => {
    emit({ type: "claim", issue, claimed: false, reason });
    throw new StopError("claim refused");
  };
  try {
    gh(ghEnv, [
      "issue",
      "view",
      issue,
      "--repo",
      repo,
      "--json",
      "labels,assignees",
      "--jq",
      plan.run.claimGate,
    ]);
    gh(ghEnv, [
      "label",
      "create",
      LABELS.working,
      "--repo",
      repo,
      "--color",
      "FBCA04",
      "--description",
      "An agent is working on this issue",
      "--force",
    ]);
  } catch (error) {
    refuse(ghReason(error));
  }
  const claimEdit = () =>
    gh(ghEnv, [
      "issue",
      "edit",
      issue,
      "--repo",
      repo,
      "--add-assignee",
      "@me",
      "--add-label",
      LABELS.working,
      "--remove-label",
      LABELS.ready,
    ]);
  let partialClaim: string | undefined;
  try {
    claimEdit();
  } catch (error) {
    // gh may have applied some or all of the edit before failing (a timeout, or one of its API calls).
    // Refuse only if none of it landed; else it's a failure past the claim, and the Hand-back undoes it
    // once this run wins the tie: another run's edit may have landed whole.
    if (!claimLanded()) refuse(ghReason(error));
    partialClaim = ghReason(error);
  }
  // Two runs can both pass the gate and both edits succeed, so a claim comment breaks the tie: of
  // those since the issue last got ready-for-agent, the lowest ID wins. A run that can't tell
  // refuses with no Hand-back, which could strip a live winner's claim.
  const run = randomUUID();
  try {
    gh(
      ghEnv,
      ["issue", "comment", issue, "--repo", repo, "--body-file", "-"],
      `${plan.target.signature}\n\n${CLAIM_MARKER}${run} -->\nClaimed by a factory run.`,
    );
  } catch (error) {
    refuse(ghReason(error));
  }
  // This run's claim comment, and the winner: undefined when the issue got ready-for-agent again
  // after our comment (a Hand-back while this run claimed it) and no run has claimed it since.
  const readClaims = () => {
    let live: Claim[] = [];
    let ours: Claim | undefined;
    for (const line of gh(ghEnv, [
      "api",
      `repos/${repo}/issues/${issue}/timeline`,
      "--paginate",
      "--jq",
      CLAIMS,
    ])
      .split("\n")
      .filter(Boolean)) {
      const event = JSON.parse(line) as Claim | { id?: undefined };
      if (event.id === undefined) {
        live = [];
        continue;
      }
      live.push(event);
      if (event.run === run) ours = event;
    }
    // The timeline may lag behind the comment.
    if (!ours)
      throw new Error("this run's claim comment isn't in the issue's timeline");
    return {
      ours,
      winner: live.length
        ? live.reduce((a, b) => (b.id < a.id ? b : a))
        : undefined,
    };
  };
  let claims: ReturnType<typeof readClaims>;
  try {
    claims = readClaims();
  } catch {
    try {
      claims = readClaims();
    } catch (error) {
      refuse(
        `can't read back the claim comments on #${issue}: ${ghReason(error)}`,
      );
    }
  }
  const { ours, winner } = claims;
  const cleanUp = (what: string, args: string[]) => {
    try {
      gh(ghEnv, args);
      return true;
    } catch (error) {
      emit({
        type: "message",
        level: "warning",
        text: `can't ${what}: ${ghReason(error)}`,
      });
      return false;
    }
  };
  if (winner?.run !== run) {
    // The same login is the winner's assignee too. One call that names the login: gh issue edit
    // writes back the whole assignee list it read, which could undo a Hand-back's unassign.
    if (winner?.login !== ours.login)
      cleanUp(`unassign ${ours.login} from #${issue}`, [
        "api",
        "-X",
        "DELETE",
        `repos/${repo}/issues/${issue}/assignees`,
        "-f",
        `assignees[]=${ours.login}`,
      ]);
    cleanUp(`delete claim comment ${ours.id}`, [
      "api",
      "-X",
      "DELETE",
      `repos/${repo}/issues/comments/${ours.id}`,
    ]);
    refuse(
      winner
        ? `another run claimed #${issue} first (claim comment ${winner.id} by ${winner.login})`
        : `#${issue} was handed back while this run was claiming it`,
    );
  }
  if (!partialClaim && !claimIntact(ours.login)) {
    // A Hand-back that landed during the claim edit undid part of it.
    try {
      claimEdit();
    } catch (error) {
      partialClaim = ghReason(error);
    }
  }
  emit({ type: "claim", issue, claimed: true });
  if (partialClaim) {
    // The edit may have left ready-for-agent on, and then the Hand-back's re-add makes no label event
    // to outdate this run's claim comment: the next run would lose the tie to it.
    // If the removal fails, the reason has to say so: the dev line and the Hand-back comment would call for a rerun that can't win.
    const removed = cleanUp(`remove ${LABELS.ready} from #${issue}`, [
      "issue",
      "edit",
      issue,
      "--repo",
      repo,
      "--remove-label",
      LABELS.ready,
    ]);
    const alert = removed
      ? ""
      : `\n${LABELS.ready} may still be on #${issue}, and then claim comment ${ours.id} wins every later tie: delete it before a rerun.`;
    return failedAfterClaim(
      {
        kind: "other",
        agent: false,
        reason: `claiming #${issue} failed partway: ${partialClaim}${alert}`,
        dirty: false,
      },
      {},
      { partialClaim: true, alert },
    );
  }

  // Set once the sandbox is closed: Sandcastle kept its worktree for uncommitted changes.
  let dirty = false;
  // Set once the agent starts: a run that throws from there on still names its agent log.
  let agentLogPath: string | undefined;
  try {
    return await buildAndRun();
  } catch (error) {
    // Past the claim, any failure hands the issue back, so it's never left claimed by a dead run.
    return failedAfterClaim(
      runFailure(error, dirty),
      agentLogPath && existsSync(agentLogPath) ? { log: agentLogPath } : {},
    );
  }

  /**
   * The failed result of a run past the claim. With a usage limit it carries `resets`, and `resetsAt`
   * when that converts. In --events mode the Frontend hands the issue back, so the result keeps the plain
   * reason and adds the kept work; otherwise the factory hands it back and the reason is its line.
   * `partialClaim`: the claim edit itself failed, so the Hand-back mustn't wait for agent:working.
   * `alert`: the end of the reason that the Hand-back's line must keep.
   */
  function failedAfterClaim(
    failure: RunFailure,
    log: { log?: string } = {},
    { partialClaim = false, alert = "" } = {},
  ): ResultEvent {
    const at =
      failure.kind === "usage-limit"
        ? resetsAt(failure.resets, new Date())
        : undefined;
    const usage = {
      ...(failure.kind === "usage-limit" ? { resets: failure.resets } : {}),
      ...(at ? { resetsAt: at } : {}),
    };
    if (!deps.events)
      return {
        type: "result",
        outcome: "failed",
        reason: handBack(failure, {
          clone,
          repo,
          issue,
          branch,
          signature: plan.target.signature,
          env: ghEnv,
          partialClaim,
          alert,
        }),
        ...log,
        ...usage,
      };
    const { kept, any } = keptWork(clone, branch, failure.dirty);
    return {
      type: "result",
      outcome: "failed",
      reason: failure.reason,
      ...log,
      ...usage,
      ...(any ? { kept } : {}),
    };
  }

  /**
   * After a failed claim edit: whether any of it landed. gh makes each change its own API call, so any
   * of them can. Assigned to us, or to nobody but labeled agent:working or no longer ready-for-agent
   * (the Claim Gate just saw it), means it did; assigned only to someone else means another runner claimed it.
   * Unknown if the read-back fails, so it counts as landed: a needless Hand-back beats a stuck claim.
   */
  function claimLanded() {
    try {
      const me = gh(ghEnv, ["api", "user", "--jq", ".login"]).trim();
      const { labels, assignees } = JSON.parse(
        gh(ghEnv, [
          "issue",
          "view",
          issue,
          "--repo",
          repo,
          "--json",
          "labels,assignees",
        ]),
      ) as { labels: { name: string }[]; assignees: { login: string }[] };
      if (assignees.some((a) => a.login === me)) return true;
      const has = (name: string) => labels.some((l) => l.name === name);
      return (
        assignees.length === 0 && (has(LABELS.working) || !has(LABELS.ready))
      );
    } catch {
      return true;
    }
  }

  /** After winning the tie: whether the claim edit's three changes are all on the issue. Unknown if the read fails, so it counts as intact. */
  function claimIntact(login: string) {
    try {
      const { labels, assignees } = JSON.parse(
        gh(ghEnv, [
          "issue",
          "view",
          issue,
          "--repo",
          repo,
          "--json",
          "labels,assignees",
        ]),
      ) as { labels: { name: string }[]; assignees: { login: string }[] };
      const has = (name: string) => labels.some((l) => l.name === name);
      return (
        assignees.some((a) => a.login === login) &&
        has(LABELS.working) &&
        !has(LABELS.ready)
      );
    } catch {
      return true;
    }
  }

  /** Builds the Sandbox Image, runs the agent and returns the run's result. */
  async function buildAndRun(): Promise<ResultEvent> {
    if (plan.base.devcontainer) {
      // devcontainer build sees origin/HEAD, not the clone's working tree. A checkout, not git
      // archive, so export-ignored files are there too; a throwaway index leaves the clone's alone.
      // ponytail: skips submodules and LFS content; check them out properly if a devcontainer needs them
      const { pull } = plan.base.devcontainer;
      if (pull) build(pull, "docker", ["pull", pull], { action: "pull" });
      const scratch = mkdtempSync(join(tmpdir(), "sandcastle-devcontainer-"));
      const workspace = join(scratch, "workspace");
      try {
        mkdirSync(workspace);
        try {
          execFileSync(
            "git",
            [
              "-C",
              clone,
              `--work-tree=${workspace}`,
              "checkout",
              "origin/HEAD",
              "--",
              ".",
            ],
            {
              stdio: "pipe",
              timeout: lease(cloneLimit),
              // The smudge filter would fetch LFS content with the user's credentials, not the factory's.
              env: {
                ...env,
                GIT_INDEX_FILE: join(scratch, "index"),
                GIT_LFS_SKIP_SMUDGE: "1",
              },
            },
          );
        } catch (error) {
          throw cloneTimedOut(error);
        }
        build(plan.base.devcontainer.image, devcontainer, [
          "build",
          "--workspace-folder",
          workspace,
          "--config",
          join(workspace, plan.base.devcontainer.config),
          "--image-name",
          plan.base.devcontainer.image,
          ...(fresh ? ["--no-cache"] : []),
        ]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    // The build context, and where the Package List merge writes, even with no Overrides yet.
    mkdirSync(at(plan.image.context), { recursive: true });
    build(
      plan.image.name,
      "docker",
      [
        // sandcastle-base:* only exists locally, so it can't be pulled; devcontainer build --no-cache refreshed it.
        "build",
        "-t",
        plan.image.name,
        ...(fresh
          ? [...(plan.base.devcontainer ? [] : ["--pull"]), "--no-cache"]
          : []),
        "--build-arg",
        `AGENT_UID=${process.getuid!()}`,
        "--build-arg",
        `AGENT_GID=${process.getgid!()}`,
        "--build-arg",
        `CACHE_DATE=${new Date().toISOString().slice(0, 10)}`,
        "--build-context",
        `factory=${FACTORY_CONTEXT}`,
        "-f",
        "-",
        at(plan.image.context),
      ],
      {
        input: plan.image.dockerfile,
        // A name that passes validation can still not exist in apt, and --fresh never touches the list.
        hint: plan.image.packages.length
          ? `If the failure is in the Package List layer, edit ${at(plan.image.packageList)}`
          : undefined,
      },
    );

    // This run's own dir, mounted into the sandbox, with the record of packages the agent added
    // with add-package, starting empty. Keyed by the claim's run ID, so no other run touches it.
    const runDir = at(`${plan.run.dirs}/${run}`);
    const record = join(runDir, plan.run.record);
    mkdirSync(runDir, { recursive: true });
    let result: SandboxRunResult;
    try {
      writeFileSync(record, "");
      result = await runAgent(runDir);
    } finally {
      try {
        // Also after failed or blocked runs, so the next image keeps what this one was missing.
        // The agent can replace the record with a symlink (to a host file, /dev/zero, ...): read only a regular file.
        const isFile = lstatSync(record, { throwIfNoEntry: false })?.isFile();
        if (!isFile)
          emit({
            type: "message",
            level: "warning",
            text: `not merging ${record}: it isn't a regular file`,
          });
        const merged = mergePackageList(
          read(plan.image.packageList) ?? "",
          isFile ? readFileSync(record, "utf8") : "",
        );
        for (const name of merged.rejected)
          emit({
            type: "message",
            level: "warning",
            text: `not added to Package List, not an apt package name: ${JSON.stringify(name)}`,
          });
        if (merged.added.length) {
          appendFileSync(at(plan.image.packageList), merged.append);
          emit({
            type: "message",
            level: "info",
            text: `added to Package List: ${merged.added.join(" ")}`,
          });
        }
      } finally {
        // A failed removal only warns: it mustn't hide the run's own result or error.
        try {
          rmSync(runDir, { recursive: true, force: true });
        } catch (error) {
          emit({
            type: "message",
            level: "warning",
            text: `can't remove ${runDir}: ${(error as Error).message.trim()}`,
          });
        }
      }
    }

    let pr: string | undefined;
    try {
      const newest = newestPr(repo, branch, ghEnv);
      if (newest?.state === "OPEN") pr = newest.url;
    } catch (error) {
      emit({
        type: "message",
        level: "warning",
        text: `can't look up the PR for ${branch}: ${(error as Error).message.trim()}`,
      });
    }
    const log = result.logFilePath ? { log: result.logFilePath } : {};
    // The agent marks itself blocked with ready-for-human. A failed lookup fails the run: its status would be a guess.
    let blocked = false;
    if (!pr) {
      try {
        const json = gh(ghEnv, [
          "issue",
          "view",
          issue,
          "--repo",
          repo,
          "--json",
          "labels",
        ]);
        blocked = (
          JSON.parse(json) as { labels: { name: string }[] }
        ).labels.some((l) => l.name === LABELS.human);
      } catch (error) {
        return failedAfterClaim(
          {
            kind: "other",
            agent: false,
            reason: `can't check whether #${issue} is blocked: ${(error as Error).message.trim()}`,
            dirty,
          },
          log,
        );
      }
    }
    const event = resultEvent({ ...result, branch }, { pr, blocked });
    if (event.outcome !== "failed") return event;
    // Returned, so the claim succeeded: the agent stopped on its own before finishing.
    return failedAfterClaim(
      { kind: "other", agent: true, reason: event.reason, dirty },
      log,
    );
  }

  /** The agent run, one Step at a time, each announced and leased: start the sandbox, install, run the agent, close the sandbox whatever happened. */
  async function runAgent(runDir: string): Promise<SandboxRunResult> {
    step("sandbox");
    let sandbox: Sandbox;
    try {
      sandbox = await deps.createSandbox({
        // The agent commits on this branch, pushes it and opens a PR. main is protected: PRs only.
        // Sandcastle works in its own worktree, so the clone's working tree is never touched.
        branch,
        baseBranch: "origin/HEAD",
        cwd: clone,
        // Tokens are passed explicitly: Sandcastle only forwards variables named in the Target
        // Repo's .sandcastle/.env, and we keep that file out of Target Repos. Both go in the
        // container's env, never the agent's: sandbox.run() writes an agent's env into the
        // docker exec command line, which any user on the host can read.
        sandbox: (deps.docker ?? docker)({
          imageName: plan.image.name,
          env: {
            GH_TOKEN: plan.target.ghToken,
            CLAUDE_CODE_OAUTH_TOKEN: plan.target.claudeToken,
          },
          mounts: [{ hostPath: runDir, sandboxPath: plan.run.mount }],
        }),
        // Lets git push over HTTPS with GH_TOKEN.
        hooks: {
          sandbox: { onSandboxReady: [{ command: "gh auth setup-git" }] },
        },
      });
    } catch (error) {
      // It may not be the image (a branch conflict, Docker down), so the hint stays an "if".
      if (!fresh)
        emit({
          type: "message",
          level: "error",
          text: `The sandbox didn't start. If the error above is about the image, rebuild it from scratch:\n  ${freshCommand}`,
        });
      throw error;
    }
    try {
      if (plan.run.installCommands.length) {
        const signal = AbortSignal.timeout(step("install"));
        // A failed install never stops the run: the prompt hands INSTALL_FAILED to the agent.
        const ok = await sandbox
          .exec(installScript(plan.run.installCommands, plan.run.mount), {
            signal,
          })
          .then(
            ({ exitCode }) => exitCode === 0,
            (error) => {
              if (!signal.aborted) throw error;
              appendFileSync(
                join(runDir, plan.run.installFailed),
                `install timed out after ${LIMITS.install.timeout} s\n`,
              );
              return false;
            },
          );
        emit({ type: "install", ok });
      }

      // No session capture: the agent log has it all, and the factory never resumes a session.
      const agent = claudeCode(MODEL, { captureSessions: false });
      agentLogPath = agentLog(
        logs,
        { repo, issue, agent: agent.name, model: MODEL },
        new Date(),
      );
      step("agent", { agent: agent.name, model: MODEL, log: agentLogPath });
      // Sandcastle resets its idle timer on every line the agent prints, most of which aren't relayed: renew the lease at most once a minute.
      let renewed = Date.now();
      return await sandbox.run({
        name: `${repo}#${issue}`,
        idleTimeoutSeconds: LIMITS.agent.timeout,
        agent,
        promptFile: PROMPT,
        // The agent log, written as the agent works; verbose adds its raw output lines, so tool results are in it too.
        // The agent's text and tool calls also reach the console as plain lines.
        logging: {
          type: "file",
          path: agentLogPath,
          verbose: true,
          onAgentStreamEvent: (event) => {
            if (event.type === "text") {
              // The signal is for Sandcastle, not the dev.
              const text = event.message.replaceAll(COMPLETION_SIGNAL, "");
              if (text.trim()) emit({ type: "text", text });
            } else if (event.type === "toolCall")
              emit({
                type: "toolCall",
                name: event.name,
                args: event.formattedArgs,
              });
            if (Date.now() - renewed > 60_000) {
              lease(LIMITS.agent);
              renewed = Date.now();
            }
          },
        },
        promptArgs: {
          ISSUE_NUMBER: issue,
          PACKAGES_ADDED: `${plan.run.mount}/${plan.run.record}`,
          INSTALL_FAILED: `${plan.run.mount}/${plan.run.installFailed}`,
          SIGNATURE: plan.target.signature,
        },
        maxIterations: 1,
        completionSignal: COMPLETION_SIGNAL,
      });
    } finally {
      // A failed close only warns: it mustn't hide the run's own result or error.
      step("close");
      try {
        dirty = Boolean((await sandbox.close()).preservedWorktreePath);
      } catch (error) {
        emit({
          type: "message",
          level: "warning",
          text: `can't close the sandbox: ${(error as Error).message.trim()}`,
        });
      }
    }
  }
}
