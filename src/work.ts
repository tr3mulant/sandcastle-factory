import { run, claudeCode } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FACTORY_CONTEXT } from "./dockerfile.ts";
import { installHook, mergePackageList, parseTarget, planRun } from "./run-plan.ts";
import { isStop, type Stop } from "./stop.ts";

function read(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
function stopOn<T extends object>(result: T | Stop): T {
  if (!isStop(result)) return result;
  console.error(result.stop);
  process.exit(1);
}
const { repo, ghToken, clonePath } = stopOn(parseTarget(process.argv.slice(2), process.env));
const clone = resolve(clonePath);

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

// The Target Repo's files as of origin/HEAD, so a stale or dirty working tree never matters.
const plan = stopOn(planRun(process.argv.slice(2), process.env, (path) => {
  if (!path.startsWith(`${clonePath}/`)) return read(path);
  try {
    return execFileSync("git", ["-C", clone, "show", `origin/HEAD:${path.slice(clonePath.length + 1)}`], { encoding: "utf8", stdio: "pipe" });
  } catch {
    return undefined;
  }
}));
const { issue, fresh, freshCommand } = plan.target;

// Docker's layer cache decides what rebuilds. One identical retry heals network glitches.
function build(command: string, args: string[], input?: string) {
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync(command, args, { input, encoding: "utf8" });
    if (result.status === 0) return;
    if (attempt === 2) {
      console.error(`${result.stdout}${result.stderr}${result.error ?? ""}`);
      console.error(`image build failed twice for ${plan.image.name}. To rebuild from scratch:\n  ${freshCommand}`);
      process.exit(1);
    }
    console.error(`image build failed for ${plan.image.name}, retrying once`);
  }
}

console.log(plan.base.source);
if (plan.base.devcontainer) {
  // devcontainer build sees origin/HEAD, not the clone's working tree.
  // ponytail: git archive skips submodules and LFS content; check them out properly if a devcontainer needs them
  const workspace = mkdtempSync(join(tmpdir(), "sandcastle-devcontainer-"));
  try {
    execFileSync("sh", ["-c", 'git -C "$1" archive origin/HEAD | tar -x -C "$2"', "sh", clone, workspace]);
    build(resolve("node_modules/.bin/devcontainer"), [
      "build", "--workspace-folder", workspace, "--config", join(workspace, plan.base.devcontainer.config),
      "--image-name", plan.base.devcontainer.image, ...(fresh ? ["--no-cache"] : []),
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
mkdirSync(plan.image.context, { recursive: true }); // a devcontainer base may have no Overrides folder yet
const buildArgs = [
  // sandcastle-base:* only exists locally, so it can't be pulled; devcontainer build --no-cache refreshed it.
  "build", "-t", plan.image.name, ...(fresh ? [...(plan.base.devcontainer ? [] : ["--pull"]), "--no-cache"] : []),
  "--build-arg", `AGENT_UID=${process.getuid!()}`, "--build-arg", `AGENT_GID=${process.getgid!()}`,
  "--build-arg", `CACHE_DATE=${new Date().toISOString().slice(0, 10)}`,
  "--build-context", `factory=${FACTORY_CONTEXT}`, "-f", "-", plan.image.context,
];
build("docker", buildArgs, plan.image.dockerfile);

// The run's record of packages the agent added with add-package, starting empty.
const runDir = resolve(plan.run.dir.host);
const record = resolve(plan.run.record.host);
rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });
writeFileSync(record, "");

await run({
  name: `${repo}#${issue}`,
  cwd: clone,
  // Tokens are passed explicitly: Sandcastle only forwards variables named in the target
  // repo's .sandcastle/.env, and we keep that file out of target repos.
  sandbox: docker({
    imageName: plan.image.name,
    env: { GH_TOKEN: plan.target.ghToken },
    mounts: [{ hostPath: runDir, sandboxPath: plan.run.dir.sandbox }],
  }),
  agent: claudeCode("claude-opus-5-5", { env: { CLAUDE_CODE_OAUTH_TOKEN: plan.target.claudeToken } }),
  promptFile: "./prompts/work-issue.md",
  promptArgs: { ISSUE_NUMBER: issue, PACKAGES_ADDED: plan.run.record.sandbox, INSTALL_FAILED: plan.run.installFailed.sandbox },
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
            `gh issue view ${issue} --json labels,assignees --jq '${plan.run.claimGate}'`,
            `gh label create agent:working --color FBCA04 --description "An agent is working on this issue" --force`,
            `gh issue edit ${issue} --add-assignee @me --add-label agent:working --remove-label ready-for-agent`,
            `gh auth setup-git`, // lets git push over HTTPS with GH_TOKEN
          ].join(" && "),
        },
        ...(plan.run.installCommands.length ? [{ command: installHook(plan.run.installCommands, plan.run.dir.sandbox), timeoutMs: 600_000 }] : []),
      ],
    },
  },
}).catch((error) => {
  console.error(`If the sandbox didn't start, rebuild the image from scratch:\n  ${freshCommand}`);
  throw error;
}).finally(() => {
  // Also after failed or blocked runs, so the next image keeps what this one was missing.
  // The agent can replace the record with a symlink (to a host file, /dev/zero, ...): read only a regular file.
  const isFile = lstatSync(record, { throwIfNoEntry: false })?.isFile();
  if (!isFile) console.error(`not merging ${record}: it isn't a regular file`);
  const merged = mergePackageList(read(plan.image.packageList) ?? "", isFile ? read(record) ?? "" : "");
  for (const name of merged.rejected) console.error(`not added to Package List, not an apt package name: ${JSON.stringify(name)}`);
  if (merged.added.length) {
    writeFileSync(plan.image.packageList, merged.list);
    console.log(`added to Package List: ${merged.added.join(" ")}`);
  }
});
