/**
 * Why a claimed run failed, trimmed for a public issue comment. `agent`: the agent itself failed, not
 * the sandbox's start, sync or teardown. `dirty`: Sandcastle kept its worktree for uncommitted changes.
 */
export type RunFailure = (
  | { kind: "usage-limit"; resets: string; agent: true }
  | { kind: "other"; agent: boolean }
) & { reason: string; dirty: boolean };

/** Sandcastle's errors once the agent is running. */
const AGENT_TAGS = ["AgentError", "AgentIdleTimeoutError"];

/** How much of the error a public comment gets: enough to say why. */
const MAX_LINES = 5;
const MAX_LINE = 200;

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
export function runFailure(thrown: unknown, dirty = false): RunFailure {
  // Sandcastle rejects with its own tagged error.
  const agent =
    thrown instanceof Error &&
    "_tag" in thrown &&
    AGENT_TAGS.includes(String(thrown._tag));
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  // With no stderr, Sandcastle appends the agent's stdout events: JSON lines stay private.
  const reason = message
    .split("\n")
    .filter((l) => l.trim() && !isJson(l))
    .slice(0, MAX_LINES)
    .map((l) => l.slice(0, MAX_LINE))
    .join("\n");
  const resets = agent
    ? message
        .match(/You[’']ve hit your (?:[^\n]* )?limit · resets ([^\n]+)/)?.[1]
        ?.trim()
    : undefined;
  return resets
    ? { kind: "usage-limit", resets, reason, dirty, agent: true }
    : { kind: "other", reason, dirty, agent };
}

/**
 * A usage limit's reset as ISO 8601 UTC without milliseconds: the next occurrence of its time strictly
 * after `now`. Only Claude's "<h>[:mm](am|pm) (UTC)" converts; any other text is undefined.
 */
export function resetsAt(resets: string, now: Date): string | undefined {
  const m = resets.trim().match(/^(\d{1,2})(?::(\d{2}))?(am|pm) \(UTC\)$/i);
  if (!m) return undefined;
  const [hour, minute] = [Number(m[1]), Number(m[2] ?? 0)];
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  const at = new Date(now);
  at.setUTCHours(
    (hour % 12) + (m[3]!.toLowerCase() === "pm" ? 12 : 0),
    minute,
    0,
    0,
  );
  if (at <= now) at.setUTCDate(at.getUTCDate() + 1);
  return at.toISOString().replace(".000Z", "Z");
}
