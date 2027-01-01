import { createSandbox } from "@ai-hero/sandcastle";
import { resolve } from "node:path";
import { clearClaim } from "./claim.ts";
import { emit, exitCode, jsonEvents, logTo } from "./events.ts";
import { isStop } from "./stop.ts";
import { parseClearClaim } from "./target.ts";
import { resultOf, work } from "./work.ts";

const args = process.argv.slice(2);
if (args.includes("--clear-claim")) {
  // Starts no run, so no Drain refuses it: no event stream, no factory log, only stderr and the exit code.
  const target = parseClearClaim(args, process.env);
  const failure = isStop(target)
    ? target.stop
    : clearClaim(target.repo, target.issue, {
        ...process.env,
        GH_TOKEN: target.ghToken,
      });
  if (failure) console.error(failure);
  process.exitCode = failure ? 1 : 0;
} else {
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
}
