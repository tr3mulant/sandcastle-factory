// The Run Plan: a pure function from the command line, the environment and a read-only view of
// the factory checkout's files to either a stop reason or what one run needs. No fs, network or
// process access, so it can be tested alone.

export type RunPlan = {
  repo: string;
  issue: string;
  // Build with --pull --no-cache. The only refresh; Overrides, the clone and inputs stay as they are.
  fresh: boolean;
  // Printed when the build fails twice or the sandbox won't start.
  freshCommand: string;
  clonePath: string;
  imageName: string;
  ghToken: string;
  claudeToken: string;
  baseSource: string;
  // Set when the Base Image is the Target Repo's devcontainer: build it first with `devcontainer build`.
  devcontainer?: { config: string; image: string };
  buildContext: string;
  dockerfile: string;
  // One dependency install per detected Stack, run when the sandbox starts.
  installCommands: string[];
  packageList: string;
  // Host folder, cleared each run, mounted at RUN_MOUNT; add-package records into it.
  runDir: string;
  // jq program for the claim gate: passes only if the issue is ready-for-agent and unassigned.
  claimGate: string;
};

export const RUN_MOUNT = "/home/agent/.factory-run";
export const RUN_RECORD = "packages-added";
export const INSTALL_FAILED = "install-failed";

// The sandbox hook for the dependency installs. Runs every one and always exits 0, so a failed
// install never stops the run: each failure's output lands in <dir>/INSTALL_FAILED, which the
// prompt shows the agent. The timeout stays under the hook's 600 s, so a hung install fails too.
export function installHook(commands: string[], dir: string): string {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const each = `d=$1; shift; for c; do sh -c "$c" > "$d/install.log" 2>&1 || { s=$?; cat "$d/install.log"; printf '%s exited with status %s\\n' "$c" "$s"; } >> "$d/${INSTALL_FAILED}"; done`;
  return `timeout 570 sh -c ${quote(each)} sh ${dir} ${commands.map(quote).join(" ")} || echo "install exited with status $?" >> ${dir}/${INSTALL_FAILED}; rm -f ${dir}/install.log; true`;
}

// The agent's only sudo: installs Debian packages by name and records the ones that weren't
// already installed. A name must start with [a-z0-9] and be 2+ characters of [a-z0-9+.-], not
// ending in "-" (apt reads "foo-" as remove foo), so no option, path or shell character ever
// reaches apt. A fixed PATH, since sudo may pass the agent's on; the record, which the agent can
// swap for a symlink, is appended to as the agent, never as root.
const ADD_PACKAGE = `#!/bin/sh
set -u
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive
record=${RUN_MOUNT}/${RUN_RECORD}
[ $# -gt 0 ] || { echo "usage: sudo add-package <package>..." >&2; exit 2; }
for p in "$@"; do
  case $p in
    ?|[!a-z0-9]*|*[!a-z0-9+.-]*|*-) echo "add-package: not an apt package name: $p" >&2; exit 2 ;;
  esac
done
if [ -L "$record" ] || { [ -e "$record" ] && [ ! -f "$record" ]; }; then
  echo "add-package: $record isn't a regular file" >&2; exit 1
fi
apt-get update -qq || exit 1
status=0
for p in "$@"; do
  if dpkg-query -W -f='\${Status}' -- "$p" 2>/dev/null | grep -qx 'install ok installed'; then
    echo "add-package: $p is already installed"
  elif apt-get install -y -- "$p"; then
    printf '%s\\n' "$p" | runuser -u agent -- tee -a "$record" >/dev/null
  else
    status=1
  fi
done
exit $status
`;

