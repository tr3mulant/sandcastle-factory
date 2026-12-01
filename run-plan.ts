// The Run Plan: a pure function from the command line and the environment to either a stop
// reason or what one run needs. No fs, network or process access, so it can be tested alone.

export type RunPlan = {
  repo: string;
  issue: string;
  imageName: string;
  ghToken: string;
  claudeToken: string;
  // jq program for the claim gate: passes only if the issue is ready-for-agent and unassigned.
  claimGate: string;
};

export function planRun(args: readonly string[], env: Record<string, string | undefined>): RunPlan | { stop: string } {
  const [repo, issue] = args;
  // Both values end up in paths and a shell command in the prompt, so allow only safe characters.
  if (!/^[\w.-]+$/.test(repo ?? "") || !/^\d+$/.test(issue ?? "")) {
    return { stop: "usage: npm run work -- <repo> <issue-number>" };
  }
  const tokenVar = `GH_TOKEN_${repo.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const ghToken = env[tokenVar];
  const claudeToken = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!ghToken || !claudeToken) return { stop: `.env needs CLAUDE_CODE_OAUTH_TOKEN and ${tokenVar}` };
  return {
    repo,
    issue,
    imageName: `sandcastle:${repo}`,
    ghToken,
    claudeToken,
    claimGate: `if ([.labels[].name] | index("ready-for-agent")) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ready-for-agent, or is already assigned") end`,
  };
}
