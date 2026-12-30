import type { Stop } from "./stop.ts";

/** A Debian package name, as apt takes it. Names end up in a RUN line, so nothing else gets through. */
const APT_NAME = /^[a-z0-9][a-z0-9+.-]*[a-z0-9+.]$/;

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
/** One name per line; # comments ignored. The record has no comments: a # line there is rejected. */
const listNames = (text: string) =>
  lines(text).filter((l) => !l.startsWith("#"));

/** The dev's Package List: anything that isn't a Debian package name stops the run. */
export function parsePackageList(text: string, path: string): string[] | Stop {
  const names = listNames(text);
  const bad = names.find((n) => !APT_NAME.test(n));
  return bad === undefined
    ? names
    : { stop: `${path}: not an apt package name: ${bad}` };
}

/**
 * The Package List merge: the trust boundary for the run's record, which the agent's user can
 * write. Returns the valid new names as text to append after the dev's lines, untouched; reports
 * anything else. An append, not a rewrite, so two runs merging at once both keep their names.
 */
export function mergePackageList(
  list: string,
  record: string,
): { append: string; added: string[]; rejected: string[] } {
  const known = new Set(listNames(list));
  const added: string[] = [];
  const rejected: string[] = [];
  for (const name of lines(record)) {
    if (!APT_NAME.test(name)) rejected.push(name);
    else if (!known.has(name)) {
      known.add(name);
      added.push(name);
    }
  }
  if (!added.length) return { append: "", added, rejected };
  return {
    append: `${list && !list.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`,
    added,
    rejected,
  };
}
