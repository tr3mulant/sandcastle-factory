/**
 * The State Version: whether two Factory Versions can share the factory's state (see ADR 0002).
 * Bump it when a run on the previous State Version would not work beside a change to a shape
 * test/state-version.test.ts pins. A change to the pinned Sandcastle version always bumps it.
 */
export const STATE_VERSION = 2;

/** The issue labels the factory reads and writes. */
export const LABELS = {
  ready: "ready-for-agent",
  working: "agent:working",
  human: "ready-for-human",
} as const;

/** The repo lock of the Target Repo with this tag, from the state folder. */
export const lockPath = (tag: string) => `.repos/.locks/${tag}`;

/** The branch a run works an issue on. */
export const branchName = (issue: string) => `agent/issue-${issue}`;

/** The Claim on an issue: a ref in the Target Repo that only one run can create (ADR 0003). */
export const claimRef = (issue: string) => `refs/claims/issue-${issue}`;
