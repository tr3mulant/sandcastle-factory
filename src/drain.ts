import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { plural, type ResultEvent } from "./events.ts";
import { STATE_VERSION } from "./state.ts";

/**
 * The Drain (ADR 0002), from the state folder: sync.sh holds it exclusive while it drains, with the
 * old State Version written in it. The path can never change, not even with a State Version bump:
 * every State Version has to agree on it.
 */
export const DRAIN_LOCK = ".drain/drain.lock";

/**
 * The lock every run on State Version `n` holds shared for its whole life, from the state folder.
 * The path can never change, not even with a State Version bump: every State Version has to agree on it.
 */
export const stateLock = (n: number) => `.drain/state-${n}.lock`;

/**
 * Registers this run on its State Version, unless a sync holds the Drain. Returns undefined when the
 * run may go on, else the failed result to end it with: retryable when a Drain refused it.
 */
export function registerRun(
  root: string,
  stateVersion = STATE_VERSION,
): ResultEvent | undefined {
  const at = (path: string) => resolve(root, path);
  mkdirSync(at(".drain"), { recursive: true });
  // Never closed: held until the process exits, so a killed run releases it too. Node opens it
  // close-on-exec, so no child inherits it.
  const state = openSync(at(stateLock(stateVersion)), "a");
  try {
    // Lock first, check second: a run that checked first could lock after the sync saw no holder.
    // Only a sync that drained this State Version holds its lock exclusive, so a refusal is a Drain
    // too. Waiting instead would deadlock: that sync's cleanup waits for this run's Launcher.
    if (flock(state, "-sn")) {
      const drain = openSync(at(DRAIN_LOCK), "a");
      const free = flock(drain, "-sn");
      closeSync(drain);
      if (free) return undefined;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      type: "result",
      outcome: "failed",
      reason: `flock(1) not found: ${process.platform === "darwin" ? "run brew install flock" : "install util-linux"}, the factory needs it for its locks`,
    };
  }
  closeSync(state);
  // Empty when the sync hasn't written it yet.
  const old = readFileSync(at(DRAIN_LOCK), {
    encoding: "utf8",
    flag: "a+",
  }).trim();
  const runs = /^\d+$/.test(old) ? holders(at(stateLock(Number(old)))) : NaN;
  const what = Number.isNaN(runs)
    ? "its live runs"
    : `${plural(runs, "run")} on State Version ${old}`;
  return {
    type: "result",
    outcome: "failed",
    reason: `the factory is updating: a sync waits for ${what} to end; start this run again when the sync ends`,
    retryable: true,
  };
}

/** Takes a lock with flock(1) on the open file description `fd` shares with it, so the lock outlives flock. False when refused. */
function flock(fd: number, flag: "-sn"): boolean {
  const { status, error } = spawnSync("flock", [flag, "3"], {
    stdio: ["ignore", 2, 2, fd],
  });
  if (error) throw error;
  return status === 0;
}

/** The shared holders of the lock file at `path`, as sync.sh counts them; NaN when lslocks can't tell. */
function holders(path: string): number {
  try {
    const id = execFileSync("stat", ["-c", "%Hd:%Ld %i", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // READ: the sync's own exclusive lock, held or waited for, is no run.
    return execFileSync("lslocks", ["-rn", "-o", "MAJ:MIN,INODE,MODE"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter((line) => line === `${id} READ`).length;
  } catch {
    return NaN;
  }
}
