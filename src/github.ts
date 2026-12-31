import { execFileSync } from "node:child_process";
import { lease, LIMITS } from "./events.ts";

/** Runs gh and returns its stdout; throws with gh's stderr in the message. */
export function gh(
  env: Record<string, string | undefined>,
  args: string[],
  input?: string,
) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: "pipe",
    env,
    input,
    timeout: lease(LIMITS.gh),
  });
}

/** gh's error for a person: its stderr, else the error's message. */
export function ghReason(error: unknown) {
  const { stderr, message } = error as { stderr?: string; message: string };
  return (stderr || message).trim();
}

/** The newest PR from `branch` of the Target Repo itself; throws if gh fails. */
export function newestPr(
  repo: string,
  branch: string,
  env: Record<string, string | undefined>,
) {
  const owner = repo.split("/")[0]!.toLowerCase();
  // --head matches the branch name in forks too, so keep only PRs from the Target Repo itself.
  // ponytail: looks at the newest 20 PRs for the name; enough unless forks reuse it heavily
  const json = gh(env, [
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    branch,
    "--state",
    "all",
    "--limit",
    "20",
    "--json",
    "number,url,state,headRefOid,headRepositoryOwner",
  ]);
  // headRepositoryOwner is null when the PR's fork was deleted.
  type Pr = {
    number: number;
    url: string;
    state: "OPEN" | "CLOSED" | "MERGED";
    headRefOid: string;
    headRepositoryOwner: { login: string } | null;
  };
  // gh lists newest first.
  return (JSON.parse(json) as Pr[]).find(
    (p) => p.headRepositoryOwner?.login.toLowerCase() === owner,
  );
}
