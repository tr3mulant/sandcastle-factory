import { emit } from "./events.ts";
import { gh, ghReason, newestPr } from "./github.ts";
import type { RunFailure } from "./run-failure.ts";
import { branchName, claimRef, LABELS } from "./state.ts";

/** Why the run can't take the Claim: the reason the `claim` event carries. */
export type Refused = { refused: string };

/** The Claim Gate's jq program: passes only if the issue is ready-for-agent, not ready-for-human, and unassigned. */
export function claimGate(issue: string): string {
  return `if ([.labels[].name] | index("${LABELS.ready}")) and ([.labels[].name] | index("${LABELS.human}") | not) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ${LABELS.ready}, is labeled ${LABELS.human}, or is already assigned") end`;
}

/** The command that clears the Claim on `issue`, for a reason or a warning to name. */
const clearCommand = (repo: string, issue: string) =>
  `npm run work -- ${repo} ${issue} --clear-claim`;

/**
 * Deletes the Claim on `issue`, with `env` carrying the Target Repo's GH_TOKEN. Returns GitHub's
 * reason when that fails; undefined once the Claim is gone, and when there was none.
 */
export function clearClaim(
  repo: string,
  issue: string,
  env: Record<string, string | undefined>,
): string | undefined {
  try {
    gh(env, ["api", "-X", "DELETE", `repos/${repo}/git/${claimRef(issue)}`]);
  } catch (error) {
    const reason = ghReason(error);
    // GitHub answers a missing ref with 422, as it does a second create: the message tells them apart.
    if (!reason.includes("Reference does not exist")) return reason;
  }
}

/** The issue a Claim is on, and what its comments start with. */
type On = { repo: string; issue: string; signature: string };

/** This run's hold on one issue: its ref, refs/claims/issue-<n>, exists (ADR 0003). */
export class Claim {
  private readonly on: On;

  private readonly env: Record<string, string | undefined>;

  /** Set when the claim edit failed partway: gh's reason. Still a Claim, because it must be handed back. */
  readonly partial?: string;

  private constructor(
    on: On,
    env: Record<string, string | undefined>,
    partial?: string,
  ) {
    this.on = on;
    this.env = env;
    this.partial = partial;
  }

  /**
   * Takes the Claim on `issue`, its ref at `head`, the default branch's head. The Claim Gate refuses
   * unless a human approved the issue (ready-for-agent), it isn't waiting for one (ready-for-human)
   * and nobody has claimed it (no assignee); any gh failure refuses too. Only the run that holds the
   * Claim edits the issue, and the gate is read again once it's taken: a run that ended in between
   * may have left it claimed.
   */
  static take(
    { head, ...on }: On & { head: string },
    env: Record<string, string | undefined>,
  ): Claim | Refused {
    const { repo, issue } = on;
    const gate = () =>
      gh(env, [
        "issue",
        "view",
        issue,
        "--repo",
        repo,
        "--json",
        "labels,assignees",
        "--jq",
        claimGate(issue),
      ]);
    try {
      gate();
      gh(env, [
        "label",
        "create",
        LABELS.working,
        "--repo",
        repo,
        "--color",
        "FBCA04",
        "--description",
        "An agent is working on this issue",
        "--force",
      ]);
    } catch (error) {
      return { refused: ghReason(error) };
    }
    // A refusal deletes nothing: a ref carries no owner, so the delete could take another run's Claim.
    try {
      gh(env, [
        "api",
        "-X",
        "POST",
        `repos/${repo}/git/refs`,
        "-f",
        `ref=${claimRef(issue)}`,
        "-f",
        `sha=${head}`,
      ]);
    } catch (error) {
      const reason = ghReason(error);
      // GitHub answers a second create with 422 "Reference already exists"; a missing ref is a 422 too, so go by the message.
      if (reason.includes("Reference already exists"))
        return {
          refused: `another run holds the Claim on #${issue}. If that run is dead, clear it: ${clearCommand(repo, issue)}`,
        };
      // A create that timed out may have made the ref all the same.
      return {
        refused: `can't take the Claim on #${issue}: ${reason}. If GitHub made it anyway and no run is working #${issue}, clear it: ${clearCommand(repo, issue)}`,
      };
    }
    // Only now: a Frontend hands back a run that died only if it saw this, so one that never took the Claim can't cost another run its own.
    emit({ type: "held", issue });
    const claim = new Claim(on, env);
    try {
      gate();
    } catch (error) {
      claim.drop();
      return { refused: ghReason(error) };
    }
    try {
      gh(env, [
        "issue",
        "edit",
        issue,
        "--repo",
        repo,
        "--add-assignee",
        "@me",
        "--add-label",
        LABELS.working,
        "--remove-label",
        LABELS.ready,
      ]);
    } catch (error) {
      // gh may have applied some or all of the edit: a failure past the claim, so the Hand-back undoes what landed.
      return new Claim(on, env, ghReason(error));
    }
    return claim;
  }

