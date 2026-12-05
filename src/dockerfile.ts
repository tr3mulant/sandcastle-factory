import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The build context named "factory": the folder holding add-package.sh. Passed to docker build
// with --build-context, so the Overrides folder stays the main context.
export const FACTORY_CONTEXT = dirname(fileURLToPath(import.meta.url));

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

COPY --chmod=755 --from=factory add-package.sh /usr/local/bin/add-package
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

// The Factory Layer, plus one apt install layer from the Package List's names, on top of any Base Image.
export function buildDockerfile(base: string, packages: string[]): string {
  const layer = packages.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n${FACTORY_LAYER}${layer}`;
}
