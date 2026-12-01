import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { planRun } from "./run-plan.ts";

const env = { CLAUDE_CODE_OAUTH_TOKEN: "claude", GH_TOKEN_ACME__WIDGET_API: "gh" };
const overrideBase = "FROM debian:trixie-slim\nRUN apt-get update && apt-get install -y php-cli\n";
const withOverride = (path: string) => (path === ".overrides/acme__widget-api/Dockerfile" ? overrideBase : undefined);
const anyOverride = () => overrideBase;
const nothing = () => undefined;
const usage = "usage: npm run work -- <owner>/<repo> <issue-number>";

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

// A fixture Target Repo (plus Overrides) as a map of factory-relative paths.
const files = (map: Record<string, string>) => (path: string) => map[path];
const repoFile = (name: string) => `.repos/acme/widget-api/${name}`;
const composer = (json: object) => JSON.stringify(json);

test("detects a PHP repo with no ext-* from composer.json's require.php", () => {
  const p = plan(["acme/widget-api", "1"], env, files({ [repoFile("composer.json")]: composer({ require: { php: "^8.4" } }) }));
  assert.equal(p.baseSource, "detected: php 8.4, composer");
  assert.equal(p.dockerfile.match(/^FROM .*/m)?.[0], "FROM php:8.4-cli-trixie");
  assert.match(p.dockerfile, /^COPY --from=composer:2 /m);
  assert.doesNotMatch(p.dockerfile, /install-php-extensions/);
  assert.match(p.dockerfile, /useradd .*agent/);
});

const phpRepo = (require: object, lock?: object) =>
  files({ [repoFile("composer.json")]: composer({ require }), ...(lock && { [repoFile("composer.lock")]: composer(lock) }) });

test("maps require.php to the lowest supported PHP version it allows", () => {
  for (const [constraint, version] of [
    ["^8.4", "8.4"], ["~8.3.2", "8.3"], [">=8.1", "8.2"], ["^7.4 || ^8.3", "8.3"], ["^7.4|^8.0", "8.2"],
    [">=8.3 <8.5", "8.3"], [">8.4.1", "8.4"], ["8.5.*", "8.5"], ["8.3.1", "8.3"], [">=8.2,<8.4", "8.2"], ["^8.5@dev", "8.5"],
  ]) {
    const p = plan(["acme/widget-api", "1"], env, phpRepo({ php: constraint }));
    assert.equal(p.dockerfile.match(/^FROM .*/m)?.[0], `FROM php:${version}-cli-trixie`, constraint);
  }
});

test("with no require.php, uses the newest supported PHP", () => {
  assert.match(plan(["acme/widget-api", "1"], env, phpRepo({})).dockerfile, /^FROM php:8\.5-cli-trixie$/m);
});

test("stops on a PHP constraint no supported version satisfies, naming the Override path", () => {
  for (const constraint of ["^7.4", "<8.2", "^9.0", "not-a-version"]) {
    assert.deepEqual(planRun(["acme/widget-api", "1"], env, phpRepo({ php: constraint })), {
      stop: `no supported PHP (8.2, 8.3, 8.4, 8.5) matches require.php "${constraint}": write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
    }, constraint);
  }
});

test("installs exactly the ext-* extensions in composer.json and composer.lock", () => {
  const p = plan(["acme/widget-api", "1"], env, phpRepo(
    { php: "^8.3", "ext-intl": "*", "ext-json": "*" },
    {
      packages: [{ name: "a/b", require: { php: ">=8.1", "ext-gd": "*", "ext-intl": "*" } }],
      "packages-dev": [{ name: "c/d", require: { "ext-zip": "*" } }],
      platform: { php: "^8.3", "ext-intl": "*" },
    },
  ));
  assert.equal(p.baseSource, "detected: php 8.3, ext gd intl json zip, composer");
  assert.match(p.dockerfile, /^RUN install-php-extensions gd intl json zip$/m);
});

test("picks up ext-* declared only in composer.lock", () => {
  const p = plan(["acme/widget-api", "1"], env, phpRepo({ php: "^8.4" }, { packages: [{ name: "a/b", require: { "ext-mbstring": "*" } }] }));
  assert.equal(p.baseSource, "detected: php 8.4, ext mbstring, composer");
  assert.match(p.dockerfile, /^RUN install-php-extensions mbstring$/m);
});

test("a Detection image always installs the common system libraries", () => {
  const p = plan(["acme/widget-api", "1"], env, phpRepo({ php: "^8.4" }));
  assert.match(p.dockerfile, /^RUN apt-get update && apt-get install -y .*\blibzip-dev\b.*\blibicu-dev\b/m);
});

test("an Override Dockerfile still wins over Detection", () => {
  const p = plan(["acme/widget-api", "1"], env, files({
    ".overrides/acme__widget-api/Dockerfile": overrideBase,
    [repoFile("composer.json")]: composer({ require: { php: "^7.4" } }),
  }));
  assert.equal(p.baseSource, "using override Dockerfile");
  assert.equal(p.dockerfile.match(/^FROM .*/m)?.[0], "FROM debian:trixie-slim");
});

test("a PHP repo installs its dependencies with Composer, under any Base Image", () => {
  assert.deepEqual(plan(["acme/widget-api", "1"], env, phpRepo({ php: "^8.4" })).installCommands, ["composer install --no-interaction"]);
  assert.deepEqual(plan(["acme/widget-api", "1"], env, files({
    ".overrides/acme__widget-api/Dockerfile": overrideBase,
    [repoFile("composer.json")]: composer({}),
  })).installCommands, ["composer install --no-interaction"]);
  assert.deepEqual(plan(["acme/widget-api", "1"]).installCommands, []);
});

test("stops on a composer.json that isn't JSON", () => {
  assert.deepEqual(planRun(["acme/widget-api", "1"], env, files({ [repoFile("composer.json")]: "{" })), {
    stop: "can't parse composer.json or composer.lock: fix it, or write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile",
  });
});
