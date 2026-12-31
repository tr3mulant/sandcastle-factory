import type { SandboxRunResult } from "@ai-hero/sandcastle";
import { appendFileSync, mkdirSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { factoryLog } from "./logs.ts";
import { LABELS } from "./state.ts";

/** The Frontend Protocol major the --events stream speaks: its first line, and the schema in docs/frontend-protocol.schema.json. */
export const PROTOCOL = 2;

/**
 * One thing a run reports, as plain JSON-serializable data. `render` turns it into a console line,
 * `jsonLine` into a line of the --events stream. docs/frontend-protocol.schema.json is the reference.
 */
export type RunEvent =
  | { type: "version"; protocol: typeof PROTOCOL }

  /** The longest silence on stdout, in seconds, until the next line. Never printed in console mode. */
  | { type: "lease"; within: number }
  | { type: "message"; level: "info" | "warning" | "error"; text: string }
  | {
      type: "build";
      action: "build" | "pull";
      image: string;
      phase: "start" | "retry" | "done";
    }
  | {
      type: "build";
      action: "build" | "pull";
      image: string;
      phase: "failed";

      /** The end of the build's output, and why the command couldn't run if it couldn't. */
      output: string;

      /** The full build output. */
      log: string;

      /** What the dev can do next: edit the Package List, rebuild with --fresh. */
      hints: string[];
    }

  /** The run took the Claim. A Frontend hands back a run that died only after this. Never printed in console mode. */
  | { type: "held"; issue: string }
  | { type: "claim"; issue: string; claimed: true }
  | { type: "claim"; issue: string; claimed: false; reason: string }

  /** The agent run moved to this Step. A Frontend shows a `name` it doesn't know as plain text. */
  | { type: "step"; name: Step }
  | { type: "install"; ok: boolean }
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; args: string }
  | {
      type: "result";
      outcome: "pr_opened";
      branch: string;
      commits: number;
      pr: string;
      log?: string;
    }
  | {
      type: "result";
      outcome: "blocked";
      branch: string;
      commits: number;
      log?: string;
    }
  | {
      type: "result";
      outcome: "failed";
      reason: string;
      log?: string;

      /** When Claude's usage limit resets, as Claude says it. Set only past the claim. */
      resets?: string;

      /** `resets` as ISO 8601 UTC, when it converts: the console prints it as `resets-at=`. */
      resetsAt?: string;

      /** --events only: the unpushed commits and uncommitted changes the run left, as one line. */
      kept?: string;

      /** Set only when a Drain refused the start: nothing changed, and a later start can succeed. */
      retryable?: true;
    };

/** How long one kind of subprocess call may run (`timeout`), and the lease the factory declares before it (`within`), in seconds. timeout < within. */
export type Limit = { timeout: number; within: number };

/**
 * The limit per kind of call: git over the network, an image build or pull, local git and `tail`, `gh`, then the agent
 * run's Steps: the sandbox's start, the install, the agent's idle timeout and the sandbox's close. FACTORY_CLONE_TIMEOUT and FACTORY_BUILD_TIMEOUT override the first two.
 */
export const LIMITS = {
  network: { timeout: 300, within: 360 },
  build: { timeout: 1800, within: 1860 },
  local: { timeout: 60, within: 90 },
  gh: { timeout: 60, within: 90 },
  // Sandcastle's own timeouts: the worktree 30 s, the container 120 s, each git setup command 10 s, then gh auth setup-git.
  sandbox: { timeout: 240, within: 300 },
  install: { timeout: 600, within: 660 },
  agent: { timeout: 600, within: 900 },
  // Sandcastle sets no timeout on close: docker stop (10 s, sleep ignores SIGTERM), then deleting the worktree with its
  // installed dependencies. Measured on NVMe: 13 s with 300k files, 19 s with 1M files and 8 GB. The rest is headroom for a
  // slower disk; a close past it is stuck.
  close: { timeout: 300, within: 360 },
} satisfies Record<string, Limit>;

/** Declares the lease for one call with this limit, right before it starts. Returns the call's timeout in ms. */
export function lease(limit: Limit): number {
  emit({ type: "lease", within: limit.within });
  return limit.timeout * 1000;
}

