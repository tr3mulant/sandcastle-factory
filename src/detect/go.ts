import { allows } from "../versions.ts";
import { type Detected, type Files, toolchainOnly } from "./stack.ts";

/** Official golang images (releases still maintained), oldest first. */
const GO_VERSIONS = ["1.26", "1.27"];

export function detectGo(
  { read }: Files,
  overridePath: string,
): Detected | undefined {
  const goMod = read("go.mod");
  if (goMod === undefined) return;
  const install = "go mod download";
  // A minimum: newer Go builds older modules, so take the lowest supported release at or above it.
  const declared = (goMod.match(/^toolchain\s+go(\d+\.\d+)/m) ??
    goMod.match(/^go\s+(\d+\.\d+)/m))?.[1];
  const go =
    declared === undefined
      ? GO_VERSIONS.at(-1)
      : GO_VERSIONS.find((v) => allows(`>=${declared}`, v));
  if (!go) {
    return {
      stop: `no supported Go (${GO_VERSIONS.join(", ")}) matches go.mod "${declared}": ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  const image = `golang:${go}-trixie`;
  return {
    summary: `go ${go}`,
    from: image,
    copy: [
      `COPY --from=${image} /usr/local/go /usr/local/go`,
      'ENV PATH="/usr/local/go/bin:$PATH"',
    ],
    lines: [],
    install,
  };
}
