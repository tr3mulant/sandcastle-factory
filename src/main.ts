import { run } from "@ai-hero/sandcastle";
import { emit, type ResultEvent } from "./events.ts";
import { runFailure } from "./run-failure.ts";
import { StopError, work } from "./work.ts";

const result = await work(process.argv.slice(2), process.env, { run }).catch((error): ResultEvent => {
  // Every run ends with exactly one result event, whatever happened.
  if (error instanceof StopError) return { type: "result", ok: false, reason: error.message };
  // Unexpected: the whole error for the dev, then its trimmed reason as the result.
  emit({ type: "message", level: "error", text: error instanceof Error && error.stack ? error.stack : String(error) });
  return { type: "result", ok: false, reason: runFailure(error).reason };
});
emit(result);
if (!result.ok) process.exitCode = 1;
