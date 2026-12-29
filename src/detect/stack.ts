import type { Stop } from "../stop.ts";

/** One file's text, or undefined when it doesn't exist. */
export type Reader = (file: string) => string | undefined;
/** A Target Repo's files (or the factory checkout's). */
export type Files = {
  read: Reader;

  /** Reads nothing, so a lockfile's size never matters. */
  exists: (file: string) => boolean;
};

/** One detected Stack. The first in STACK_PRIORITY gives the FROM and runs its lines. */
export type Stack = {
  summary: string;
  from: string;
  lines: string[];

  /** How a Stack that isn't first comes in (a multi-stage COPY --from its official image), before its lines. */
  copy?: string[];

  /** Its dependency install, if any; a stop keeps it, since an Override can still run it. */
  install?: string;
};
export type Detected = Stack | (Stop & { install?: string });
export type Detector = (
  files: Files,
  overridePath: string,
) => Detected | undefined;

export const toolchainOnly = (overridePath: string) =>
  `write a toolchain-only Dockerfile at ${overridePath}`;
