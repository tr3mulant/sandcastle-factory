// The Run Plan: a pure function from the command line, the environment and a read-only view of
// the factory checkout's files to either a stop reason or what one run needs. No fs, network or
// process access, so it can be tested alone.

export type RunPlan = {
  repo: string;
  issue: string;
  clonePath: string;
  imageName: string;
  overrides: string;
  ghToken: string;
  claudeToken: string;
  baseSource: string;
  // Folder sent to docker build; none for Detection, which copies nothing from the repo.
  buildContext?: string;
  dockerfile: string;
  // One dependency install per detected Stack, run when the sandbox starts.
  installCommands: string[];
  // jq program for the claim gate: passes only if the issue is ready-for-agent and unassigned.
  claimGate: string;
};

// Shared by every Base Image (Debian/Ubuntu only). Build args AGENT_UID/AGENT_GID are the host's.
const FACTORY_LAYER = `
USER root
RUN apt-get update && apt-get install -y ca-certificates git curl jq unzip \\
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
USER agent

RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/agent/.local/bin:$PATH"
RUN (claude plugin marketplace add anthropics/claude-plugins-official || true) \\
  && claude plugin install mattpocock-skills@claude-plugins-official

# Sandcastle mounts the repo at /home/agent/workspace at start.
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]
`;

// The part of the plan that needs no files: enough to clone or fetch the Target Repo, which
// has to happen before planRun can read it.
export function planTarget(
  args: readonly string[],
  env: Record<string, string | undefined>,
): Pick<RunPlan, "repo" | "issue" | "clonePath" | "imageName" | "overrides" | "ghToken" | "claudeToken"> | { stop: string } {
  const [repo = "", issue = ""] = args;
  // Both values end up in paths and shell commands, so allow only safe characters.
  const [, owner, name] = repo.match(/^([A-Za-z0-9][A-Za-z0-9-]*)\/([\w.-]+)$/) ?? [];
  if (!owner || !name || /^\.+$/.test(name) || !/^\d+$/.test(issue)) {
    return { stop: "usage: npm run work -- <owner>/<repo> <issue-number>" };
  }
  // GitHub owners can't contain "_", so the first "__" always marks the boundary.
  const joined = `${owner}__${name}`;
  const tokenVar = `GH_TOKEN_${joined.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const ghToken = env[tokenVar] || env.GH_TOKEN;
  const claudeToken = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!ghToken || !claudeToken) return { stop: `.env needs CLAUDE_CODE_OAUTH_TOKEN and ${tokenVar} (or GH_TOKEN)` };
  const tag = joined.toLowerCase();
  if (tag.length > 128) return { stop: `image tag ${tag} is over Docker's 128-character limit` };
  return { repo, issue, clonePath: `.repos/${owner}/${name}`, imageName: `sandcastle:${tag}`, overrides: `.overrides/${tag}`, ghToken, claudeToken };
}

export function planRun(
  args: readonly string[],
  env: Record<string, string | undefined>,
  read: (path: string) => string | undefined,
): RunPlan | { stop: string } {
  const target = planTarget(args, env);
  if ("stop" in target) return target;
  const { repo, issue, clonePath, overrides } = target;
  const override = read(`${overrides}/Dockerfile`);
  const composerJson = read(`${clonePath}/composer.json`);
  let base: { baseSource: string; buildContext?: string; dockerfile: string } | { stop: string };
  if (override !== undefined) base = { baseSource: "using override Dockerfile", buildContext: overrides, dockerfile: override };
  else if (composerJson !== undefined) base = detectPhp(composerJson, read(`${clonePath}/composer.lock`), `${overrides}/Dockerfile`);
  else base = { stop: `no Base Image for ${repo}: write a toolchain-only Dockerfile at ${overrides}/Dockerfile` };
  if ("stop" in base) return base;
  return {
    ...target,
    ...base,
    installCommands: composerJson === undefined ? [] : ["composer install --no-interaction"],
    dockerfile: `${base.dockerfile}\n${FACTORY_LAYER}`,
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

function detectPhp(composerJson: string, composerLock: string | undefined, overridePath: string) {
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
