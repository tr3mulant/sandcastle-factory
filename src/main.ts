import { run } from "@ai-hero/sandcastle";
import { emit, exitCode, jsonEvents, type ResultEvent } from "./events.ts";
import { runFailure } from "./run-failure.ts";
import { StopError, work } from "./work.ts";

const args = process.argv.slice(2);
// --events: the run's events as JSON lines on stdout, for tidepool; everything else on stderr.
const events = args.includes("--events");
if (events) jsonEvents();

let stop: StopError | undefined;
const result = await work(args.filter((a) => a !== "--events"), process.env, { run, events }).catch((error): ResultEvent => {
  // Every run ends with exactly one result event, whatever happened.
  if (error instanceof StopError) {
    stop = error;
    return { type: "result", outcome: "failed", reason: error.message };
  }
  // Unexpected: the whole error for the dev, then its trimmed reason as the result.
  emit({ type: "message", level: "error", text: error instanceof Error && error.stack ? error.stack : String(error) });
  return { type: "result", outcome: "failed", reason: runFailure(error).reason };
});
emit(result);
const at = stop?.resetsAt ?? (result.outcome === "failed" ? result.resetsAt : undefined);
if (at) console.error(`resets-at=${at}`);
process.exitCode = stop?.exitCode ?? exitCode(result);
