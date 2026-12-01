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

// The sandbox hook for the dependency installs. Always exits 0, so a failed install never stops
// the run: on failure its output lands in <dir>/INSTALL_FAILED, which the prompt shows the agent.
// The timeout stays under the hook's 600 s, so a hung install fails the same way.
export function installHook(commands: string[], dir: string): string {
  const quoted = `'${commands.join(" && ").replaceAll("'", `'\\''`)}'`;
  return `timeout 570 sh -c ${quoted} > ${dir}/install.log 2>&1 || { echo "install exited with status $?" >> ${dir}/install.log; mv ${dir}/install.log ${dir}/${INSTALL_FAILED}; }; rm -f ${dir}/install.log; true`;
}

// The agent's only sudo: installs Debian packages by name and records the ones that weren't
// already installed. A name must start with [a-z0-9] and be 2+ characters of [a-z0-9+.-], so no
// option, path or shell character ever reaches apt.
const ADD_PACKAGE = `#!/bin/sh
set -u
export DEBIAN_FRONTEND=noninteractive
[ $# -gt 0 ] || { echo "usage: sudo add-package <package>..." >&2; exit 2; }
for p in "$@"; do
  case $p in
    ?|[!a-z0-9]*|*[!a-z0-9+.-]*) echo "add-package: not an apt package name: $p" >&2; exit 2 ;;
  esac
done
apt-get update -qq || exit 1
status=0
for p in "$@"; do
  if dpkg-query -W -f='\${Status}' -- "$p" 2>/dev/null | grep -qx 'install ok installed'; then
    echo "add-package: $p is already installed"
  elif apt-get install -y -- "$p"; then
    printf '%s\\n' "$p" >> ${RUN_MOUNT}/${RUN_RECORD}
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
const APT_NAME = /^[a-z0-9][a-z0-9+.-]+$/;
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
    else if (!known.has(name)) known.add(name), added.push(name);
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

// read() sees the factory checkout; the Target Repo's files are under clonePath.
export function planRun(
  args: readonly string[],
  env: Record<string, string | undefined>,
  read: (path: string) => string | undefined,
): RunPlan | { stop: string } {
  const target = parseTarget(args, env);
  if ("stop" in target) return target;
  const { repo, issue, fresh, tag, ghToken, claudeToken, clonePath } = target;
  const overrides = `.overrides/${tag}`;
  let base = read(`${overrides}/Dockerfile`);
  let baseSource = "using override Dockerfile";
  let devcontainer: RunPlan["devcontainer"];
  if (base === undefined && read(`${overrides}/skip-devcontainer`) === undefined) {
    for (const config of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
      const text = read(`${clonePath}/${config}`);
      if (text === undefined) continue;
      let json: { dockerComposeFile?: unknown };
      try {
        json = parseJsonc(text) as typeof json;
      } catch {
        return { stop: `${config} in ${repo} isn't valid JSON(C)` };
      }
      if (json?.dockerComposeFile !== undefined) break; // compose devcontainers aren't supported
      devcontainer = { config, image: `sandcastle-base:${tag}` };
      base = `FROM ${devcontainer.image}`;
      baseSource = `using devcontainer ${config}`;
      break;
    }
  }
  const composerJson = read(`${clonePath}/composer.json`);
  if (base === undefined && composerJson !== undefined) {
    const detected = detectPhp(composerJson, read(`${clonePath}/composer.lock`), `${overrides}/Dockerfile`);
    if ("stop" in detected) return detected;
    ({ baseSource, dockerfile: base } = detected);
  }
  if (base === undefined) {
    return { stop: `no Base Image for ${repo}: write a toolchain-only Dockerfile at ${overrides}/Dockerfile` };
  }
  // Every Base Image (Override, devcontainer or Detection) goes through buildDockerfile.
  const dockerfile = buildDockerfile(base, `${overrides}/packages`, read(`${overrides}/packages`));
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
    baseSource,
    devcontainer,
    buildContext: overrides,
    dockerfile,
    installCommands: composerJson === undefined ? [] : ["composer install --no-interaction"],
    packageList: `${overrides}/packages`,
    runDir: `${overrides}/.run`,
    claimGate: `if ([.labels[].name] | index("ready-for-agent")) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ready-for-agent, or is already assigned") end`,
  };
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

function detectPhp(composerJson: string, composerLock: string | undefined, overridePath: string): { baseSource: string; dockerfile: string } | { stop: string } {
  let json: Requires, lock: { packages?: Requires[]; "packages-dev"?: Requires[]; platform?: object; "platform-dev"?: object };
  try {
    json = JSON.parse(composerJson);
    lock = composerLock === undefined ? {} : JSON.parse(composerLock);
  } catch {
    return { stop: `can't parse composer.json or composer.lock: fix it, or write a toolchain-only Dockerfile at ${overridePath}` };
  }
  const declared = [json.require, json["require-dev"], lock.platform, lock["platform-dev"],
    ...[...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])].map((p) => p.require)];
  const exts = [...new Set(declared.flatMap((r) => Object.keys(r ?? {})).filter((k) => k.startsWith("ext-")).map((k) => k.slice(4).toLowerCase()))].sort();
  const constraint = json.require?.php;
  const php = constraint === undefined ? PHP_VERSIONS.at(-1) : PHP_VERSIONS.find((v) => allows(constraint, v));
  if (!php) {
    return { stop: `no supported PHP (${PHP_VERSIONS.join(", ")}) matches require.php "${constraint}": write a toolchain-only Dockerfile at ${overridePath}` };
  }
  const lines = [
    `FROM php:${php}-cli-trixie`,
    `RUN apt-get update && apt-get install -y --no-install-recommends ${SYSTEM_LIBRARIES.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    "COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer",
  ];
  if (exts.length) {
    lines.push(
      "COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/",
      `RUN install-php-extensions ${exts.join(" ")}`,
    );
  }
  return {
    baseSource: `detected: php ${php}, ${exts.length ? `ext ${exts.join(" ")}, ` : ""}composer`,
    dockerfile: `${lines.join("\n")}\n`,
  };
}

// Whether some x.y.<patch> release satisfies a Composer constraint: "||" or "|" between
// alternatives, spaces or commas between ANDed terms. ponytail: no hyphen ranges ("8.2 - 8.4").
function allows(constraint: string, minor: string): boolean {
  const [maj, min] = minor.split(".").map(Number);
  const num = (a: number, b = 0, c = 0) => a * 1e6 + b * 1e3 + c;
  return Array.from({ length: 100 }, (_, patch) => num(maj, min, patch)).some((v) =>
    constraint.split(/\s*\|\|?\s*/).some((alt) =>
      alt.trim().split(/\s*,\s*|\s+/).every((term) => {
        if (term === "*") return true;
        const m = term.replace(/@\w+$/, "").match(/^(\^|~|>=|<=|>|<|==?|!=)?v?(\d+)(?:\.(\d+|\*))?(?:\.(\d+|\*))?$/);
        if (!m) return false;
        const [, op = "", a, b, c] = m;
        const x = Number(a), y = Number(b ?? 0), z = Number(c ?? 0);
        const low = num(x, b === "*" ? 0 : y, c === "*" ? 0 : z);
        if (b === "*") return v >= num(x) && v < num(x + 1);
        if (c === "*") return v >= num(x, y) && v < num(x, y + 1);
        if (op === "^") return v >= low && v < num(x + 1);
        if (op === "~") return v >= low && v < (c === undefined ? num(x + 1) : num(x, y + 1));
        return { ">=": v >= low, "<=": v <= low, ">": v > low, "<": v < low, "!=": v !== low }[op] ?? v === low;
      }),
    ),
  );
}
