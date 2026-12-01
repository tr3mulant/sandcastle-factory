import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mergePackageList, planRun } from "./run-plan.ts";

const env = { CLAUDE_CODE_OAUTH_TOKEN: "claude", GH_TOKEN_ACME__WIDGET_API: "gh" };
const overrideBase = "FROM debian:trixie-slim\nRUN apt-get update && apt-get install -y php-cli\n";
const withOverride = (path: string) => (path === ".overrides/acme__widget-api/Dockerfile" ? overrideBase : undefined);
const anyOverride = (path: string) => (path.endsWith("/Dockerfile") ? overrideBase : undefined);
const nothing = () => undefined;
const usage = "usage: npm run work -- <owner>/<repo> <issue-number> [--fresh]";

function plan(args: string[], e: Record<string, string | undefined> = env, read: (path: string) => string | undefined = withOverride) {
  const p = planRun(args, e, read);
  assert.ok(!("stop" in p), JSON.stringify(p));
  return p;
}

test("rejects an invalid owner/repo or issue", () => {
  for (const args of [[], ["acme"], ["acme", "1"], ["acme/widget"], ["acme/..", "1"], ["acme/.", "1"], ["../etc", "1"], ["acme/a b", "1"], ["acme/r;rm", "1"], ["a_b/repo", "1"], ["-acme/repo", "1"], ["acme/repo/x", "1"], ["acme/repo", "1a"], ["acme/repo", "-1"]]) {
    assert.deepEqual(planRun(args, env, anyOverride), { stop: usage }, JSON.stringify(args));
  }
});

test("joins owner and repo with __ for the image tag and token, and clones under .repos", () => {
  const p = plan(["acme/widget-api", "42"]);
  assert.equal(p.repo, "acme/widget-api");
  assert.equal(p.issue, "42");
  assert.equal(p.clonePath, ".repos/acme/widget-api");
  assert.equal(p.imageName, "sandcastle:acme__widget-api");
  assert.equal(p.ghToken, "gh");
  assert.equal(p.claudeToken, "claude");
});

test("lowercases the image tag and uppercases the token name", () => {
  const p = plan(["Acme/Widget.api", "1"], { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN_ACME__WIDGET_API: "per-repo" }, anyOverride);
  assert.equal(p.imageName, "sandcastle:acme__widget.api");
  assert.equal(p.ghToken, "per-repo");
});

test("prefers the per-repo token and falls back to GH_TOKEN", () => {
  assert.equal(plan(["acme/widget-api", "1"], { ...env, GH_TOKEN: "broad" }).ghToken, "gh");
  assert.equal(plan(["acme/other", "1"], { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "broad" }, anyOverride).ghToken, "broad");
});

test("names the expected token variable when a token is missing", () => {
  const stop = { stop: ".env needs CLAUDE_CODE_OAUTH_TOKEN and GH_TOKEN_MY_ORG__MY_REPO_2 (or GH_TOKEN)" };
  assert.deepEqual(planRun(["my-org/my.repo-2", "1"], { CLAUDE_CODE_OAUTH_TOKEN: "c" }, anyOverride), stop);
  assert.deepEqual(planRun(["my-org/my.repo-2", "1"], { GH_TOKEN: "g" }, anyOverride), stop);
});

test("stops when the image tag would exceed 128 characters", () => {
  const owner = "o".repeat(39);
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "g" };
  assert.ok(!("stop" in planRun([`${owner}/${"r".repeat(87)}`, "1"], env, anyOverride)));
  assert.deepEqual(planRun([`${owner}/${"r".repeat(88)}`, "1"], env, anyOverride), {
    stop: `image tag ${owner}__${"r".repeat(88)} is over Docker's 128-character limit`,
  });
});

