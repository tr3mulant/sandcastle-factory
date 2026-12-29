import { allows } from "../versions.ts";
import {
  type Detected,
  type Files,
  type Reader,
  toolchainOnly,
} from "./stack.ts";

/** Official node images (majors still maintained), oldest first. */
const NODE_VERSIONS = ["22", "24", "26"];

const BUN = { pm: "bun", install: "bun install --frozen-lockfile" };
const NPM = { pm: "npm", install: "npm ci" };

/**
 * First match wins. No lockfile: no install, so the factory never creates a lockfile the agent
 * might commit. Yarn's install depends on its major; see nodeInstall.
 */
const NODE_LOCKFILES = [
  { file: "bun.lock", ...BUN },
  { file: "bun.lockb", ...BUN },
  {
    file: "pnpm-lock.yaml",
    pm: "pnpm",
    install: "pnpm install --frozen-lockfile",
  },
  { file: "yarn.lock", pm: "yarn", install: "yarn install --immutable" },
  { file: "package-lock.json", ...NPM },
  { file: "npm-shrinkwrap.json", ...NPM },
];

/**
 * Yarn 1 ignores --immutable (and may rewrite yarn.lock), so it gets --frozen-lockfile. It is
 * Yarn 1 when packageManager says yarn@1, or, with no Yarn packageManager, when yarn.lock lacks
 * the __metadata: block every Yarn 2+ lockfile has.
 */
function nodeInstall(
  read: Reader,
  lockfile: (typeof NODE_LOCKFILES)[number] | undefined,
  packageManager?: string,
) {
  if (lockfile?.pm !== "yarn") return lockfile?.install;
  const yarn = packageManager?.match(/^yarn@(\d+)\./)?.[1];
  const classic =
    yarn === undefined
      ? !read("yarn.lock")!.includes("__metadata:")
      : yarn === "1";
  return classic ? "yarn install --frozen-lockfile" : lockfile.install;
}

export function detectNode(
  { read, exists }: Files,
  overridePath: string,
): Detected | undefined {
  const packageJson = read("package.json");
  if (packageJson === undefined) return;
  const lockfile = NODE_LOCKFILES.find((l) => exists(l.file));
  let pkg: { engines?: { node?: string }; packageManager?: string };
  try {
    pkg = JSON.parse(packageJson);
  } catch {
    return {
      stop: `can't parse package.json: fix it, or ${toolchainOnly(overridePath)}`,
      install: nodeInstall(read, lockfile),
    };
  }
  const install = nodeInstall(read, lockfile, pkg.packageManager);
  // A version file names one version (or an alias); engines.node is a range.
  const file = [".nvmrc", ".node-version"].find((f) => exists(f));
  const declared = file ? read(file)!.trim() : pkg.engines?.node;
  let node: string | undefined;
  if (
    declared === undefined ||
    (file && /^(lts\/\*|node|latest|current|stable)$/.test(declared))
  )
    node = NODE_VERSIONS.at(-1);
  else if (file)
    node = NODE_VERSIONS.find(
      (v) => declared.replace(/^v/, "").split(".")[0] === v,
    );
  else node = NODE_VERSIONS.find((v) => allows(declared, v, "npm"));
  if (!node) {
    return {
      stop: `no supported Node (${NODE_VERSIONS.join(", ")}) matches ${file ?? "engines.node"} "${declared}": ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  // packageManager ends up in a RUN line, so only a plain name@version (+hash) gets through.
  const field = pkg.packageManager;
  const [, fieldName, fieldVersion] =
    field?.match(/^(npm|pnpm|yarn|bun)@([\w.+-]+)$/) ?? [];
  if (field !== undefined && !fieldName) {
    return {
      stop: `package.json packageManager "${field}" isn't <npm|pnpm|yarn|bun>@<version>: fix it, or ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  const pm = lockfile?.pm ?? fieldName ?? "npm";
  const version = pm === fieldName ? fieldVersion : undefined;
  const lines = [];
  if (pm === "bun")
    lines.push(
      "COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/bun",
    );
  if (pm === "pnpm" || pm === "yarn") {
    // Newer Node images ship no corepack, and some ship a yarn 1 that would shadow its shim.
    lines.push(
      "ENV COREPACK_HOME=/usr/local/share/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
      `RUN rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg && npm install -g corepack && corepack enable${version ? ` && corepack install -g ${pm}@${version}` : ""} && mkdir -p $COREPACK_HOME && chmod -R a+rwX $COREPACK_HOME`,
    );
  }
  const image = `node:${node}-trixie-slim`;
  return {
    summary: `node ${node}, ${pm}${version ? ` ${version.split("+")[0]}` : ""}`,
    from: image,
    // As the official image lays them out; corepack, when needed, comes from npm in lines.
    copy: [
      `COPY --from=${image} /usr/local/bin/node /usr/local/bin/node`,
      `COPY --from=${image} /usr/local/lib/node_modules /usr/local/lib/node_modules`,
      "RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx",
    ],
    lines,
    install,
  };
}
