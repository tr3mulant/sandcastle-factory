import type { RunResult } from "@ai-hero/sandcastle";

/**
 * One thing a run reports, as plain JSON-serialisable data. `render` turns it into a console line;
 * a later JSON-lines mode is a second renderer over the same events.
 */
export type RunEvent =
  | { type: "message"; level: "info" | "warning" | "error"; text: string }
  | { type: "build"; action: "build" | "pull"; image: string; phase: "start" | "retry" | "done" }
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
  | { type: "claim"; issue: string; claimed: true }
  | { type: "claim"; issue: string; claimed: false; reason: string }
  | { type: "install"; ok: boolean }
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; args: string }
  | { type: "result"; ok: true; branch: string; commits: number; pr?: string }
  | { type: "result"; ok: false; reason: string };

/** The last event of every run. */
export type ResultEvent = Extract<RunEvent, { type: "result" }>;

/** The longest tool argument a console line shows. */
const MAX_ARGS = 120;

/** The `result` event of a run that returned: its branch, its commit count and its open PR, if any. */
export function resultEvent(result: Pick<RunResult, "branch" | "commits">, pr?: string): ResultEvent {
  return { type: "result", ok: true, branch: result.branch, commits: result.commits.length, ...(pr ? { pr } : {}) };
}

/** The console text for an event. A `text` event is a chunk of the agent's prose, not a whole line. */
export function render(event: RunEvent): string {
  switch (event.type) {
    case "message":
      return event.text;
    case "build":
      switch (event.phase) {
        case "start":
          return event.action === "pull" ? `pulling image ${event.image}` : `building image ${event.image} (a first build can take a few minutes)`;
        case "retry":
          return `image ${event.action} failed for ${event.image}, retrying once`;
        case "done":
          return event.action === "pull" ? `pulled ${event.image}` : `image ready: ${event.image}`;
        case "failed":
          return [event.output, `image ${event.action} failed twice for ${event.image}. Full output: ${event.log}`, ...event.hints].filter(Boolean).join("\n");
      }
    case "claim":
      return event.claimed ? `claimed #${event.issue}` : `#${event.issue} not claimed: ${event.reason}`;
    case "install":
      return event.ok ? "install ok" : "install failed, handed to the agent";
    case "text":
      return event.text;
    case "toolCall": {
      const [first = ""] = event.args.split("\n");
      const short = first.length > MAX_ARGS || first !== event.args.trimEnd() ? `${first.slice(0, MAX_ARGS)}…` : first;
      return `▸ ${event.name}: ${short}`;
    }
    case "result":
      return event.ok
        ? `done: ${event.pr ? `PR ${event.pr}` : "no PR"} (${event.commits} commit${event.commits === 1 ? "" : "s"} on ${event.branch})`
        : `failed: ${event.reason}`;
  }
}

/** Whether the agent's prose left the console mid-line. */
let midLine = false;

/** The only way a run reports progress: prints the event, problems on stderr. */
export function emit(event: RunEvent) {
  const out = render(event);
  if (event.type === "text") {
    process.stdout.write(out);
    midLine = !out.endsWith("\n");
    return;
  }
  if (midLine) process.stdout.write("\n");
  midLine = false;
  const problem = (event.type === "message" && event.level !== "info") || (event.type === "build" && event.phase === "failed") || (event.type === "result" && !event.ok);
  (problem ? console.error : console.log)(out);
}