// Shared by every Base Image (Debian/Ubuntu only). Build args AGENT_UID/AGENT_GID are the host's.
const FACTORY_LAYER = `
USER root
RUN command -v apt-get >/dev/null || { echo "the Base Image has no apt-get: only Debian/Ubuntu bases are supported" >&2; exit 1; }
RUN apt-get update && apt-get install -y ca-certificates git curl jq unzip sudo \\
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \\
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \\
  && apt-get update && apt-get install -y gh \\
  && rm -rf /var/lib/apt/lists/*

# Sandcastle requires a non-root "agent" user whose UID/GID match the host user, so any user
# the base already has on that UID (node, ubuntu, ...) makes way.
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN u=$(getent passwd "$AGENT_UID" | cut -d: -f1); if [ -n "$u" ]; then userdel "$u"; fi \\
  && groupadd -o -g "$AGENT_GID" agent \\
  && useradd -u "$AGENT_UID" -g "$AGENT_GID" -m -d /home/agent -s /bin/bash agent

COPY --chmod=755 <<'EOF' /usr/local/bin/add-package
${ADD_PACKAGE}EOF
# Sudo allows exactly this path; any arguments go to add-package, which validates them.
RUN echo 'agent ALL=(root) NOPASSWD: /usr/local/bin/add-package' > /etc/sudoers.d/add-package \\
  && chmod 440 /etc/sudoers.d/add-package && visudo -c
USER agent

# Set to today by the run, so Claude Code and the plugins rebuild once a day; layers above stay cached.
ARG CACHE_DATE
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/agent/.local/bin:$PATH"
RUN (claude plugin marketplace add anthropics/claude-plugins-official || true) \\
  && claude plugin install mattpocock-skills@claude-plugins-official

# Sandcastle mounts the repo at /home/agent/workspace at start.
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]
`;

// The Factory Layer, plus one apt install layer from the dev's Package List (one name per line,
// blank lines and # comments ignored) on top of any Base Image. Names end up in a RUN line, so
// anything that isn't a Debian package name stops the run.
const APT_NAME = /^[a-z0-9][a-z0-9+.-]*[a-z0-9+.]$/;
const listNames = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

function buildDockerfile(base: string, packagesPath: string, packages = ""): string | { stop: string } {
  const names = listNames(packages);
  const bad = names.find((n) => !APT_NAME.test(n));
  if (bad !== undefined) return { stop: `${packagesPath}: not an apt package name: ${bad}` };
  const layer = names.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${names.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n${FACTORY_LAYER}${layer}`;
}

// The Package List merge: the trust boundary for the run's record, which the agent's user can
// write. Appends valid new names after the dev's lines, untouched; reports anything else.
export function mergePackageList(list: string, record: string): { list: string; added: string[]; rejected: string[] } {
  const known = new Set(listNames(list));
  const added: string[] = [];
  const rejected: string[] = [];
  for (const name of record.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (!APT_NAME.test(name)) rejected.push(name);
    else if (!known.has(name)) {
      known.add(name);
      added.push(name);
    }
  }
  if (!added.length) return { list, added, rejected };
  return { list: `${list}${list && !list.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`, added, rejected };
}

// devcontainer.json is JSONC: drop comments, then trailing commas, leaving strings alone.
function parseJsonc(text: string): unknown {
  const string = /"(?:\\.|[^"\\])*"/.source;
  const noComments = text.replace(new RegExp(`(${string})|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), (_, s) => s ?? "");
  return JSON.parse(noComments.replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_, s) => s ?? ""));
}

// The command line and tokens alone: enough to clone the Target Repo before planRun reads it.
export function parseTarget(
  args: readonly string[],
  env: Record<string, string | undefined>,
): Pick<RunPlan, "repo" | "issue" | "fresh" | "ghToken" | "claudeToken" | "clonePath"> & { tag: string } | { stop: string } {
  const [repo = "", issue = "", ...rest] = args;
  const fresh = rest.length === 1 && rest[0] === "--fresh";
  // Both values end up in paths and shell commands, so allow only safe characters.
  const [, owner, name] = repo.match(/^([A-Za-z0-9][A-Za-z0-9-]*)\/([\w.-]+)$/) ?? [];
  if (!owner || !name || /^\.+$/.test(name) || !/^\d+$/.test(issue) || (rest.length > 0 && !fresh)) {
    return { stop: "usage: npm run work -- <owner>/<repo> <issue-number> [--fresh]" };
  }
  // GitHub owners can't contain "_", so the first "__" always marks the boundary.
  const joined = `${owner}__${name}`;
  const tokenVar = `GH_TOKEN_${joined.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const ghToken = env[tokenVar] || env.GH_TOKEN;
  const claudeToken = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!ghToken || !claudeToken) return { stop: `.env needs CLAUDE_CODE_OAUTH_TOKEN and ${tokenVar} (or GH_TOKEN)` };
  const tag = joined.toLowerCase();
  if (tag.length > 128) return { stop: `image tag ${tag} is over Docker's 128-character limit` };
  return { repo, issue, fresh, tag, ghToken, claudeToken, clonePath: `.repos/${owner}/${name}` };
}