/** The last event of every run. */
export type ResultEvent = Extract<RunEvent, { type: "result" }>;

/** The console line for each Step. Every Step needs a limit of the same name in LIMITS. */
const STEPS = {
  sandbox: "starting the sandbox",
  install: "installing dependencies",
  agent: "starting the agent",
  close: "closing the sandbox",
} as const;

/** One stage of the agent run. */
export type Step = keyof typeof STEPS;

/** Announces a Step and declares its lease, right before it starts; `logOnly` goes to the factory log alone. Returns the Step's timeout in ms. */
export function step(name: Step, logOnly?: Record<string, string>): number {
  emit({ type: "step", name }, logOnly);
  return lease(LIMITS[name]);
}

/** The longest tool argument a console line shows. */
const MAX_ARGS = 120;

/**
 * The `result` event of a run that returned. An open PR from its branch means it opened one; else the
 * issue labeled ready-for-human means the agent marked itself blocked; else it failed. The agent
 * signals completion in both good cases, so without a signal it stopped before it finished.
 */
export function resultEvent(
  result: Pick<
    SandboxRunResult,
    "commits" | "completionSignal" | "logFilePath"
  > & { branch: string },
  { pr, blocked }: { pr?: string; blocked: boolean },
): ResultEvent {
  const { branch } = result;
  const commits = result.commits.length;
  const log = result.logFilePath ? { log: result.logFilePath } : {};
  if (pr)
    return {
      type: "result",
      outcome: "pr_opened",
      branch,
      commits,
      pr,
      ...log,
    };
  if (blocked)
    return { type: "result", outcome: "blocked", branch, commits, ...log };
  const what = result.completionSignal
    ? `finished without opening a PR or marking the issue ${LABELS.human}`
    : "stopped without finishing";
  return {
    type: "result",
    outcome: "failed",
    reason: `the agent ${what} (${plural(commits, "commit")} on ${branch})`,
    ...log,
  };
}

