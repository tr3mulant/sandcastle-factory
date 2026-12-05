/** Why the agent stopped after the claim, trimmed for a public issue comment. */
export type AgentFailure = { kind: "usage-limit"; resets: string; reason: string } | { kind: "other"; reason: string };

/** Sandcastle's errors once the agent is running; any other error comes before the claim or has nothing to do with it. */
const AGENT_TAGS = ["AgentError", "AgentIdleTimeoutError"];

/**
 * The failure of an agent that already ran, or undefined for any error before it (gate refused,
 * image, sandbox). Sandcastle gives a usage limit no code or reset field, only Claude's stderr in
 * the message: "You've hit your 5-hour limit · resets 7am (UTC)".
 */
export function agentFailure(error: unknown): AgentFailure | undefined {
  if (!(error instanceof Error) || !AGENT_TAGS.includes((error as { _tag?: string })._tag ?? "")) return undefined;
  // The first few lines, each cut short: enough to say why, little enough to post publicly. With no
  // stderr, Sandcastle appends the agent's stdout events, tool results and all: JSON lines stay private.
  const reason = error.message.split("\n").filter((l) => l.trim() && !l.trimStart().startsWith("{")).slice(0, 5).map((l) => l.slice(0, 200)).join("\n");
  const resets = error.message.match(/You[’']ve hit your [^\n]* limit · resets ([^\n]+)/)?.[1]?.trim();
  return resets ? { kind: "usage-limit", resets, reason } : { kind: "other", reason };
}