// One file's text, or undefined when it doesn't exist.
type Reader = (file: string) => string | undefined;
type Base = { dockerfile: string; baseSource: string; devcontainer?: RunPlan["devcontainer"] };

const toolchainOnly = (overridePath: string) => `write a toolchain-only Dockerfile at ${overridePath}`;

// read() sees the factory checkout; the Target Repo's files are under clonePath.
export function planRun(
  args: readonly string[],
  env: Record<string, string | undefined>,
  read: Reader,
): RunPlan | { stop: string } {
  const target = parseTarget(args, env);
  if ("stop" in target) return target;
  const { repo, issue, fresh, tag, ghToken, claudeToken, clonePath } = target;
  const overrides = `.overrides/${tag}`;
  const overridePath = `${overrides}/Dockerfile`;
  // Detection runs under every Base Image: its installs always apply, its stops only when it is the base.
  const detected = STACK_PRIORITY.map((detect) => detect((file) => read(`${clonePath}/${file}`), overridePath)).filter((d) => d !== undefined);
  const override = read(overridePath);
  const skipDevcontainer = read(`${overrides}/skip-devcontainer`) !== undefined;
  const base: Base | { stop: string } = override !== undefined
    ? { dockerfile: override, baseSource: "using override Dockerfile" }
    : (skipDevcontainer ? undefined : devcontainerBase(repo, tag, clonePath, read)) ?? detectionBase(repo, overridePath, detected);
  if ("stop" in base) return base;
  // Every Base Image (Override, devcontainer or Detection) goes through buildDockerfile.
  const dockerfile = buildDockerfile(base.dockerfile, `${overrides}/packages`, read(`${overrides}/packages`));
  if (typeof dockerfile !== "string") return dockerfile;
  return {
    repo,
    issue,
    fresh,
    freshCommand: `npm run work -- ${repo} ${issue} --fresh`,
    clonePath,
    imageName: `sandcastle:${tag}`,
    ghToken,
    claudeToken,
    baseSource: base.baseSource,
    devcontainer: base.devcontainer,
    buildContext: overrides,
    dockerfile,
    installCommands: detected.flatMap((d) => d.install ?? []),
    packageList: `${overrides}/packages`,
    runDir: `${overrides}/.run`,
    claimGate: `if ([.labels[].name] | index("ready-for-agent")) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ready-for-agent, or is already assigned") end`,
  };
}

// The Target Repo's first non-compose devcontainer, if any (compose devcontainers aren't supported).
function devcontainerBase(repo: string, tag: string, clonePath: string, read: Reader): Base | { stop: string } | undefined {
  for (const config of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
    const text = read(`${clonePath}/${config}`);
    if (text === undefined) continue;
    let json: { dockerComposeFile?: unknown };
    try {
      json = parseJsonc(text) as typeof json;
    } catch {
      return { stop: `${config} in ${repo} isn't valid JSON(C)` };
    }
    if (json?.dockerComposeFile !== undefined) return;
    const image = `sandcastle-base:${tag}`;
    return { dockerfile: `FROM ${image}`, baseSource: `using devcontainer ${config}`, devcontainer: { config, image } };
  }
}

// Official php images, oldest first. Detection picks the lowest one require.php allows.
const PHP_VERSIONS = ["8.2", "8.3", "8.4", "8.5"];

// Installed in every Detection image so typical native builds work without an Override.
const SYSTEM_LIBRARIES = [
  "build-essential", "pkg-config", "git", "curl", "ca-certificates", "unzip", "zip",
  "libssl-dev", "zlib1g-dev", "libzip-dev", "libicu-dev", "libxml2-dev", "libxslt1-dev", "libonig-dev",
  "libcurl4-openssl-dev", "libsqlite3-dev", "libpq-dev", "default-libmysqlclient-dev", "libffi-dev",
  "libyaml-dev", "libreadline-dev", "libbz2-dev", "liblzma-dev", "libgmp-dev", "libsodium-dev",
  "libpng-dev", "libjpeg-dev", "libfreetype-dev", "libwebp-dev", "libmagickwand-dev",
];

