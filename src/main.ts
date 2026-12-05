import { run } from "@ai-hero/sandcastle";
import { StopError, work } from "./work.ts";

await work(process.argv.slice(2), process.env, { run }).catch((error) => {
  if (!(error instanceof StopError)) throw error;
  console.error(error.message);
  process.exit(1);
});
