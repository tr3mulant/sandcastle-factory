import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** How long a log is kept after its last write. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** `now` in UTC to the second, safe in a file name and sorting by time: 2026-12-20T143005Z. */
export function stamp(now: Date) {
  return now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "");
}

/** A model ID or image name as part of a file name: `/` and `:` become `-`. */
const safe = (name: string) => name.replace(/[/:]/g, "-");

/** The factory log of `now`'s UTC day, shared by every run: <logs>/factory/2026-12-20.log. */
export function factoryLog(logs: string, now: Date) {
  return join(logs, "factory", `${now.toISOString().slice(0, 10)}.log`);
}

/** One agent run's log: <logs>/agents/<owner>/<repo>/<stamp>-<issue>-<agent>-<model>.log. */
export function agentLog(
  logs: string,
  {
    repo,
    issue,
    agent,
    model,
  }: { repo: string; issue: string; agent: string; model: string },
  now: Date,
) {
  return join(
    logs,
    "agents",
    repo,
    `${stamp(now)}-${issue}-${agent}-${safe(model)}.log`,
  );
}

/** One image build's or pull's log: <logs>/builds/<owner>/<repo>/<stamp>-<issue>-<action>-<image>.log. */
export function buildLog(
  logs: string,
  {
    repo,
    issue,
    action,
    image,
  }: { repo: string; issue: string; action: "build" | "pull"; image: string },
  now: Date,
) {
  return join(
    logs,
    "builds",
    repo,
    `${stamp(now)}-${issue}-${action}-${safe(image)}.log`,
  );
}

/**
 * Deletes the regular `.log` files under `logs` last modified over 30 days before `now`. Never follows a symlink,
 * so it deletes nothing outside `logs`; a missing `logs`, or one that isn't a real directory, is left alone. Throws on failure.
 */
export function pruneLogs(logs: string, now: Date) {
  if (!lstatSync(logs, { throwIfNoEntry: false })?.isDirectory()) return;
  // Not readdirSync's `recursive`: it descends into symlinked directories. A Dirent's type is the entry's own, unfollowed.
  for (const entry of readdirSync(logs, { withFileTypes: true })) {
    const path = join(logs, entry.name);
    if (entry.isDirectory()) pruneLogs(path, now);
    else if (
      entry.isFile() &&
      entry.name.endsWith(".log") &&
      now.getTime() -
        (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >
        KEEP_MS
    )
      rmSync(path, { force: true });
  }
}