type Requires = { require?: Record<string, string>; "require-dev"?: Record<string, string> };

// One detected Stack. The first in STACK_PRIORITY gives the FROM and runs its lines; every other
// Stack comes in through copy (a multi-stage COPY --from its official image), then its lines.
// install is its dependency install, if any; a stop keeps it, since an Override can still run it.
type Stack = { summary: string; from: string; lines: string[]; copy?: string[]; install?: string };
type Detected = Stack | { stop: string; install?: string };
type Detector = (read: Reader, overridePath: string) => Detected | undefined;

const STACK_PRIORITY: Detector[] = [detectPhp, detectPython, detectGo, detectNode];

function detectionBase(repo: string, overridePath: string, detected: Detected[]): Base | { stop: string } {
  const stacks: Stack[] = [];
  for (const d of detected) {
    if ("stop" in d) return { stop: d.stop };
    stacks.push(d);
  }
  if (!stacks.length) return { stop: `no Base Image for ${repo}: ${toolchainOnly(overridePath)}` };
  const [top, ...rest] = stacks;
  const lines = [
    `FROM ${top.from}`,
    `RUN apt-get update && apt-get install -y --no-install-recommends ${SYSTEM_LIBRARIES.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    ...top.lines,
    ...rest.flatMap((s) => [...(s.copy ?? []), ...s.lines]),
  ];
  return { baseSource: `detected: ${stacks.map((s) => s.summary).join(", ")}`, dockerfile: `${lines.join("\n")}\n` };
}

function detectPhp(read: Reader, overridePath: string): Detected | undefined {
  const composerJson = read("composer.json");
  if (composerJson === undefined) return;
  const install = "composer install --no-interaction";
  const composerLock = read("composer.lock");
  let json: Requires, lock: { packages?: Requires[]; "packages-dev"?: Requires[]; platform?: object; "platform-dev"?: object };
  try {
    json = JSON.parse(composerJson);
    lock = composerLock === undefined ? {} : JSON.parse(composerLock);
  } catch {
    return { stop: `can't parse composer.json or composer.lock: fix it, or ${toolchainOnly(overridePath)}`, install };
  }
  const declared = [json.require, json["require-dev"], lock.platform, lock["platform-dev"],
    ...[...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])].map((p) => p.require)];
  const exts = [...new Set(declared.flatMap((r) => Object.keys(r ?? {})).filter((k) => k.startsWith("ext-")).map((k) => k.slice(4).toLowerCase()))].sort();
  const constraint = json.require?.php;
  const php = constraint === undefined ? PHP_VERSIONS.at(-1) : PHP_VERSIONS.find((v) => allows(constraint, v));
  if (!php) {
    return { stop: `no supported PHP (${PHP_VERSIONS.join(", ")}) matches require.php "${constraint}": ${toolchainOnly(overridePath)}`, install };
  }
  const lines = ["COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer"];
  if (exts.length) {
    lines.push(
      "COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/",
      `RUN install-php-extensions ${exts.join(" ")}`,
    );
  }
  return { summary: `php ${php}, ${exts.length ? `ext ${exts.join(" ")}, ` : ""}composer`, from: `php:${php}-cli-trixie`, lines, install };
}

// Official python images (versions still maintained), oldest first.
const PYTHON_VERSIONS = ["3.11", "3.12", "3.13", "3.14", "3.15"];

// First match wins. A pyproject.toml alone installs nothing.
const PYTHON_LOCKFILES = [
  { file: "uv.lock", pm: "uv", install: "uv sync --frozen" },
  { file: "poetry.lock", pm: "poetry", install: "poetry install" },
  { file: "requirements.txt", pm: "pip", install: "pip install -r requirements.txt" },
];

