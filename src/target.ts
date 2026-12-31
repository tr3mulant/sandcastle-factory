import { parseArgs } from "node:util";
import type { Stop } from "./stop.ts";

/** The Signature when the caller passes no --signature. */
export const DEFAULT_SIGNATURE =
  "> [!NOTE]\n> 🏖️ **[Sandcastle Foreman](https://github.com/tr3mulant/sandcastle-factory) on shift**";

/** Who and what one run is for: the Target Repo, its issue and the tokens to reach them. */
export type Target = {
  repo: string;
  issue: string;

  /** Lowercase <owner>__<repo>: names the Overrides folder, the repo lock and `.runs/<tag>`, state every Factory Version shares. */
  tag: string;

  /** <tag>-<Factory Version>: the Sandbox Image tag, so each Factory Version builds its own images. */
  imageTag: string;

  /** Build with --pull --no-cache. The only refresh; Overrides, the clone and inputs stay as they are. */
  fresh: boolean;

  /** Printed when the build fails twice or the sandbox won't start. */
  freshCommand: string;

  /** The Signature: markdown every comment and PR body the agent posts starts with. */
  signature: string;
  ghToken: string;
  claudeToken: string;
  clonePath: string;
};

/** The command line and tokens alone: enough to clone the Target Repo before planRun reads it. */
export function parseTarget(
  args: readonly string[],
  env: Record<string, string | undefined>,
): Target | Stop {
  const usage = {
    stop: "usage: npm run work -- <owner>/<repo> <issue-number> [--fresh] [--signature <markdown>]",
  };
  let parsed;
  try {
    // strict: unknown options, extra positionals and a flag as --signature's value all throw.
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      tokens: true,
      options: { fresh: { type: "boolean" }, signature: { type: "string" } },
    });
  } catch {
    return usage;
  }
  const {
    values: { fresh = false, signature },
    positionals: [repo = "", issue = "", ...extra],
    tokens,
  } = parsed;
  const names = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  const badOption =
    extra.length > 0 ||
    new Set(names).size < names.length ||
    (signature !== undefined && !signature.trim());
  const checked = checkIssue(repo, issue);
  if (!checked || badOption) return usage;
  const { owner, name, joined, tokenVar } = checked;
  const ghToken = env[tokenVar] || env.GH_TOKEN;
  const claudeToken = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!ghToken || !claudeToken)
    return {
      stop: `.env needs CLAUDE_CODE_OAUTH_TOKEN and ${tokenVar} (or GH_TOKEN)`,
    };
  const tag = joined.toLowerCase();
  // ponytail: a run started without the Launcher is "dev", so two such clones share one image tag,
  // as every run did before Factory Versions; derive it from the code's directory if that matters.
  const version = env.FACTORY_VERSION || "dev";
  if (!/^[\w.-]+$/.test(version))
    return {
      stop: `FACTORY_VERSION must be letters, digits, ".", "_" or "-", got ${JSON.stringify(version)}`,
    };
  const imageTag = `${tag}-${version}`;
  if (imageTag.length > 128)
    return {
      stop: `image tag ${imageTag} is over Docker's 128-character limit`,
    };
  return {
    repo,
    issue,
    tag,
    imageTag,
    fresh,
    freshCommand: `npm run work -- ${repo} ${issue} --fresh`,
    signature: signature ?? DEFAULT_SIGNATURE,
    ghToken,
    claudeToken,
    clonePath: `.repos/${owner}/${name}`,
  };
}

/**
 * `repo` split into its owner and name, with the name of its own GitHub token's variable; undefined
 * when `repo` or `issue` has an unsafe character: both end up in paths, URLs and shell commands.
 */
function checkIssue(repo: string, issue: string) {
  const [, owner, name] =
    repo.match(/^([A-Za-z0-9][A-Za-z0-9-]*)\/([\w.-]+)$/) ?? [];
  if (!owner || !name || /^\.+$/.test(name) || !/^\d+$/.test(issue)) return;
  // GitHub owners can't contain "_", so the first "__" always marks the boundary.
  const joined = `${owner}__${name}`;
  return {
    owner,
    name,
    joined,
    tokenVar: `GH_TOKEN_${joined.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`,
  };
}

/** The Target Repo, the issue and the repo's GitHub token for `--clear-claim`, which needs nothing else from the environment. */
export function parseClearClaim(
  args: readonly string[],
  env: Record<string, string | undefined>,
): { repo: string; issue: string; ghToken: string } | Stop {
  const usage = {
    stop: "usage: npm run work -- <owner>/<repo> <issue-number> --clear-claim",
  };
  let parsed;
  try {
    // strict: any other option throws.
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { "clear-claim": { type: "boolean" } },
    });
  } catch {
    return usage;
  }
  const [repo = "", issue = "", ...extra] = parsed.positionals;
  const checked = checkIssue(repo, issue);
  if (!checked || extra.length) return usage;
  const ghToken = env[checked.tokenVar] || env.GH_TOKEN;
  if (!ghToken) return { stop: `.env needs ${checked.tokenVar} (or GH_TOKEN)` };
  return { repo, issue, ghToken };
}
