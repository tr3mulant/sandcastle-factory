import { detectGo } from "./detect/go.ts";
import { detectNode } from "./detect/node.ts";
import { detectPhp } from "./detect/php.ts";
import { detectPython } from "./detect/python.ts";
import {
  type Detected,
  type Detector,
  type Stack,
  toolchainOnly,
} from "./detect/stack.ts";
import { isStop, type Stop } from "./stop.ts";

export const STACK_PRIORITY: Detector[] = [
  detectPhp,
  detectPython,
  detectGo,
  detectNode,
];

/** Installed in every Detection image so typical native builds work without an Override. */
const SYSTEM_LIBRARIES = [
  "build-essential",
  "pkg-config",
  "git",
  "curl",
  "ca-certificates",
  "unzip",
  "zip",
  "libssl-dev",
  "zlib1g-dev",
  "libzip-dev",
  "libicu-dev",
  "libxml2-dev",
  "libxslt1-dev",
  "libonig-dev",
  "libcurl4-openssl-dev",
  "libsqlite3-dev",
  "libpq-dev",
  "default-libmysqlclient-dev",
  "libffi-dev",
  "libyaml-dev",
  "libreadline-dev",
  "libbz2-dev",
  "liblzma-dev",
  "libgmp-dev",
  "libsodium-dev",
  "libpng-dev",
  "libjpeg-dev",
  "libfreetype-dev",
  "libwebp-dev",
  "libmagickwand-dev",
];

/** The Base Image Detection builds: the top Stack's FROM, every other Stack copied in. */
export function detectionBase(
  repo: string,
  overridePath: string,
  detected: Detected[],
): { dockerfile: string; source: string } | Stop {
  const stacks: Stack[] = [];
  for (const d of detected) {
    if (isStop(d)) return { stop: d.stop };
    stacks.push(d);
  }
  if (!stacks.length)
    return {
      stop: `no Base Image for ${repo}: ${toolchainOnly(overridePath)}`,
    };
  const [top, ...rest] = stacks;
  const lines = [
    `FROM ${top.from}`,
    `RUN apt-get update && apt-get install -y --no-install-recommends ${SYSTEM_LIBRARIES.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    ...top.lines,
    ...rest.flatMap((s) => [...(s.copy ?? []), ...s.lines]),
  ];
  return {
    source: `detected: ${stacks.map((s) => s.summary).join(", ")}`,
    dockerfile: `${lines.join("\n")}\n`,
  };
}