test("an Override Dockerfile is the Base Image, with the Factory Layer on top", () => {
  const p = plan(["acme/widget-api", "1"]);
  assert.equal(p.baseSource, "using override Dockerfile");
  assert.equal(p.buildContext, ".overrides/acme__widget-api");
  assert.equal(p.dockerfile.match(/^FROM .*/m)?.[0], "FROM debian:trixie-slim");
  assert.match(p.dockerfile, /useradd .*agent/);
  assert.match(p.dockerfile, /claude\.ai\/install\.sh/);
  assert.match(p.dockerfile, /mattpocock-skills/);
  assert.match(p.dockerfile, /^ENTRYPOINT \["sleep", "infinity"\]/m);
});

test("with no Override, stops and prints the Override path to create", () => {
  assert.deepEqual(planRun(["acme/widget-api", "1"], env, nothing), {
    stop: "no Base Image for acme/widget-api: write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile",
  });
});

const withPackages = (packages: string | undefined) => (path: string) =>
  path === ".overrides/acme__widget-api/packages" ? packages : withOverride(path);

test("a Package List becomes one apt install layer on top of the Base Image", () => {
  const { dockerfile } = plan(["acme/widget-api", "1"], env, withPackages("# PHP extras\nphp-gd\n\n  php-intl  \n"));
  assert.match(dockerfile, /^RUN apt-get update && apt-get install -y php-gd php-intl && rm -rf \/var\/lib\/apt\/lists\/\*$/m);
  assert.ok(dockerfile.indexOf("php-gd") > dockerfile.indexOf("FROM debian:trixie-slim"));
});

test("no package layer when the Package List is missing, empty or only comments", () => {
  for (const packages of [undefined, "", "\n  \n# nothing yet\n"]) {
    assert.equal(plan(["acme/widget-api", "1"], env, withPackages(packages)).dockerfile, plan(["acme/widget-api", "1"]).dockerfile, JSON.stringify(packages));
    assert.doesNotMatch(plan(["acme/widget-api", "1"], env, withPackages(packages)).dockerfile, /php-gd/);
  }
});

test("stops on a Package List line that isn't an apt package name", () => {
  for (const line of ["php-gd; rm -rf /", "$(id)", "a b", "-o", "Php"]) {
    assert.deepEqual(planRun(["acme/widget-api", "1"], env, withPackages(`git\n${line}\n`)), {
      stop: `.overrides/acme__widget-api/packages: not an apt package name: ${line}`,
    }, line);
  }
});

function gate(issueJson: object): string {
  return execFileSync("jq", ["-r", plan(["acme/widget-api", "7"]).claimGate], { input: JSON.stringify(issueJson), stdio: "pipe" }).toString().trim();
}

test("claim gate passes a ready-for-agent issue nobody is assigned to", () => {
  assert.equal(gate({ labels: [{ name: "bug" }, { name: "ready-for-agent" }], assignees: [] }), "claiming #7");
});

