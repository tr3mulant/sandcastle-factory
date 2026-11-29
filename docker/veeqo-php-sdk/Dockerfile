# Sandbox image for tr3mulant/veeqo-php-sdk (PHP 8.4, Composer).
# Based on Sandcastle 0.14.1's docker template. Debian 13 (trixie) instead of 12 because
# trixie ships PHP 8.4, which composer.json requires.
FROM node:22-trixie

RUN apt-get update && apt-get install -y \
  git curl jq unzip \
  php-cli php-xml php-mbstring php-curl php-zip \
  && rm -rf /var/lib/apt/lists/*

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

# GitHub CLI (gh), used by the prompt to read the issue
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# Sandcastle requires a non-root "agent" user whose UID/GID match the host user.
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node
USER ${AGENT_UID}:${AGENT_GID}

RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/agent/.local/bin:$PATH"

# Matt Pocock's skills (tdd, diagnosing-bugs, codebase-design, ...), same plugin as the laptop.
# Installed per image because the agent's home is the container's, not the VM's.
RUN (claude plugin marketplace add anthropics/claude-plugins-official || true) \
  && claude plugin install mattpocock-skills@claude-plugins-official

# Sandcastle mounts the repo at /home/agent/workspace at start.
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]
