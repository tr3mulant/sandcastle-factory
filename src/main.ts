import { createSandbox } from "@ai-hero/sandcastle";
import { resolve } from "node:path";
import { emit, exitCode, jsonEvents, logTo } from "./events.ts";
import { resultOf, work } from "./work.ts";

const args = process.argv.slice(2);
const events = args.includes("--events");
// Before the first event, so the factory log has the `version` line too.
const logs = resolve(".logs");
logTo(logs);
if (events) jsonEvents();

const result = await resultOf(
  work(
    args.filter((a) => a !== "--events"),
    process.env,
    { createSandbox, events, logs },
  ),
);
emit(result);
process.exitCode = exitCode(result);