test("claim gate fails an issue without ready-for-agent", () => {
  assert.throws(() => gate({ labels: [{ name: "bug" }], assignees: [] }), /#7 is not labeled ready-for-agent/);
});

test("claim gate fails an issue that is already assigned", () => {
  assert.throws(() => gate({ labels: [{ name: "ready-for-agent" }], assignees: [{ login: "someone" }] }), /already assigned/);
});

test("Package List merge appends new names after the dev's lines, comments and order", () => {
  assert.deepEqual(mergePackageList("# PHP extras\nphp-intl\n\nphp-gd", "libpng-dev\nzlib1g-dev\n"), {
    list: "# PHP extras\nphp-intl\n\nphp-gd\nlibpng-dev\nzlib1g-dev\n",
    added: ["libpng-dev", "zlib1g-dev"],
    rejected: [],
  });
  assert.deepEqual(mergePackageList("", "libxml2-dev\n").list, "libxml2-dev\n");
});

test("Package List merge skips existing names and duplicates", () => {
  const merged = mergePackageList("php-gd\n# libpng-dev is commented out\n", "php-gd\nlibpng-dev\n  libpng-dev  \nphp-gd\n");
  assert.equal(merged.list, "php-gd\n# libpng-dev is commented out\nlibpng-dev\n");
  assert.deepEqual(merged.added, ["libpng-dev"]);
});

test("Package List merge rejects anything that isn't an apt package name", () => {
  const bad = ["php-gd; rm -rf /", "$(id)", "`id`", "a b", "-o", "Php", "../etc/passwd", "/usr/bin/x", "x", "# comment"];
  const merged = mergePackageList("git\n", ["", ...bad, "", "   "].join("\n"));
  assert.deepEqual(merged, { list: "git\n", added: [], rejected: bad });
});

test("Package List merge with an empty record leaves the list untouched", () => {
  assert.deepEqual(mergePackageList("git", ""), { list: "git", added: [], rejected: [] });
});

test("--fresh is accepted and marks the Run Plan fresh", () => {
  assert.equal(plan(["acme/widget-api", "1"]).fresh, false);
  assert.equal(plan(["acme/widget-api", "1", "--fresh"]).fresh, true);
  assert.deepEqual(planRun(["acme/widget-api", "1", "--stale"], env, anyOverride), { stop: usage });
});

test("the Run Plan carries the filled-in --fresh command to print on failure", () => {
  assert.equal(plan(["acme/widget-api", "42"]).freshCommand, "npm run work -- acme/widget-api 42 --fresh");
});

test("CACHE_DATE sits just above the Claude Code install, below the toolchain", () => {
  const lines = plan(["acme/widget-api", "1"]).dockerfile.split("\n");
  const i = lines.indexOf("ARG CACHE_DATE");
  assert.ok(i > lines.findIndex((l) => l.includes("useradd")), "below the agent user");
  assert.match(lines[i + 1], /claude\.ai\/install\.sh/);
});

const repoFiles = (files: Record<string, string>) => (path: string) => files[path];
const jsonc = `{
  // a comment with "quotes" and a , comma
  "name": "widget // not a comment",
  "build": { "dockerfile": "Dockerfile", }, /* block */
}`;

test("a non-compose devcontainer is the Base Image, built as sandcastle-base:<owner>__<repo>", () => {
  for (const config of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
    const p = plan(["acme/widget-api", "1"], env, repoFiles({ [`.repos/acme/widget-api/${config}`]: jsonc }));
    assert.deepEqual(p.devcontainer, { config, image: "sandcastle-base:acme__widget-api" });
    assert.equal(p.baseSource, `using devcontainer ${config}`);
    assert.equal(p.dockerfile.match(/^FROM .*/m)?.[0], "FROM sandcastle-base:acme__widget-api");
    assert.match(p.dockerfile, /useradd .*agent/);
  }
});

test("every Base Image without apt-get fails the build clearly", () => {
  assert.match(plan(["acme/widget-api", "1"]).dockerfile, /command -v apt-get .*only Debian\/Ubuntu/);
});

test("an Override wins over a devcontainer", () => {
  const p = plan(["acme/widget-api", "1"], env, (path) => withOverride(path) ?? repoFiles({ ".repos/acme/widget-api/.devcontainer.json": "{}" })(path));
  assert.equal(p.devcontainer, undefined);
  assert.equal(p.baseSource, "using override Dockerfile");
});

const nothingFound = { stop: "no Base Image for acme/widget-api: write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile" };

test("a compose devcontainer is ignored", () => {
  const compose = `{ "dockerComposeFile": ["docker-compose.yml"], // compose\n "service": "app", }`;
  assert.deepEqual(planRun(["acme/widget-api", "1"], env, repoFiles({ ".repos/acme/widget-api/.devcontainer/devcontainer.json": compose })), nothingFound);
});

test("skip-devcontainer skips the devcontainer", () => {
  const read = repoFiles({ ".repos/acme/widget-api/.devcontainer.json": "{}", ".overrides/acme__widget-api/skip-devcontainer": "" });
  assert.deepEqual(planRun(["acme/widget-api", "1"], env, read), nothingFound);
});

test("stops on a devcontainer.json that isn't JSON", () => {
  assert.deepEqual(planRun(["acme/widget-api", "1"], env, repoFiles({ ".repos/acme/widget-api/.devcontainer.json": "{ nope" })), {
    stop: ".devcontainer.json in acme/widget-api isn't valid JSON(C)",
  });
});
