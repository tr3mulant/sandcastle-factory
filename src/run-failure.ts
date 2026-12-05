/**
 * Why a claimed run failed, trimmed for a public issue comment. `agent`: the agent itself failed, not
 * a hook, sync or teardown. `dirty`: Sandcastle kept its worktree for uncommitted changes.
 */
export type RunFailure = ({ kind: "usage-limit"; resets: string; agent: true } | { kind: "other"; agent: boolean }) & { reason: string; dirty: boolean };

/** Sandcastle's errors once the agent is running. */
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
 * The failure of a run that already claimed its issue, whatever failed. Only an agent failure can be
 * a usage limit: Sandcastle gives it no code or reset field, only Claude's stderr in the message:
 * "You've hit your 5-hour limit · resets 7am (UTC)".
 */
export function runFailure(thrown: unknown): RunFailure {
  const inner = failed((thrown as { [CAUSE]?: Cause } | null)?.[CAUSE]);
  // Only an error unwrapped from the Cause is Sandcastle's own, so only it can be the agent's.
  const agent = inner instanceof Error && "_tag" in inner && AGENT_TAGS.includes(String(inner._tag));
  const error = inner ?? thrown;
  const message = error instanceof Error ? error.message : String(error);
  // With no stderr, Sandcastle appends the agent's stdout events: JSON lines stay private.
  const reason = message.split("\n").filter((l) => l.trim() && !isJson(l)).slice(0, MAX_LINES).map((l) => l.slice(0, MAX_LINE)).join("\n");
  const dirty = Boolean((error as { preservedWorktreePath?: unknown } | null)?.preservedWorktreePath);
  const resets = agent ? message.match(/You[’']ve hit your (?:[^\n]* )?limit · resets ([^\n]+)/)?.[1]?.trim() : undefined;
  return resets ? { kind: "usage-limit", resets, reason, dirty, agent: true } : { kind: "other", reason, dirty, agent };
}
