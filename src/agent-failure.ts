/** Why the agent stopped after the claim, trimmed for a public issue comment. `dirty`: Sandcastle kept its worktree for uncommitted changes. */
export type AgentFailure = ({ kind: "usage-limit"; resets: string } | { kind: "other" }) & { reason: string; dirty: boolean };

/** Sandcastle's errors once the agent is running; any other error comes before the claim or has nothing to do with it. */
const AGENT_TAGS = ["AgentError", "AgentIdleTimeoutError"];

/** How much of the error a public comment gets: enough to say why. */
const MAX_LINES = 5;
const MAX_LINE = 200;

/** run() rejects with Effect's FiberFailure, which keeps Sandcastle's error inside a Cause under this key. */
const CAUSE = Symbol.for("effect/Runtime/FiberFailure/Cause");
type Cause = { _tag: string; error?: unknown; left?: Cause; right?: Cause };

/** The first Fail in a Cause tree. */
function failed(cause: Cause | undefined): unknown {
  if (!cause) return undefined;
  return cause._tag === "Fail" ? cause.error : failed(cause.left) ?? failed(cause.right);
}

/** A whole stdout event of the agent's stream-json, tool results and all. */
function isJson(line: string) {
  try {
    return typeof JSON.parse(line) === "object";
  } catch {
    return false;
  }
}

/**
 * The failure of an agent that already ran, or undefined for any error before it (gate refused,
 * image, sandbox). Sandcastle gives a usage limit no code or reset field, only Claude's stderr in
 * the message: "You've hit your 5-hour limit · resets 7am (UTC)".
 */
export function agentFailure(thrown: unknown): AgentFailure | undefined {
  const error = failed((thrown as { [CAUSE]?: Cause } | null)?.[CAUSE]);
  if (!(error instanceof Error && "_tag" in error && AGENT_TAGS.includes(String(error._tag)))) return undefined;
  // With no stderr, Sandcastle appends the agent's stdout events: JSON lines stay private.
  const reason = error.message.split("\n").filter((l) => l.trim() && !isJson(l)).slice(0, MAX_LINES).map((l) => l.slice(0, MAX_LINE)).join("\n");
  const dirty = "preservedWorktreePath" in error && Boolean(error.preservedWorktreePath);
  const resets = error.message.match(/You[’']ve hit your (?:[^\n]* )?limit · resets ([^\n]+)/)?.[1]?.trim();
  return resets ? { kind: "usage-limit", resets, reason, dirty } : { kind: "other", reason, dirty };
}
