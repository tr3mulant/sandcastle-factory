import type { Files, Reader } from "./detect/stack.ts";
import { detectionBase, STACK_PRIORITY } from "./detection.ts";
import { buildDockerfile, FACTORY_LAYER } from "./dockerfile.ts";
import { parsePackageList } from "./package-list.ts";
import { isStop, type Stop } from "./stop.ts";
import { parseTarget, type Target } from "./target.ts";

export { mergePackageList } from "./package-list.ts";

/**
 * A file the factory shares with the sandbox: its path on the host (relative to the factory
 * checkout) and inside the sandbox.
 */
type Shared = { host: string; sandbox: string };

/** What one run needs: the output of {@link planRun}. */
export type RunPlan = {
  target: Target;
  base: {
    /** Where the Base Image came from, printed at the start of the run. */
    source: string;

    /**
     * Set when the Base Image is the Target Repo's devcontainer: build it first with `devcontainer build`.
     * pull: with --fresh, an image-only devcontainer's image. devcontainer build --no-cache pulls
     * whenever it builds, but with no Dockerfile and no features it builds nothing, so a stale
     * local copy would survive.
     */
    devcontainer?: { config: string; image: string; pull?: string };
  };
  image: {
    name: string;
    dockerfile: string;

    /** The Overrides folder, so an Override Dockerfile can COPY its own files. */
    context: string;
    packageList: string;

    /** The Package List's names, installed in their own layer on top. */
    packages: string[];
  };
  run: {
    /** Cleared each run, mounted into the sandbox; add-package records into it. */
    dir: Shared;

    /** The packages the agent added with add-package. */
    record: Shared;

    /** Each failed dependency install's output, for the prompt. */
    installFailed: Shared;

    /** Touched by the first sandbox hook: missing after a failed run means the sandbox never started. */
    started: Shared;

    /** Touched by the Claim Gate once it claimed the issue: present after a failed run means hand the issue back. */
    claimed: Shared;

    /** One dependency install per detected Stack, run when the sandbox starts. */
    installCommands: string[];

    /** jq program for the Claim Gate: passes only if the issue is ready-for-agent and unassigned. */
    claimGate: string;
  };
};

const RUN_MOUNT = "/home/agent/.factory-run";
const RUN_RECORD = "packages-added";
const INSTALL_FAILED = "install-failed";

/**
 * The sandbox hook for the dependency installs. Runs every one and always exits 0, so a failed
 * install never stops the run: each failure's output lands in <dir>/INSTALL_FAILED, which the
 * prompt shows the agent. The timeout stays under the hook's 600 s, so a hung install fails too.
 */
export function installHook(commands: string[], dir: string): string {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const each = `d=$1; shift; for c; do sh -c "$c" > "$d/install.log" 2>&1 || { s=$?; cat "$d/install.log"; printf '%s exited with status %s\\n' "$c" "$s"; } >> "$d/${INSTALL_FAILED}"; done`;
  return `timeout 570 sh -c ${quote(each)} sh ${dir} ${commands.map(quote).join(" ")} || echo "install exited with status $?" >> ${dir}/${INSTALL_FAILED}; rm -f ${dir}/install.log; true`;
}

/** devcontainer.json is JSONC: drop comments, then trailing commas, leaving strings alone. */
function parseJsonc(text: string): unknown {
  const string = /"(?:\\.|[^"\\])*"/.source;
  const noComments = text.replace(new RegExp(`(${string})|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), (_, s) => s ?? "");
  return JSON.parse(noComments.replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_, s) => s ?? ""));
}

type Base = RunPlan["base"] & { dockerfile: string };

/**
 * The Run Plan: a pure function from the command line, the environment and a read-only view of
 * the factory checkout's files to either a stop reason or what one run needs. No fs, network or
 * process access, so it can be tested alone.
 *
 * factory sees the factory checkout (Overrides and the Factory Layer); targetRepo sees the Target Repo's files.
 */
export function planRun(
  args: readonly string[],
  env: Record<string, string | undefined>,
  { read, exists }: Files,
  targetRepo: Files,
): RunPlan | Stop {
  const target = parseTarget(args, env);
  if (isStop(target)) return target;
  const { repo, issue, tag } = target;
  const overrides = `.overrides/${tag}`;
  const overridePath = `${overrides}/Dockerfile`;
  // Detection runs under every Base Image: its installs always apply, its stops only when it is the base.
  const detected = STACK_PRIORITY.map((detect) => detect(targetRepo, overridePath)).filter((d) => d !== undefined);
  const override = read(overridePath);
  const skipDevcontainer = exists(`${overrides}/skip-devcontainer`);
  const base: Base | Stop = override !== undefined
    ? { dockerfile: override, source: "using override Dockerfile" }
    : (skipDevcontainer ? undefined : devcontainerBase(target, targetRepo.read)) ?? detectionBase(repo, overridePath, detected);
  if (isStop(base)) return base;
  const packageList = `${overrides}/packages`;
  const packages = parsePackageList(read(packageList) ?? "", packageList);
  if (isStop(packages)) return packages;
  const factoryLayer = read(FACTORY_LAYER);
  if (factoryLayer === undefined) return { stop: `${FACTORY_LAYER} is missing from the factory checkout` };
  const dir = { host: `${overrides}/.run`, sandbox: RUN_MOUNT };
  const shared = (name: string) => ({ host: `${dir.host}/${name}`, sandbox: `${dir.sandbox}/${name}` });
  return {
    target,
    base: { source: base.source, devcontainer: base.devcontainer },
    // Every Base Image (Override, devcontainer or Detection) gets the Factory Layer.
    image: { name: `sandcastle:${tag}`, dockerfile: buildDockerfile(base.dockerfile, factoryLayer, packages), context: overrides, packageList, packages },
    run: {
      dir,
      record: shared(RUN_RECORD),
      installFailed: shared(INSTALL_FAILED),
      started: shared("sandbox-started"),
      claimed: shared("issue-claimed"),
      installCommands: detected.flatMap((d) => d.install ?? []),
      claimGate: `if ([.labels[].name] | index("ready-for-agent")) and (.assignees | length == 0) then "claiming #${issue}" else error("#${issue} is not labeled ready-for-agent, or is already assigned") end`,
    },
  };
}

/** The Target Repo's first non-compose devcontainer, if any (compose devcontainers aren't supported). */
function devcontainerBase({ repo, tag, fresh }: Target, read: Reader): Base | Stop | undefined {
  for (const config of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
    const text = read(config);
    if (text === undefined) continue;
    let json: { dockerComposeFile?: unknown; image?: unknown; build?: unknown; features?: object };
    try {
      json = parseJsonc(text) as typeof json;
    } catch {
      return { stop: `${config} in ${repo} isn't valid JSON(C)` };
    }
    if (json?.dockerComposeFile !== undefined) return;
    const imageOnly = typeof json.image === "string" && json.build === undefined && !Object.keys(json.features ?? {}).length;
    let pull: string | undefined;
    if (fresh && imageOnly) {
      // It ends up as docker pull's argument, so nothing that reads as an option.
      if (!/^[\w][\w.\/:@-]*$/.test(json.image as string)) {
        return { stop: `${config} in ${repo} has image ${JSON.stringify(json.image)}, which isn't an image reference` };
      }
      pull = json.image as string;
    }
    const image = `sandcastle-base:${tag}`;
    return { dockerfile: `FROM ${image}`, source: `using devcontainer ${config}`, devcontainer: { config, image, ...(pull && { pull }) } };
  }
}