function detectPython(read: Reader, overridePath: string): Detected | undefined {
  const pyproject = read("pyproject.toml");
  if (pyproject === undefined && read("requirements.txt") === undefined) return;
  const lockfile = PYTHON_LOCKFILES.find((l) => read(l.file) !== undefined);
  const install = lockfile?.install;
  // .python-version names one version; requires-python is a PEP 440 range. ponytail: a regex, not
  // a TOML parser, and ~= reads as >= (Detection only wants the lowest allowed version anyway).
  const file = read(".python-version")?.trim();
  const declared = file ?? pyproject?.match(/^requires-python\s*=\s*["']([^"']*)["']/m)?.[1];
  let python: string | undefined;
  if (declared === undefined) python = PYTHON_VERSIONS.at(-1);
  else if (file !== undefined) python = PYTHON_VERSIONS.find((v) => file.match(/^\d+\.\d+/)?.[0] === v);
  else python = PYTHON_VERSIONS.find((v) => allows(declared.replace(/\s+/g, "").replaceAll("~=", ">="), v));
  if (!python) {
    return { stop: `no supported Python (${PYTHON_VERSIONS.join(", ")}) matches ${file === undefined ? "requires-python" : ".python-version"} "${declared}": ${toolchainOnly(overridePath)}`, install };
  }
  const pm = lockfile?.pm ?? "pip";
  const lines = [];
  if (pm === "uv") lines.push("COPY --from=ghcr.io/astral-sh/uv:0.13 /uv /uvx /usr/local/bin/");
  if (pm === "poetry") lines.push("RUN pip install --no-cache-dir poetry");
  const image = `python:${python}-slim-trixie`;
  return {
    summary: `python ${python}, ${pm}`,
    from: image,
    // The official image keeps CPython, pip and their libraries under /usr/local, next to nothing else.
    copy: [`COPY --from=${image} /usr/local /usr/local`, "RUN ldconfig"],
    lines,
    install,
  };
}

// Official golang images (releases still maintained), oldest first.
const GO_VERSIONS = ["1.26", "1.27"];

function detectGo(read: Reader, overridePath: string): Detected | undefined {
  const goMod = read("go.mod");
  if (goMod === undefined) return;
  const install = "go mod download";
  // A minimum: newer Go builds older modules, so take the lowest supported release at or above it.
  const declared = (goMod.match(/^toolchain\s+go(\d+\.\d+)/m) ?? goMod.match(/^go\s+(\d+\.\d+)/m))?.[1];
  const go = declared === undefined ? GO_VERSIONS.at(-1) : GO_VERSIONS.find((v) => allows(`>=${declared}`, v));
  if (!go) {
    return { stop: `no supported Go (${GO_VERSIONS.join(", ")}) matches go.mod "${declared}": ${toolchainOnly(overridePath)}`, install };
  }
  const image = `golang:${go}-trixie`;
  return {
    summary: `go ${go}`,
    from: image,
    copy: [`COPY --from=${image} /usr/local/go /usr/local/go`, 'ENV PATH="/usr/local/go/bin:$PATH"'],
    lines: [],
    install,
  };
}

// Official node images (majors still maintained), oldest first.
const NODE_VERSIONS = ["22", "24", "26"];

// First match wins. No lockfile: no install, so the factory never creates a lockfile the agent
// might commit. Yarn's install depends on its major; see nodeInstall.
const NODE_LOCKFILES = [
  { file: "bun.lock", pm: "bun", install: "bun install --frozen-lockfile" },
  { file: "bun.lockb", pm: "bun", install: "bun install --frozen-lockfile" },
  { file: "pnpm-lock.yaml", pm: "pnpm", install: "pnpm install --frozen-lockfile" },
  { file: "yarn.lock", pm: "yarn", install: "yarn install --immutable" },
  { file: "package-lock.json", pm: "npm", install: "npm ci" },
  { file: "npm-shrinkwrap.json", pm: "npm", install: "npm ci" },
];

// Yarn 1 ignores --immutable (and may rewrite yarn.lock), so it gets --frozen-lockfile. It is
// Yarn 1 when packageManager says yarn@1, or, with no Yarn packageManager, when yarn.lock lacks
// the __metadata: block every Yarn 2+ lockfile has.
function nodeInstall(read: Reader, lockfile: (typeof NODE_LOCKFILES)[number] | undefined, packageManager?: string) {
  if (lockfile?.pm !== "yarn") return lockfile?.install;
  const yarn = packageManager?.match(/^yarn@(\d+)\./)?.[1];
  const classic = yarn === undefined ? !read("yarn.lock")!.includes("__metadata:") : yarn === "1";
  return classic ? "yarn install --frozen-lockfile" : lockfile.install;
}

