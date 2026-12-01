// Runs one Claude Code agent on one GitHub issue of one repo, inside a Docker sandbox.
// Usage: npm run work -- <repo> <issue-number>
//   <repo>  directory name under ~/repos (a clone of the target repo)
// Convention instead of config, so no list of target repos lives in this public repo:
//   clone   ~/repos/<repo>
//   image   sandcastle:<repo>, built from docker/<repo>/Dockerfile (npm run image -- <repo>)
//   token   GH_TOKEN_<REPO> in .env, a fine-grained token for that repo only
import { run, claudeCode } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { homedir } from "node:os";
import { planRun } from "./run-plan.ts";

const plan = planRun(process.argv.slice(2), process.env);
if ("stop" in plan) {
  console.error(plan.stop);
  process.exit(1);
}
const { repo, issue } = plan;

await run({
  name: `${repo}#${issue}`,
  cwd: `${homedir()}/repos/${repo}`,
  // Tokens are passed explicitly: Sandcastle only forwards variables named in the target
  // repo's .sandcastle/.env, and we keep that file out of target repos.
  sandbox: docker({ imageName: plan.imageName, env: { GH_TOKEN: plan.ghToken } }),
  agent: claudeCode("claude-opus-5-5", { env: { CLAUDE_CODE_OAUTH_TOKEN: plan.claudeToken } }),
  promptFile: "./prompts/work-issue.md",
  promptArgs: { ISSUE_NUMBER: issue },
  maxIterations: 1,
  // The agent commits on this branch, pushes it and opens a PR. main is protected: PRs only.
  branchStrategy: { type: "branch", branch: `agent/issue-${issue}` },
  hooks: {
    sandbox: {
      // Sandbox hooks run in parallel, so each entry chains its own steps with &&.
      onSandboxReady: [
        {
          // Gate + claim, before the agent starts. Fails the run unless a human approved the
          // issue (ready-for-agent) and nobody has claimed it (no assignee).
          command: [
            `gh issue view ${issue} --json labels,assignees --jq '${plan.claimGate}'`,
            `gh label create agent:working --color FBCA04 --description "An agent is working on this issue" --force`,
            `gh issue edit ${issue} --add-assignee @me --add-label agent:working --remove-label ready-for-agent`,
            `gh auth setup-git`, // lets git push over HTTPS with GH_TOKEN
          ].join(" && "),
        },
        {
          // ponytail: guesses the package manager from lockfiles; move to docker/<repo>/ if a repo needs more
          command:
            "if [ -f composer.json ]; then composer install --no-interaction --no-progress; fi; " +
            "if [ -f package-lock.json ]; then npm ci; fi",
        },
      ],
    },
  },
});
