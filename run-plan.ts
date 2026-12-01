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
  // jq program for the claim gate: passes only if the issue is ready-for-agent and unassigned.
  claimGate: string;
};

// Shared by every Base Image (Debian/Ubuntu only). Build args AGENT_UID/AGENT_GID are the host's.
const FACTORY_LAYER = `
USER root
RUN command -v apt-get >/dev/null || { echo "the Base Image has no apt-get: only Debian/Ubuntu bases are supported" >&2; exit 1; }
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
function buildDockerfile(base: string, packagesPath: string, packages = ""): string | { stop: string } {
  const names = packages.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const bad = names.find((n) => !/^[a-z0-9][a-z0-9+.-]+$/.test(n));
  if (bad !== undefined) return { stop: `${packagesPath}: not an apt package name: ${bad}` };
  const layer = names.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${names.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n${FACTORY_LAYER}${layer}`;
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
  if (base === undefined) {
    return { stop: `no Base Image for ${repo}: write a toolchain-only Dockerfile at ${overrides}/Dockerfile` };
  }
  // Every Base Image (Override, devcontainer, and Detection once it lands) goes through buildDockerfile.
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
    claimGate: `if ([.labels[].name] | index("ready-for-agent")) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ready-for-agent, or is already assigned") end`,
  };
}
