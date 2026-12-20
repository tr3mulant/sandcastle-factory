import { createSandbox } from "@ai-hero/sandcastle";
import { emit, exitCode, jsonEvents } from "./events.ts";
import { resultOf, work } from "./work.ts";

const args = process.argv.slice(2);
const events = args.includes("--events");
if (events) jsonEvents();

const result = await resultOf(work(args.filter((a) => a !== "--events"), process.env, { createSandbox, events }));
emit(result);
process.exitCode = exitCode(result);