function detectNode(read: Reader, overridePath: string): Detected | undefined {
  const packageJson = read("package.json");
  if (packageJson === undefined) return;
  const lockfile = NODE_LOCKFILES.find((l) => read(l.file) !== undefined);
  let pkg: { engines?: { node?: string }; packageManager?: string };
  try {
    pkg = JSON.parse(packageJson);
  } catch {
    return { stop: `can't parse package.json: fix it, or ${toolchainOnly(overridePath)}`, install: nodeInstall(read, lockfile) };
  }
  const install = nodeInstall(read, lockfile, pkg.packageManager);
  // A version file names one version (or an alias); engines.node is a range.
  const file = [".nvmrc", ".node-version"].find((f) => read(f) !== undefined);
  const declared = file ? read(file)!.trim() : pkg.engines?.node;
  let node: string | undefined;
  if (declared === undefined || (file && /^(lts\/\*|node|latest|current|stable)$/.test(declared))) node = NODE_VERSIONS.at(-1);
  else if (file) node = NODE_VERSIONS.find((v) => declared.replace(/^v/, "").split(".")[0] === v);
  else node = NODE_VERSIONS.find((v) => allows(declared, v));
  if (!node) {
    return { stop: `no supported Node (${NODE_VERSIONS.join(", ")}) matches ${file ?? "engines.node"} "${declared}": ${toolchainOnly(overridePath)}`, install };
  }
  // packageManager ends up in a RUN line, so only a plain name@version (+hash) gets through.
  const field = pkg.packageManager;
  const [, fieldName, fieldVersion] = field?.match(/^(npm|pnpm|yarn|bun)@([\w.+-]+)$/) ?? [];
  if (field !== undefined && !fieldName) {
    return { stop: `package.json packageManager "${field}" isn't <npm|pnpm|yarn|bun>@<version>: fix it, or ${toolchainOnly(overridePath)}`, install };
  }
  const pm = lockfile?.pm ?? fieldName ?? "npm";
  const version = pm === fieldName ? fieldVersion : undefined;
  const lines = [];
  if (pm === "bun") lines.push("COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/bun");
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

// Whether some release of an x.y (or bare x) line satisfies a Composer or npm constraint: "||" or
// "|" between alternatives, spaces or commas between ANDed terms. ponytail: no hyphen ranges ("8.2 - 8.4"),
// and it brute-forces minors and patches 0-99 (up to 10,000 versions per line), so x.100+ never
// matches; compare ranges directly if a toolchain gets there.
function allows(constraint: string, line: string): boolean {
  const [maj, min]: (number | undefined)[] = line.split(".").map(Number);
  const num = (a: number, b = 0, c = 0) => a * 1e6 + b * 1e3 + c;
  const minors = min === undefined ? Array.from({ length: 100 }, (_, m) => m) : [min];
  return minors.flatMap((m) => Array.from({ length: 100 }, (_, patch) => num(maj, m, patch))).some((v) =>
    constraint.split(/\s*\|\|?\s*/).some((alt) =>
      alt.trim().split(/\s*,\s*|\s+/).every((term) => {
        if (term === "*") return true;
        const m = term.replace(/@\w+$/, "").match(/^(\^|~|>=|<=|>|<|==?|!=)?v?(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?$/);
        if (!m) return false;
        const [, op = "", a, b, c] = m;
        const x = Number(a), y = Number(b ?? 0), z = Number(c ?? 0);
        const wild = (d?: string) => d !== undefined && /^[*xX]$/.test(d);
        const low = num(x, wild(b) ? 0 : y, wild(c) ? 0 : z);
        if (wild(b) || wild(c)) {
          const within = wild(b) ? v >= num(x) && v < num(x + 1) : v >= num(x, y) && v < num(x, y + 1);
          return op === "!=" ? !within : within;
        }
        if (op === "^") return v >= low && v < num(x + 1);
        if (op === "~") return v >= low && v < (c === undefined ? num(x + 1) : num(x, y + 1));
        return { ">=": v >= low, "<=": v <= low, ">": v > low, "<": v < low, "!=": v !== low }[op] ?? v === low;
      }),
    ),
  );
}
