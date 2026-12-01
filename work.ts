import { run, claudeCode } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { planRun } from "./run-plan.ts";

const plan = planRun(process.argv.slice(2), process.env, (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
});
if ("stop" in plan) {
  console.error(plan.stop);
  process.exit(1);
}
const { repo, issue, ghToken } = plan;
const clone = resolve(plan.clonePath);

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

console.log(plan.baseSource);
// Docker's layer cache decides what rebuilds. One identical retry heals network glitches.
const buildArgs = [
  "build", "-t", plan.imageName, ...(plan.fresh ? ["--pull", "--no-cache"] : []),
  "--build-arg", `AGENT_UID=${process.getuid!()}`, "--build-arg", `AGENT_GID=${process.getgid!()}`,
  "--build-arg", `CACHE_DATE=${new Date().toISOString().slice(0, 10)}`,
  "-f", "-", plan.buildContext,
];
for (let attempt = 1; ; attempt++) {
  const build = spawnSync("docker", buildArgs, { input: plan.dockerfile, encoding: "utf8" });
  if (build.status === 0) break;
  if (attempt === 2) {
    console.error(`${build.stdout}${build.stderr}${build.error ?? ""}`);
    console.error(`image build failed twice for ${plan.imageName}. To rebuild from scratch:\n  ${plan.freshCommand}`);
    process.exit(1);
  }
  console.error(`image build failed for ${plan.imageName}, retrying once`);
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
        {
          // ponytail: guesses the package manager from lockfiles; per-Stack installs come with Detection
          command:
            "if [ -f composer.json ]; then composer install --no-interaction --no-progress; fi; " +
            "if [ -f package-lock.json ]; then npm ci; fi",
        },
      ],
    },
  },
}).catch((error) => {
  console.error(`If the sandbox didn't start, rebuild the image from scratch:\n  ${plan.freshCommand}`);
  throw error;
});