/** `n` and the noun, plural unless `n` is 1: "1 commit", "0 commits". */
export function plural(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The process exit code for a run's result: 75 (EX_TEMPFAIL) for a usage limit, so a scheduler can back off. */
export function exitCode(result: ResultEvent): number {
  if (result.outcome !== "failed") return 0;
  return result.resets ? 75 : 1;
}

/** The --events line for an event: its type, when it happened, then its payload. */
export function jsonLine(event: RunEvent, ts = new Date()): string {
  const { type, ...payload } = event;
  return JSON.stringify({ type, ts: ts.toISOString(), ...payload });
}

/** The console text for an event. A `text` event is a chunk of the agent's prose, not a whole line. */
export function render(event: RunEvent): string {
  switch (event.type) {
    case "version":
      return `Frontend Protocol v${event.protocol}`;
    case "lease":
    case "held":
      return "";
    case "message":
      return event.level === "warning" ? `warning: ${event.text}` : event.text;
    case "build":
      switch (event.phase) {
        case "start":
          return event.action === "pull"
            ? `pulling image ${event.image}`
            : `building image ${event.image} (a first build can take a few minutes)`;
        case "retry":
          return `image ${event.action} failed for ${event.image}, retrying once`;
        case "done":
          return event.action === "pull"
            ? `pulled ${event.image}`
            : `image ready: ${event.image}`;
        case "failed":
          return [
            event.output,
            `image ${event.action} failed twice for ${event.image}. Full output: ${event.log}`,
            ...event.hints,
          ]
            .filter(Boolean)
            .join("\n");
      }
    case "claim":
      return event.claimed
        ? `claimed #${event.issue}`
        : `#${event.issue} not claimed: ${event.reason}`;
    case "step":
      return STEPS[event.name];
    case "install":
      return event.ok ? "install ok" : "install failed, handed to the agent";
    case "text":
      return event.text;
    case "toolCall": {
      const [first = ""] = event.args.split("\n");
      const short =
        first.length > MAX_ARGS || first !== event.args.trimEnd()
          ? `${first.slice(0, MAX_ARGS)}…`
          : first;
      return `▸ ${event.name}: ${short}`;
    }
    case "result":
      return event.outcome === "failed"
        ? `failed: ${event.reason}${event.log ? `. Log: ${event.log}` : ""}${event.resetsAt ? `\nresets-at=${event.resetsAt}` : ""}`
        : `done: ${event.outcome === "pr_opened" ? `PR ${event.pr}` : "no PR"} (${plural(event.commits, "commit")} on ${event.branch})`;
  }
}

/** Whether the agent's prose left the console mid-line. */
let midLine = false;

/** Where --events mode writes its JSON lines: the real stdout. Unset in console mode. */
let jsonOut: ((line: string) => void) | undefined;

/** Sends every event from here on to `write` as a JSON line, starting with the `version` line and a `lease`; no `write` is console mode. */
export function eventsTo(write?: (line: string) => void) {
  jsonOut = write;
  if (!write) return;
  // Not emit(): if the factory log can't be written, logging `version` emits a warning, which must come after `version` and its lease.
  const version: RunEvent = { type: "version", protocol: PROTOCOL };
  const ts = new Date();
  write(jsonLine(version, ts));
  lease(LIMITS.local);
  log(version, ts);
}

/**
 * Switches to --events mode: every event becomes a JSON line on stdout, `version` first, and anything
 * else this process writes to stdout goes to stderr, so stdout holds nothing but events.
 */
export function jsonEvents() {
  eventsTo((line) => writeAll(`${line}\n`));
  process.stdout.write = process.stderr.write.bind(
    process.stderr,
  ) as typeof process.stdout.write;
}

/**
 * Writes `text` to fd 1 before returning, so a line emitted right before a blocking call is out.
 * Touching process.stdout makes a pipe non-blocking, so a full pipe throws EAGAIN: wait 10 ms and go on from where it stopped.
 */
function writeAll(text: string) {
  const buffer = Buffer.from(text);
  for (let written = 0; written < buffer.length;) {
    try {
      written += writeSync(1, buffer, written);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** The factory log's folder, the run's repo and issue once known, and whether a failed write has warned. Unset: no factory log. */
let factory:
  | {
      logs: string;
      context: { repo?: string; issue?: string };
      warned: boolean;
    }
  | undefined;

/** Appends every event from here on to the factory log under `logs`, starting a run with no repo or issue. */
export function logTo(logs: string) {
  factory = { logs, context: {}, warned: false };
}

/** Adds the run's repo, then its issue, to every factory log line from here on. */
export function logContext(fields: { repo: string } | { issue: string }) {
  if (factory) Object.assign(factory.context, fields);
}

/** Events the factory log leaves out: a lease is only for the Frontend, and the agent log has the agent's text and tool calls. */
const UNLOGGED = new Set<RunEvent["type"]>(["lease", "text", "toolCall"]);

/**
 * Appends the event to the factory log as its --events fields plus the run's context and `logOnly`, in one write, so
 * concurrent runs don't split each other's lines. A failed write warns once and the run carries on.
 */
function log(event: RunEvent, ts: Date, logOnly?: Record<string, string>) {
  if (!factory || UNLOGGED.has(event.type)) return;
  const { type, ...payload } = event;
  const path = factoryLog(factory.logs, ts);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      `${JSON.stringify({ type, ts: ts.toISOString(), ...factory.context, ...payload, ...logOnly })}\n`,
    );
  } catch (error) {
    if (factory.warned) return;
    // Set first: the warning is logged too, and fails the same way.
    factory.warned = true;
    emit({
      type: "message",
      level: "warning",
      text: `can't write the factory log ${path}: ${(error as Error).message}`,
    });
  }
}

/** The only way a run reports progress: prints the event, problems on stderr; or its JSON line. Either way the factory log gets it, with `logOnly`. */
export function emit(event: RunEvent, logOnly?: Record<string, string>) {
  const ts = new Date();
  log(event, ts, logOnly);
  if (jsonOut) return jsonOut(jsonLine(event, ts));
  if (event.type === "lease" || event.type === "held") return;
  const out = render(event);
  if (event.type === "text") {
    process.stdout.write(out);
    midLine = !out.endsWith("\n");
    return;
  }
  if (midLine) process.stdout.write("\n");
  midLine = false;
  const problem =
    (event.type === "message" && event.level !== "info") ||
    (event.type === "build" && event.phase === "failed") ||
    (event.type === "result" && event.outcome === "failed");
  (problem ? console.error : console.log)(out);
}
