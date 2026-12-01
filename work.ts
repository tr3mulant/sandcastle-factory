import { run, claudeCode } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { planRun, planTarget } from "./run-plan.ts";

const target = planTarget(process.argv.slice(2), process.env);
if ("stop" in target) {
  console.error(target.stop);
  process.exit(1);
}
const { repo, issue, ghToken } = target;
const clone = resolve(target.clonePath);

// One-shot credential helper: the token comes from the environment, so it never lands in
// the clone's .git/config or remote URL.
function git(...args: string[]) {
  execFileSync(
    "git",
    ["-c", "credential.helper=", "-c", 'credential.helper=!f() { echo username=x-access-token; echo "password=$FACTORY_GH_TOKEN"; }; f', ...args],
    { stdio: "inherit", env: { ...process.env, FACTORY_GH_TOKEN: ghToken } },
  );
}
if (!existsSync(clone)) git("clone", `https://github.com/${repo}.git`, clone);
else git("-C", clone, "fetch", "origin");
const exclude = `${clone}/.git/info/exclude`;
if (!readFileSync(exclude, { encoding: "utf8", flag: "a+" }).split("\n").includes(".sandcastle/")) {
  appendFileSync(exclude, "\n.sandcastle/\n"); // Sandcastle's scratch folder, ignored locally only
}

// Target Repo files are read from origin/HEAD, which the run branches from; the clone's own
// working tree is never updated.
const plan = planRun(process.argv.slice(2), process.env, (path) => {
  try {
    return path.startsWith(`${target.clonePath}/`)
      ? execFileSync("git", ["-C", clone, "show", `origin/HEAD:${path.slice(target.clonePath.length + 1)}`], { encoding: "utf8", stdio: "pipe" })
      : readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
});
if ("stop" in plan) {
  console.error(plan.stop);
  process.exit(1);
}

console.log(plan.baseSource);
try {
  execFileSync(
    "docker",
    ["build", "-q", "-t", plan.imageName, "--build-arg", `AGENT_UID=${process.getuid!()}`, "--build-arg", `AGENT_GID=${process.getgid!()}`,
      ...(plan.buildContext ? ["-f", "-", plan.buildContext] : ["-"])],
    { input: plan.dockerfile, stdio: ["pipe", "ignore", "inherit"] },
  );
} catch {
  console.error(`image build failed for ${plan.imageName}`);
  process.exit(1);
}

await run({
  name: `${repo}#${issue}`,
  cwd: clone,
  // Tokens are passed explicitly: Sandcastle only forwards variables named in the target
  // repo's .sandcastle/.env, and we keep that file out of target repos.
  sandbox: docker({ imageName: plan.imageName, env: { GH_TOKEN: plan.ghToken } }),
  agent: claudeCode("claude-opus-5-5", { env: { CLAUDE_CODE_OAUTH_TOKEN: plan.claudeToken } }),
  promptFile: "./prompts/work-issue.md",
  promptArgs: { ISSUE_NUMBER: issue },
  maxIterations: 1,
  // The agent commits on this branch, pushes it and opens a PR. main is protected: PRs only.
  // Sandcastle works in its own worktree, so the clone's working tree is never touched.
  branchStrategy: { type: "branch", branch: `agent/issue-${issue}`, baseBranch: "origin/HEAD" },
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
        ...(plan.installCommands.length ? [{ command: plan.installCommands.join(" && "), timeoutMs: 600_000 }] : []),
      ],
    },
  },
});