  /**
   * After the run failed or stopped unfinished past the claim: hands the issue back to the Claim Gate
   * and comments why on it, naming the `kept` work. Leaves the issue alone if its PR is open or it is
   * labeled ready-for-human (the agent marked itself blocked, or a human took it). Returns one line for
   * the dev; if a step fails, the line still names the failure and says what to finish by hand.
   */
  handBack(
    failure: RunFailure,
    { count, kept }: { count?: number; kept: string },
  ): string {
    const { repo, issue, signature } = this.on;
    const env = this.env;
    const resets = failure.kind === "usage-limit" ? failure.resets : undefined;
    const heading = failure.agent
      ? "Agent run failed"
      : "Run failed after claiming";
    const lead = resets
      ? `usage limit hit, resets ${resets}.`
      : `${heading.toLowerCase()}.`;
    const rerun = `Rerun${resets ? " after reset" : ""}: npm run work -- ${repo} ${issue}`;

    let status: string;
    let next: string;
    try {
      const pr = newestPr(repo, branchName(issue), env);
      const { labels } = JSON.parse(
        gh(env, ["issue", "view", issue, "--repo", repo, "--json", "labels"]),
      ) as { labels: { name: string }[] };
      if (pr?.state === "OPEN") {
        // A finished run keeps agent:working while its PR is open; a rerun would duplicate it.
        [status, next] = [
          `left claimed (PR #${pr.number} is open)`,
          `Review PR #${pr.number}.`,
        ];
      } else if (labels.some((l) => l.name === LABELS.human)) {
        [status, next] = [
          `left as is (labeled ${LABELS.human})`,
          "It waits for a human.",
        ];
      } else {
        gh(env, [
          "issue",
          "edit",
          issue,
          "--repo",
          repo,
          "--remove-assignee",
          "@me",
          "--remove-label",
          LABELS.working,
          "--add-label",
          LABELS.ready,
        ]);
        [status, next] = ["handed back", rerun];
      }
    } catch (error) {
      // Nor will the comment carry the reason: show it here.
      return `${lead} Handing #${issue} back failed: ${(error as Error).message.trim()}\n${failure.reason}\nReset it by hand: unassign it, remove ${LABELS.working}, add ${LABELS.ready}. ${rerun}`;
    }

    try {
      gh(
        env,
        ["issue", "comment", issue, "--repo", repo, "--body-file", "-"],
        [
          signature,
          `## ${heading}`,
          ...(failure.reason ? ["```text\n" + failure.reason + "\n```"] : []),
          ...(resets ? [`Usage limit resets ${resets}.`] : []),
          `#${issue} ${status}; ${kept}.${count ? " The next run continues from them." : ""}`,
          next,
        ].join("\n\n"),
      );
    } catch (error) {
      // The comment would have carried the reason: show it here instead.
      return `${lead} #${issue} ${status}, but commenting on it failed: ${(error as Error).message.trim()}\n${failure.reason}\n${next}`;
    }
    return `${lead} #${issue} ${status}; ${kept}. ${next}`;
  }

  /** Drops the Claim, the last gh call of every outcome the factory finishes itself. A failure only warns: the outcome stands. */
  drop(): void {
    const { repo, issue } = this.on;
    const failure = clearClaim(repo, issue, this.env);
    if (failure)
      emit({
        type: "message",
        level: "warning",
        text: `can't drop the Claim on #${issue}: ${failure}. Once this run has ended, clear it: ${clearCommand(repo, issue)}`,
      });
  }
}
