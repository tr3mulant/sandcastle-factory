import type { Stop } from "../stop.ts";

// One file's text, or undefined when it doesn't exist.
export type Reader = (file: string) => string | undefined;
// A Target Repo's files. exists() reads nothing, so a lockfile's size never matters.
export type Files = { read: Reader; exists: (file: string) => boolean };

// One detected Stack. The first in STACK_PRIORITY gives the FROM and runs its lines; every other
// Stack comes in through copy (a multi-stage COPY --from its official image), then its lines.
// install is its dependency install, if any; a stop keeps it, since an Override can still run it.
export type Stack = { summary: string; from: string; lines: string[]; copy?: string[]; install?: string };
export type Detected = Stack | (Stop & { install?: string });
export type Detector = (files: Files, overridePath: string) => Detected | undefined;

export const toolchainOnly = (overridePath: string) => `write a toolchain-only Dockerfile at ${overridePath}`;
