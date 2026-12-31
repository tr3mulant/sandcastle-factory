import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installScript,
  mergePackageList,
  planRun,
  type RunPlan,
} from "../src/run-plan.ts";
import { parsePackageList } from "../src/package-list.ts";

const env = {
  CLAUDE_CODE_OAUTH_TOKEN: "claude",
  GH_TOKEN_ACME__WIDGET_API: "gh",
};
const overrideBase =
  "FROM debian:trixie-slim\nRUN apt-get update && apt-get install -y php-cli\n";
// A fixture: the factory checkout's files (Overrides) and the Target Repo's, each as a reader.
type Reader = (path: string) => string | undefined;
type Fixture = { factory?: Reader; repo?: Reader };
const overrideFile: Reader = (path) =>
  path === ".overrides/acme__widget-api/Dockerfile" ? overrideBase : undefined;
const withOverride: Fixture = { factory: overrideFile };
const anyOverride: Fixture = {
  factory: (path) => (path.endsWith("/Dockerfile") ? overrideBase : undefined),
};
const nothing: Fixture = {};
const usage =
  "usage: npm run work -- <owner>/<repo> <issue-number> [--fresh] [--signature <markdown>]";

const files = (read: Reader = () => undefined) => ({
  read,
  exists: (path: string) => read(path) !== undefined,
});
const tryPlan = (
  args: string[],
  e: Record<string, string | undefined>,
  { factory, repo }: Fixture,
) => planRun(args, e, files(factory), files(repo));

function plan(
  args: string[],
  e: Record<string, string | undefined> = env,
  fixture: Fixture = withOverride,
) {
  const p = tryPlan(args, e, fixture);
  assert.ok(!("stop" in p), JSON.stringify(p));
  return p;
}

test("rejects an invalid owner/repo or issue", () => {
  for (const args of [
    [],
    ["acme"],
    ["acme", "1"],
    ["acme/widget"],
    ["acme/..", "1"],
    ["acme/.", "1"],
    ["../etc", "1"],
    ["acme/a b", "1"],
    ["acme/r;rm", "1"],
    ["a_b/repo", "1"],
    ["-acme/repo", "1"],
    ["acme/repo/x", "1"],
    ["acme/repo", "1a"],
    ["acme/repo", "-1"],
  ]) {
    assert.deepEqual(
      tryPlan(args, env, anyOverride),
      { stop: usage },
      JSON.stringify(args),
    );
  }
});

test("joins owner and repo with __ for the image tag and token, and clones under .repos", () => {
  const p = plan(["acme/widget-api", "42"]);
  assert.equal(p.target.repo, "acme/widget-api");
  assert.equal(p.target.issue, "42");
  assert.equal(p.target.clonePath, ".repos/acme/widget-api");
  assert.equal(p.image.name, "sandcastle:acme__widget-api-dev");
  assert.equal(p.target.ghToken, "gh");
  assert.equal(p.target.claudeToken, "claude");
});

test("lowercases the image tag and uppercases the token name", () => {
  const p = plan(
    ["Acme/Widget.api", "1"],
    { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN_ACME__WIDGET_API: "per-repo" },
    anyOverride,
  );
  assert.equal(p.image.name, "sandcastle:acme__widget.api-dev");
  assert.equal(p.target.ghToken, "per-repo");
});

test("prefers the per-repo token and falls back to GH_TOKEN", () => {
  assert.equal(
    plan(["acme/widget-api", "1"], { ...env, GH_TOKEN: "broad" }).target
      .ghToken,
    "gh",
  );
  assert.equal(
    plan(
      ["acme/other", "1"],
      { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "broad" },
      anyOverride,
    ).target.ghToken,
    "broad",
  );
});

test("names the expected token variable when a token is missing", () => {
  const stop = {
    stop: ".env needs CLAUDE_CODE_OAUTH_TOKEN and GH_TOKEN_MY_ORG__MY_REPO_2 (or GH_TOKEN)",
  };
  assert.deepEqual(
    tryPlan(
      ["my-org/my.repo-2", "1"],
      { CLAUDE_CODE_OAUTH_TOKEN: "c" },
      anyOverride,
    ),
    stop,
  );
  assert.deepEqual(
    tryPlan(["my-org/my.repo-2", "1"], { GH_TOKEN: "g" }, anyOverride),
    stop,
  );
});

test("stops when the image tag, with its Factory Version, would exceed 128 characters", () => {
  const owner = "o".repeat(39);
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "g" };
  assert.ok(
    !("stop" in tryPlan([`${owner}/${"r".repeat(83)}`, "1"], env, anyOverride)),
  );
  assert.deepEqual(
    tryPlan([`${owner}/${"r".repeat(84)}`, "1"], env, anyOverride),
    {
      stop: `image tag ${owner}__${"r".repeat(84)}-dev is over Docker's 128-character limit`,
    },
  );
});

test("an Override Dockerfile is the Base Image, with the Factory Layer on top", () => {
  const p = plan(["acme/widget-api", "1"]);
  assert.equal(p.base.source, "using override Dockerfile");
  assert.equal(p.image.context, ".overrides/acme__widget-api");
  assert.equal(
    p.image.dockerfile.match(/^FROM .*/m)?.[0],
    "FROM debian:trixie-slim",
  );
  assert.match(p.image.dockerfile, /useradd .*agent/);
  assert.match(p.image.dockerfile, /claude\.ai\/install\.sh/);
  assert.match(p.image.dockerfile, /mattpocock-skills/);
  assert.match(p.image.dockerfile, /^ENTRYPOINT \["sleep", "infinity"\]/m);
});

test("with no Override, stops and prints the Override path to create", () => {
  assert.deepEqual(tryPlan(["acme/widget-api", "1"], env, nothing), {
    stop: "no Base Image for acme/widget-api: write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile",
  });
});

const withPackages = (packages: string | undefined): Fixture => ({
  factory: (path) =>
    path === ".overrides/acme__widget-api/packages"
      ? packages
      : overrideFile(path),
});

test("a Package List becomes one apt install layer on top of the Base Image", () => {
  const { dockerfile } = plan(
    ["acme/widget-api", "1"],
    env,
    withPackages("# PHP extras\nphp-gd\n\n  php-intl  \n"),
  ).image;
  assert.match(
    dockerfile,
    /^RUN apt-get update && apt-get install -y php-gd php-intl && rm -rf \/var\/lib\/apt\/lists\/\*$/m,
  );
  assert.ok(
    dockerfile.indexOf("php-gd") >
      dockerfile.indexOf("FROM debian:trixie-slim"),
  );
});

test("no package layer when the Package List is missing, empty or only comments", () => {
  for (const packages of [undefined, "", "\n  \n# nothing yet\n"]) {
    assert.equal(
      plan(["acme/widget-api", "1"], env, withPackages(packages)).image
        .dockerfile,
      plan(["acme/widget-api", "1"]).image.dockerfile,
      JSON.stringify(packages),
    );
    assert.doesNotMatch(
      plan(["acme/widget-api", "1"], env, withPackages(packages)).image
        .dockerfile,
      /php-gd/,
    );
  }
});

test("stops on a Package List line that isn't an apt package name", () => {
  for (const line of [
    "php-gd; rm -rf /",
    "$(id)",
    "a b",
    "-o",
    "Php",
    "php-gd-",
  ]) {
    assert.deepEqual(
      tryPlan(["acme/widget-api", "1"], env, withPackages(`git\n${line}\n`)),
      {
        stop: `.overrides/acme__widget-api/packages: not an apt package name: ${line}`,
      },
      line,
    );
  }
});

function gate(issueJson: object): string {
  return execFileSync(
    "jq",
    ["-r", plan(["acme/widget-api", "7"]).run.claimGate],
    { input: JSON.stringify(issueJson), stdio: "pipe" },
  )
    .toString()
    .trim();
}

test("claim gate passes a ready-for-agent issue nobody is assigned to", () => {
  assert.equal(
    gate({
      labels: [{ name: "bug" }, { name: "ready-for-agent" }],
      assignees: [],
    }),
    "claiming #7",
  );
});

test("claim gate fails an issue without ready-for-agent", () => {
  assert.throws(
    () => gate({ labels: [{ name: "bug" }], assignees: [] }),
    /#7 is not labeled ready-for-agent/,
  );
});

test("claim gate fails an issue labeled ready-for-human, even with ready-for-agent", () => {
  assert.throws(
    () =>
      gate({
        labels: [{ name: "ready-for-agent" }, { name: "ready-for-human" }],
        assignees: [],
      }),
    /is labeled ready-for-human/,
  );
});

test("claim gate fails an issue that is already assigned", () => {
  assert.throws(
    () =>
      gate({
        labels: [{ name: "ready-for-agent" }],
        assignees: [{ login: "someone" }],
      }),
    /already assigned/,
  );
});

test("Package List merge appends new names after the dev's lines, comments and order", () => {
  assert.deepEqual(
    mergePackageList(
      "# PHP extras\nphp-intl\n\nphp-gd",
      "libpng-dev\nzlib1g-dev\n",
    ),
    {
      append: "\nlibpng-dev\nzlib1g-dev\n",
      added: ["libpng-dev", "zlib1g-dev"],
      rejected: [],
    },
  );
  assert.equal(mergePackageList("", "libxml2-dev\n").append, "libxml2-dev\n");
  assert.equal(mergePackageList("git\n", "curl\n").append, "curl\n");
});

test("Package List merge skips existing names and duplicates", () => {
  const merged = mergePackageList(
    "php-gd\n# libpng-dev is commented out\n",
    "php-gd\nlibpng-dev\n  libpng-dev  \nphp-gd\n",
  );
  assert.equal(merged.append, "libpng-dev\n");
  assert.deepEqual(merged.added, ["libpng-dev"]);
});

test("Package List merge rejects anything that isn't an apt package name", () => {
  const bad = [
    "php-gd; rm -rf /",
    "$(id)",
    "`id`",
    "a b",
    "-o",
    "Php",
    "../etc/passwd",
    "/usr/bin/x",
    "x",
    "# comment",
    "git-",
  ];
  const merged = mergePackageList("git\n", ["", ...bad, "", "   "].join("\n"));
  assert.deepEqual(merged, { append: "", added: [], rejected: bad });
});

test("a trailing - (which tells apt to remove) is rejected, a trailing + is not", () => {
  assert.deepEqual(mergePackageList("", "g++\nlibstdc++-dev\nfoo-\n"), {
    append: "g++\nlibstdc++-dev\n",
    added: ["g++", "libstdc++-dev"],
    rejected: ["foo-"],
  });
});

test("Package List merge with an empty record appends nothing", () => {
  assert.deepEqual(mergePackageList("git", ""), {
    append: "",
    added: [],
    rejected: [],
  });
});

test("two merges from the same Package List, both appended, keep both runs' names", () => {
  const list = "git";
  const first = mergePackageList(list, "libpng-dev\n");
  const second = mergePackageList(list, "zlib1g-dev\nlibpng-dev\n");
  assert.deepEqual(
    parsePackageList(list + first.append + second.append, "packages"),
    ["git", "libpng-dev", "zlib1g-dev", "libpng-dev"],
  );
});

test("--fresh is accepted and marks the Run Plan fresh", () => {
  assert.equal(plan(["acme/widget-api", "1"]).target.fresh, false);
  assert.equal(plan(["acme/widget-api", "1", "--fresh"]).target.fresh, true);
  assert.deepEqual(
    tryPlan(["acme/widget-api", "1", "--stale"], env, anyOverride),
    { stop: usage },
  );
});

test("without --signature, the Run Plan carries the Sandcastle Foreman signature", () => {
  assert.equal(
    plan(["acme/widget-api", "1"]).target.signature,
    "> [!NOTE]\n> 🏖️ **[Sandcastle Foreman](https://github.com/tr3mulant/sandcastle-factory) on shift**",
  );
});

test("--signature sets the signature verbatim, multi-line included, beside --fresh in any order", () => {
  const md = "> [!NOTE]\n> 🤖 **Someone else** on duty";
  assert.equal(
    plan(["acme/widget-api", "1", "--signature", md]).target.signature,
    md,
  );
  const p = plan(["acme/widget-api", "1", "--signature", md, "--fresh"]);
  assert.deepEqual([p.target.signature, p.target.fresh], [md, true]);
  assert.equal(
    plan(["acme/widget-api", "1", "--fresh", "--signature", md]).target
      .signature,
    md,
  );
});

test("--signature with no value, an empty or a whitespace-only value is a usage error", () => {
  for (const rest of [
    ["--signature"],
    ["--signature", ""],
    ["--signature", " \n\t"],
    ["--signature", "a", "--signature", "b"],
    ["--fresh", "--fresh"],
    ["--signature", "--fresh"],
    ["--signature="],
  ]) {
    assert.deepEqual(
      tryPlan(["acme/widget-api", "1", ...rest], env, anyOverride),
      { stop: usage },
      JSON.stringify(rest),
    );
  }
});

test("the Run Plan carries the filled-in --fresh command to print on failure", () => {
  assert.equal(
    plan(["acme/widget-api", "42"]).target.freshCommand,
    "npm run work -- acme/widget-api 42 --fresh",
  );
});

test("CACHE_DATE sits below the toolchain and above the Claude Code install", () => {
  const lines = plan(["acme/widget-api", "1"]).image.dockerfile.split("\n");
  const toolchain = lines.indexOf(
    "RUN apt-get update && apt-get install -y php-cli",
  );
  const cacheDate = lines.indexOf("ARG CACHE_DATE");
  const claude = lines.findIndex((l) => /claude\.ai\/install\.sh/.test(l));
  assert.ok(
    toolchain >= 0 && toolchain < cacheDate && cacheDate < claude,
    JSON.stringify({ toolchain, cacheDate, claude }),
  );
});

// A fixture Target Repo, as a map of repo-relative paths.
const repoFiles = (map: Record<string, string>): Fixture => ({
  repo: (path) => map[path],
});
const jsonc = `{
  // a comment with "quotes" and a , comma
  "name": "widget // not a comment",
  "build": { "dockerfile": "Dockerfile", }, /* block */
}`;

test("a non-compose devcontainer is the Base Image, built as sandcastle-base:<owner>__<repo>", () => {
  for (const config of [
    ".devcontainer/devcontainer.json",
    ".devcontainer.json",
  ]) {
    const p = plan(
      ["acme/widget-api", "1"],
      env,
      repoFiles({ [config]: jsonc }),
    );
    assert.deepEqual(p.base.devcontainer, {
      config,
      image: "sandcastle-base:acme__widget-api-dev",
    });
    assert.equal(p.base.source, `using devcontainer ${config}`);
    assert.equal(
      p.image.dockerfile.match(/^FROM .*/m)?.[0],
      "FROM sandcastle-base:acme__widget-api-dev",
    );
    assert.match(p.image.dockerfile, /useradd .*agent/);
  }
});

test("every Base Image without apt-get fails the build clearly", () => {
  assert.match(
    plan(["acme/widget-api", "1"]).image.dockerfile,
    /command -v apt-get .*only Debian\/Ubuntu/,
  );
});

test("an Override wins over a devcontainer", () => {
  const p = plan(["acme/widget-api", "1"], env, {
    ...withOverride,
    ...repoFiles({ ".devcontainer.json": "{}" }),
  });
  assert.equal(p.base.devcontainer, undefined);
  assert.equal(p.base.source, "using override Dockerfile");
});

const phpManifest = {
  "composer.json": JSON.stringify({ require: { php: "^8.4" } }),
};

test("a compose devcontainer is ignored, falling through to Detection", () => {
  const compose = `{ "dockerComposeFile": ["docker-compose.yml"], // compose\n "service": "app", }`;
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    repoFiles({ ".devcontainer/devcontainer.json": compose, ...phpManifest }),
  );
  assert.equal(p.base.devcontainer, undefined);
  assert.equal(p.base.source, "detected: php 8.4, composer");
});

test("skip-devcontainer skips the devcontainer, falling through to Detection", () => {
  const skip: Reader = (path) =>
    path === ".overrides/acme__widget-api/skip-devcontainer" ? "" : undefined;
  const p = plan(["acme/widget-api", "1"], env, {
    factory: skip,
    ...repoFiles({ ".devcontainer.json": "{}", ...phpManifest }),
  });
  assert.equal(p.base.devcontainer, undefined);
  assert.equal(p.base.source, "detected: php 8.4, composer");
});

test("stops on a devcontainer.json that isn't JSON", () => {
  assert.deepEqual(
    tryPlan(
      ["acme/widget-api", "1"],
      env,
      repoFiles({ ".devcontainer.json": "{ nope" }),
    ),
    {
      stop: ".devcontainer.json in acme/widget-api isn't valid JSON(C)",
    },
  );
});

const composer = (json: object) => JSON.stringify(json);

test("detects a PHP repo with no ext-* from composer.json's require.php", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    repoFiles({ "composer.json": composer({ require: { php: "^8.4" } }) }),
  );
  assert.equal(p.base.source, "detected: php 8.4, composer");
  assert.equal(
    p.image.dockerfile.match(/^FROM .*/m)?.[0],
    "FROM php:8.4-cli-trixie",
  );
  assert.match(p.image.dockerfile, /^COPY --from=composer:2 /m);
  assert.doesNotMatch(p.image.dockerfile, /install-php-extensions/);
  assert.match(p.image.dockerfile, /useradd .*agent/);
});

const phpRepo = (require: object, lock?: object) =>
  repoFiles({
    "composer.json": composer({ require }),
    ...(lock && { "composer.lock": composer(lock) }),
  });

test("maps require.php to the lowest supported PHP version it allows", () => {
  for (const [constraint, version] of [
    ["^8.4", "8.4"],
    ["~8.3.2", "8.3"],
    [">=8.1", "8.2"],
    ["^7.4 || ^8.3", "8.3"],
    ["^7.4|^8.0", "8.2"],
    [">=8.3 <8.5", "8.3"],
    [">8.4.1", "8.4"],
    ["8.5.*", "8.5"],
    ["8.3.1", "8.3"],
    [">=8.2,<8.4", "8.2"],
    ["^8.5@dev", "8.5"],
  ]) {
    const p = plan(["acme/widget-api", "1"], env, phpRepo({ php: constraint }));
    assert.equal(
      p.image.dockerfile.match(/^FROM .*/m)?.[0],
      `FROM php:${version}-cli-trixie`,
      constraint,
    );
  }
});

test("with no require.php, uses the newest supported PHP", () => {
  assert.match(
    plan(["acme/widget-api", "1"], env, phpRepo({})).image.dockerfile,
    /^FROM php:8\.5-cli-trixie$/m,
  );
});

test("stops on a PHP constraint no supported version satisfies, naming the Override path", () => {
  for (const constraint of ["^7.4", "<8.2", "^9.0", "not-a-version"]) {
    assert.deepEqual(
      tryPlan(["acme/widget-api", "1"], env, phpRepo({ php: constraint })),
      {
        stop: `no supported PHP (8.2, 8.3, 8.4, 8.5) matches require.php "${constraint}": write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
      },
      constraint,
    );
  }
});

test("installs exactly the ext-* extensions in composer.json and composer.lock", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    phpRepo(
      { php: "^8.3", "ext-intl": "*", "ext-json": "*" },
      {
        packages: [
          {
            name: "a/b",
            require: { php: ">=8.1", "ext-gd": "*", "ext-intl": "*" },
          },
        ],
        "packages-dev": [{ name: "c/d", require: { "ext-zip": "*" } }],
        platform: { php: "^8.3", "ext-intl": "*" },
      },
    ),
  );
  assert.equal(
    p.base.source,
    "detected: php 8.3, ext gd intl json zip, composer",
  );
  assert.match(
    p.image.dockerfile,
    /^RUN install-php-extensions gd intl json zip$/m,
  );
});

test("picks up ext-* declared only in composer.lock", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    phpRepo(
      { php: "^8.4" },
      { packages: [{ name: "a/b", require: { "ext-mbstring": "*" } }] },
    ),
  );
  assert.equal(p.base.source, "detected: php 8.4, ext mbstring, composer");
  assert.match(p.image.dockerfile, /^RUN install-php-extensions mbstring$/m);
});

test("a Detection image always installs the common system libraries", () => {
  const p = plan(["acme/widget-api", "1"], env, phpRepo({ php: "^8.4" }));
  assert.match(
    p.image.dockerfile,
    /^RUN apt-get update && apt-get install -y .*\blibzip-dev\b.*\blibicu-dev\b/m,
  );
});

test("an Override Dockerfile still wins over Detection", () => {
  const p = plan(["acme/widget-api", "1"], env, {
    ...withOverride,
    ...repoFiles({ "composer.json": composer({ require: { php: "^7.4" } }) }),
  });
  assert.equal(p.base.source, "using override Dockerfile");
  assert.equal(
    p.image.dockerfile.match(/^FROM .*/m)?.[0],
    "FROM debian:trixie-slim",
  );
});

test("a PHP repo installs its dependencies with Composer, under any Base Image", () => {
  assert.deepEqual(
    plan(["acme/widget-api", "1"], env, phpRepo({ php: "^8.4" })).run
      .installCommands,
    ["composer install --no-interaction"],
  );
  assert.deepEqual(
    plan(
      ["acme/widget-api", "1"],
      env,
      repoFiles({
        ".overrides/acme__widget-api/Dockerfile": overrideBase,
        "composer.json": composer({}),
      }),
    ).run.installCommands,
    ["composer install --no-interaction"],
  );
  assert.deepEqual(plan(["acme/widget-api", "1"]).run.installCommands, []);
});

test("stops on a composer.json that isn't JSON", () => {
  assert.deepEqual(
    tryPlan(["acme/widget-api", "1"], env, repoFiles({ "composer.json": "{" })),
    {
      stop: "can't parse composer.json or composer.lock: fix it, or write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile",
    },
  );
});

test("a Package List shows up in the Dockerfile for a Detection base", () => {
  const p = plan(["acme/widget-api", "1"], env, {
    ...repoFiles(phpManifest),
    factory: (path) =>
      path === ".overrides/acme__widget-api/packages" ? "ffmpeg\n" : undefined,
  });
  assert.equal(p.base.source, "detected: php 8.4, composer");
  assert.match(
    p.image.dockerfile,
    /^RUN apt-get update && apt-get install -y ffmpeg && rm -rf/m,
  );
});

const nodeRepo = (files: Record<string, string>, pkg: object = {}) =>
  repoFiles({ "package.json": JSON.stringify(pkg), ...files });
const from = (p: RunPlan) => p.image.dockerfile.match(/^FROM .*/m)?.[0];

test("detects a Node repo's version from .nvmrc", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo({ ".nvmrc": "v24.3.0\n" }),
  );
  assert.equal(from(p), "FROM node:24-trixie-slim");
  assert.equal(p.base.source, "detected: node 24, npm");
  assert.match(
    p.image.dockerfile,
    /^RUN apt-get update && apt-get install -y .*\blibzip-dev\b/m,
  );
});

test("takes the Node version from .nvmrc, then .node-version, then engines.node", () => {
  for (const [files, pkg, tag] of [
    [
      { ".nvmrc": "22", ".node-version": "24.1.0" },
      { engines: { node: ">=26" } },
      "22",
    ],
    [{ ".node-version": "24.1.0\n" }, { engines: { node: "^22" } }, "24"],
    [{}, { engines: { node: ">=20" } }, "22"],
    [{}, { engines: { node: "^20.19.0 || ^22.12.0 || >=24" } }, "22"],
    [{}, { engines: { node: ">=24.10 <26" } }, "24"],
    [{}, { engines: { node: "26.x" } }, "26"],
    [{ ".nvmrc": "lts/*" }, {}, "26"],
    [{}, {}, "26"],
  ] as const) {
    assert.equal(
      from(plan(["acme/widget-api", "1"], env, nodeRepo(files, pkg))),
      `FROM node:${tag}-trixie-slim`,
      JSON.stringify([files, pkg]),
    );
  }
});

test("stops on a Node version no supported image matches, naming the Override path", () => {
  for (const [files, pkg, source] of [
    [{ ".nvmrc": "18" }, {}, '.nvmrc "18"'],
    [{ ".nvmrc": "lts/iron" }, {}, '.nvmrc "lts/iron"'],
    [{}, { engines: { node: "<20" } }, 'engines.node "<20"'],
  ] as const) {
    assert.deepEqual(
      tryPlan(["acme/widget-api", "1"], env, nodeRepo(files, pkg)),
      {
        stop: `no supported Node (22, 24, 26) matches ${source}: write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
      },
    );
  }
});

test("a Node repo installs by its lockfile, and skips the install with no lockfile", () => {
  for (const [lockfile, install] of [
    ["bun.lock", "bun install --frozen-lockfile"],
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["yarn.lock", "yarn install --frozen-lockfile"],
    ["package-lock.json", "npm ci"],
  ]) {
    assert.deepEqual(
      plan(["acme/widget-api", "1"], env, nodeRepo({ [lockfile]: "" })).run
        .installCommands,
      [install],
      lockfile,
    );
  }
  assert.deepEqual(
    plan(["acme/widget-api", "1"], env, nodeRepo({})).run.installCommands,
    [],
  );
});

test("a bun.lock puts Bun in the image", () => {
  const p = plan(["acme/widget-api", "1"], env, nodeRepo({ "bun.lock": "" }));
  assert.equal(p.base.source, "detected: node 26, bun");
  assert.match(
    p.image.dockerfile,
    /^COPY --from=oven\/bun:1-slim \/usr\/local\/bin\/bun \/usr\/local\/bin\/bun$/m,
  );
  assert.doesNotMatch(
    plan(["acme/widget-api", "1"], env, nodeRepo({})).image.dockerfile,
    /oven\/bun|corepack/,
  );
});

test("packageManager pnpm/yarn is installed through corepack, version included", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo(
      { "pnpm-lock.yaml": "" },
      { packageManager: "pnpm@9.15.0+sha512.abc123" },
    ),
  );
  assert.equal(p.base.source, "detected: node 26, pnpm 9.15.0");
  assert.match(
    p.image.dockerfile,
    /^RUN .*npm install -g corepack && corepack enable && corepack install -g pnpm@9\.15\.0\+sha512\.abc123\b/m,
  );
  const yarn = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo({ "yarn.lock": "" }),
  );
  assert.equal(yarn.base.source, "detected: node 26, yarn");
  assert.match(yarn.image.dockerfile, /corepack enable/);
  assert.doesNotMatch(yarn.image.dockerfile, /corepack install/);
});

test("stops on a packageManager that isn't name@version", () => {
  assert.deepEqual(
    tryPlan(
      ["acme/widget-api", "1"],
      env,
      nodeRepo({}, { packageManager: "pnpm@9; rm -rf /" }),
    ),
    {
      stop: `package.json packageManager "pnpm@9; rm -rf /" isn't <npm|pnpm|yarn|bun>@<version>: fix it, or write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
    },
  );
});

test("a Laravel + Vite repo gets PHP's FROM, Node copied in, and both installs", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo({
      "composer.json": composer({ require: { php: "^8.4" } }),
      "package-lock.json": "{}",
      ".nvmrc": "24",
    }),
  );
  assert.equal(p.base.source, "detected: php 8.4, composer, node 24, npm");
  assert.equal(from(p), "FROM php:8.4-cli-trixie");
  assert.equal(p.image.dockerfile.match(/^FROM /gm)?.length, 1);
  assert.match(
    p.image.dockerfile,
    /^COPY --from=node:24-trixie-slim \/usr\/local\/bin\/node \/usr\/local\/bin\/node$/m,
  );
  assert.match(
    p.image.dockerfile,
    /^COPY --from=node:24-trixie-slim \/usr\/local\/lib\/node_modules \/usr\/local\/lib\/node_modules$/m,
  );
  assert.match(
    p.image.dockerfile,
    /^RUN ln -s \.\.\/lib\/node_modules\/npm\/bin\/npm-cli\.js \/usr\/local\/bin\/npm /m,
  );
  assert.deepEqual(p.run.installCommands, [
    "composer install --no-interaction",
    "npm ci",
  ]);
});

test("a Node-only repo doesn't copy Node in on top of its own FROM", () => {
  assert.doesNotMatch(
    plan(["acme/widget-api", "1"], env, nodeRepo({})).image.dockerfile,
    /COPY --from=node/,
  );
});

const targetRepo = repoFiles;
const pyproject = (requires?: string) =>
  `[project]\nname = "app"\n${requires ? `requires-python = "${requires}"\n` : ""}`;

test("a uv repo gets python:<v>-slim-trixie with uv, from .python-version, and installs with uv sync", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    targetRepo({
      "pyproject.toml": pyproject(">=3.11"),
      "uv.lock": "",
      ".python-version": "3.13\n",
    }),
  );
  assert.equal(from(p), "FROM python:3.13-slim-trixie");
  assert.equal(p.base.source, "detected: python 3.13, uv");
  assert.match(
    p.image.dockerfile,
    /^COPY --from=ghcr\.io\/astral-sh\/uv:0\.13 \/uv \/uvx \/usr\/local\/bin\/$/m,
  );
  assert.deepEqual(p.run.installCommands, ["uv sync --frozen"]);
});

test("a Poetry repo gets Poetry in the image and installs with poetry install", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    targetRepo({ "pyproject.toml": pyproject(), "poetry.lock": "" }),
  );
  assert.equal(p.base.source, "detected: python 3.15, poetry");
  assert.match(p.image.dockerfile, /^RUN pip install --no-cache-dir poetry$/m);
  assert.doesNotMatch(p.image.dockerfile, /astral-sh\/uv/);
  assert.deepEqual(p.run.installCommands, ["poetry install"]);
});

test("a requirements.txt repo installs with pip, and a bare pyproject.toml installs nothing", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    targetRepo({ "requirements.txt": "django\n" }),
  );
  assert.equal(p.base.source, "detected: python 3.15, pip");
  assert.doesNotMatch(p.image.dockerfile, /astral-sh\/uv|poetry/);
  assert.deepEqual(p.run.installCommands, ["pip install -r requirements.txt"]);
  assert.deepEqual(
    plan(
      ["acme/widget-api", "1"],
      env,
      targetRepo({ "pyproject.toml": pyproject() }),
    ).run.installCommands,
    [],
  );
});

test("maps requires-python to the lowest supported Python it allows", () => {
  for (const [requires, version] of [
    [">=3.9", "3.11"],
    [">= 3.12, <4", "3.12"],
    ["~=3.13", "3.13"],
    ["==3.14.*", "3.14"],
    [">=3.11,!=3.11.*", "3.12"],
  ]) {
    assert.equal(
      from(
        plan(
          ["acme/widget-api", "1"],
          env,
          targetRepo({ "pyproject.toml": pyproject(requires) }),
        ),
      ),
      `FROM python:${version}-slim-trixie`,
      requires,
    );
  }
});

test("stops on a Python version no supported image matches, naming the Override path", () => {
  for (const [files, source] of [
    [
      { "pyproject.toml": pyproject(">=3.11"), ".python-version": "3.9" },
      '.python-version "3.9"',
    ],
    [{ "pyproject.toml": pyproject("<3.10") }, 'requires-python "<3.10"'],
  ] as const) {
    assert.deepEqual(
      tryPlan(["acme/widget-api", "1"], env, targetRepo(files)),
      {
        stop: `no supported Python (3.11, 3.12, 3.13, 3.14, 3.15) matches ${source}: write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
      },
    );
  }
});

const goMod = (directives: string) =>
  `module example.com/app\n\n${directives}\n\nrequire golang.org/x/text v0.20.0\n`;

test("a Go repo gets golang:<v>-trixie from go.mod and installs with go mod download", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    targetRepo({ "go.mod": goMod("go 1.27.1") }),
  );
  assert.equal(from(p), "FROM golang:1.27-trixie");
  assert.equal(p.base.source, "detected: go 1.27");
  assert.deepEqual(p.run.installCommands, ["go mod download"]);
});

test("takes the Go version from go.mod's toolchain, then go, as the lowest supported release at or above it", () => {
  for (const [directives, tag] of [
    ["go 1.22", "1.26"],
    ["go 1.26.0\ntoolchain go1.27.2", "1.27"],
    ["go 1.26", "1.26"],
  ]) {
    assert.equal(
      from(
        plan(
          ["acme/widget-api", "1"],
          env,
          targetRepo({ "go.mod": goMod(directives) }),
        ),
      ),
      `FROM golang:${tag}-trixie`,
      directives,
    );
  }
});

test("stops on a Go version newer than any supported image, naming the Override path", () => {
  assert.deepEqual(
    tryPlan(
      ["acme/widget-api", "1"],
      env,
      targetRepo({ "go.mod": goMod("go 1.28") }),
    ),
    {
      stop: `no supported Go (1.26, 1.27) matches go.mod "1.28": write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
    },
  );
});

test("a Django + JS repo gets Python's FROM, Node copied in, and both installs", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo({
      "pyproject.toml": pyproject(">=3.12"),
      "uv.lock": "",
      "package-lock.json": "{}",
      ".nvmrc": "24",
    }),
  );
  assert.equal(p.base.source, "detected: python 3.12, uv, node 24, npm");
  assert.equal(from(p), "FROM python:3.12-slim-trixie");
  assert.equal(p.image.dockerfile.match(/^FROM /gm)?.length, 1);
  assert.doesNotMatch(p.image.dockerfile, /COPY --from=python/);
  assert.match(
    p.image.dockerfile,
    /^COPY --from=node:24-trixie-slim \/usr\/local\/bin\/node \/usr\/local\/bin\/node$/m,
  );
  assert.deepEqual(p.run.installCommands, ["uv sync --frozen", "npm ci"]);
});

test("multi-stack priority is PHP > Python > Go > Node, each later Stack copied in", () => {
  const p = plan(
    ["acme/widget-api", "1"],
    env,
    nodeRepo({
      "composer.json": composer({ require: { php: "^8.4" } }),
      "requirements.txt": "",
      ".python-version": "3.14",
      "go.mod": goMod("go 1.27"),
      "package-lock.json": "{}",
    }),
  );
  assert.equal(
    p.base.source,
    "detected: php 8.4, composer, python 3.14, pip, go 1.27, node 26, npm",
  );
  assert.equal(from(p), "FROM php:8.4-cli-trixie");
  const copies = p.image.dockerfile.match(
    /^COPY --from=(python|golang|node):\S+ \/usr\/local\S*/gm,
  );
  assert.deepEqual(copies, [
    "COPY --from=python:3.14-slim-trixie /usr/local",
    "COPY --from=golang:1.27-trixie /usr/local/go",
    "COPY --from=node:26-trixie-slim /usr/local/bin/node",
    "COPY --from=node:26-trixie-slim /usr/local/lib/node_modules",
  ]);
  assert.match(
    p.image.dockerfile,
    /^ENV PATH="\/usr\/local\/go\/bin:\$PATH"$/m,
  );
  assert.deepEqual(p.run.installCommands, [
    "composer install --no-interaction",
    "pip install -r requirements.txt",
    "go mod download",
    "npm ci",
  ]);
});

test("the install script runs every install, leaves each failure's output for the prompt, and exits non-zero only then", () => {
  const INSTALL_FAILED = plan(["acme/widget-api", "1"]).run.installFailed;
  const dir = mkdtempSync(join(tmpdir(), "install-script-"));
  assert.equal(
    spawnSync("sh", ["-c", installScript(["echo 'fine'", "true"], dir)]).status,
    0,
  );
  assert.deepEqual(readdirSync(dir), []);
  const failing = "echo 'resolving deps'; echo no such package >&2; exit 3";
  assert.notEqual(
    spawnSync(
      "sh",
      [
        "-c",
        installScript(
          ["echo fine", failing, "touch ran-anyway", "exit 4"],
          dir,
        ),
      ],
      { cwd: dir },
    ).status,
    0,
  );
  assert.equal(
    readFileSync(join(dir, INSTALL_FAILED), "utf8"),
    `resolving deps\nno such package\n${failing} exited with status 3\nexit 4 exited with status 4\n`,
  );
  assert.deepEqual(readdirSync(dir).sort(), [INSTALL_FAILED, "ran-anyway"]);
});

const { run } = plan(["acme/widget-api", "1"]);
const RUN_RECORD = run.record;

test("the generated Dockerfile is byte-for-byte what it was before the Factory Layer moved to its own file", () => {
  const fixture: Fixture = {
    factory: (path) =>
      ({
        ".overrides/acme__widget-api/Dockerfile": "FROM debian:trixie-slim\n",
        ".overrides/acme__widget-api/packages": "ffmpeg\n",
      })[path],
  };
  assert.equal(
    plan(["acme/widget-api", "1"], env, fixture).image.dockerfile,
    String.raw`FROM debian:trixie-slim


USER root
RUN command -v apt-get >/dev/null || { echo "the Base Image has no apt-get: only Debian/Ubuntu bases are supported" >&2; exit 1; }
RUN apt-get update && apt-get install -y ca-certificates git curl jq unzip sudo \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# Sandcastle requires a non-root "agent" user whose UID/GID match the host user, so any user
# the base already has on that UID (node, ubuntu, ...) makes way.
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN u=$(getent passwd "$AGENT_UID" | cut -d: -f1); if [ -n "$u" ]; then userdel "$u"; fi \
  && groupadd -o -g "$AGENT_GID" agent \
  && useradd -u "$AGENT_UID" -g "$AGENT_GID" -m -d /home/agent -s /bin/bash agent

COPY --chmod=755 --from=factory add-package.sh /usr/local/bin/add-package
# Sudo allows exactly this path; any arguments go to add-package, which validates them.
RUN echo 'agent ALL=(root) NOPASSWD: /usr/local/bin/add-package' > /etc/sudoers.d/add-package \
  && chmod 440 /etc/sudoers.d/add-package && visudo -c
USER agent

# Set to today by the run, so Claude Code and the plugins rebuild once a day; layers above stay cached.
ARG CACHE_DATE
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/agent/.local/bin:$PATH"
RUN (claude plugin marketplace add anthropics/claude-plugins-official || true) \
  && claude plugin install mattpocock-skills@claude-plugins-official

# Sandcastle mounts the repo at /home/agent/workspace at start.
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]

# Package List
USER root
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*
USER agent
`,
  );
});

test("the Factory Layer installs add-package at the one path sudo allows", () => {
  const { dockerfile } = plan(["acme/widget-api", "1"]).image;
  assert.match(
    dockerfile,
    /^COPY --chmod=755 --from=factory add-package\.sh \/usr\/local\/bin\/add-package$/m,
  );
  assert.deepEqual(dockerfile.match(/NOPASSWD: .*/g), [
    "NOPASSWD: /usr/local/bin/add-package' > /etc/sudoers.d/add-package \\",
  ]);
});

// add-package.sh, with its record moved into dir so it runs on the host.
function addPackage(
  dir: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const script = readFileSync(
    new URL("../src/add-package.sh", import.meta.url),
    "utf8",
  );
  writeFileSync(join(dir, "add-package"), script.replaceAll(run.mount, dir));
  try {
    execFileSync("sh", [join(dir, "add-package"), ...args], {
      env,
      stdio: "pipe",
    });
    return { status: 0, stderr: "" };
  } catch (e) {
    const { status, stderr } = e as { status: number; stderr: Buffer };
    return { status, stderr: stderr.toString() };
  }
}

test("add-package rejects a trailing - (apt would remove the package)", () => {
  const dir = mkdtempSync(join(tmpdir(), "add-package-"));
  assert.deepEqual(addPackage(dir, ["curl-"]), {
    status: 2,
    stderr: "add-package: not an apt package name: curl-\n",
  });
});

test("add-package never runs apt from the caller's PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "add-package-"));
  mkdirSync(join(dir, "bin"));
  for (const tool of ["apt-get", "dpkg-query", "runuser"]) {
    writeFileSync(
      join(dir, "bin", tool),
      `#!/bin/sh\ntouch ${dir}/hijacked\n`,
      { mode: 0o755 },
    );
  }
  addPackage(dir, ["curl"], { PATH: `${dir}/bin:${process.env.PATH}` });
  assert.ok(!readdirSync(dir).includes("hijacked"));
});

test("add-package refuses a record that is a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "add-package-"));
  writeFileSync(join(dir, "target"), "");
  symlinkSync(join(dir, "target"), join(dir, RUN_RECORD));
  const result = addPackage(dir, ["curl"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /isn't a regular file/);
});

test("the Run Plan's installs come from the detected Stacks, in priority order", () => {
  assert.deepEqual(
    plan(
      ["acme/widget-api", "1"],
      env,
      nodeRepo({ "go.mod": goMod("go 1.27"), "package-lock.json": "{}" }),
    ).run.installCommands,
    ["go mod download", "npm ci"],
  );
});

test("Yarn classic installs with --frozen-lockfile, Yarn 2+ with --immutable", () => {
  const berry = "__metadata:\n  version: 8\n";
  const classic = "# yarn lockfile v1\n";
  for (const [lock, pkg, install] of [
    [classic, {}, "yarn install --frozen-lockfile"],
    [berry, {}, "yarn install --immutable"],
    [
      berry,
      { packageManager: "yarn@1.22.22" },
      "yarn install --frozen-lockfile",
    ],
    [classic, { packageManager: "yarn@4.5.0" }, "yarn install --immutable"],
    [
      classic,
      { packageManager: "pnpm@9.0.0" },
      "yarn install --frozen-lockfile",
    ],
  ] as const) {
    assert.deepEqual(
      plan(["acme/widget-api", "1"], env, nodeRepo({ "yarn.lock": lock }, pkg))
        .run.installCommands,
      [install],
      JSON.stringify([lock, pkg]),
    );
  }
});

test("S2: stops on an ext-* name that isn't [a-z0-9_-], naming it and its file", () => {
  assert.deepEqual(
    tryPlan(
      ["acme/widget-api", "1"],
      env,
      phpRepo({ php: "^8.4", "ext-foo;id": "*" }),
    ),
    {
      stop: `composer.json declares "ext-foo;id", which isn't a PHP extension name: fix it, or write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
    },
  );
  const fromLock = tryPlan(
    ["acme/widget-api", "1"],
    env,
    phpRepo(
      { php: "^8.4" },
      { packages: [{ name: "a/b", require: { "ext-$(id)\nRUN x": "*" } }] },
    ),
  );
  assert.deepEqual(fromLock, {
    stop: `composer.lock declares "ext-$(id)\\nRUN x", which isn't a PHP extension name: fix it, or write a toolchain-only Dockerfile at .overrides/acme__widget-api/Dockerfile`,
  });
  assert.match(
    plan(
      ["acme/widget-api", "1"],
      env,
      phpRepo({ php: "^8.4", "ext-PDO_MySQL": "*" }),
    ).image.dockerfile,
    /^RUN install-php-extensions pdo_mysql$/m,
  );
});

const devcontainer = (json: object) =>
  repoFiles({ ".devcontainer/devcontainer.json": JSON.stringify(json) });

test("P3: --fresh pulls an image-only devcontainer's image, which no build would refresh", () => {
  const imageOnly = devcontainer({
    image: "mcr.microsoft.com/devcontainers/php:8.4",
  });
  assert.equal(
    plan(["acme/widget-api", "1", "--fresh"], env, imageOnly).base.devcontainer
      ?.pull,
    "mcr.microsoft.com/devcontainers/php:8.4",
  );
  assert.equal(
    plan(["acme/widget-api", "1"], env, imageOnly).base.devcontainer?.pull,
    undefined,
  );
  const withFeatures = devcontainer({
    image: "debian:trixie",
    features: { "ghcr.io/devcontainers/features/node:1": {} },
  });
  assert.equal(
    plan(["acme/widget-api", "1", "--fresh"], env, withFeatures).base
      .devcontainer?.pull,
    undefined,
  );
  const built = devcontainer({ build: { dockerfile: "Dockerfile" } });
  assert.equal(
    plan(["acme/widget-api", "1", "--fresh"], env, built).base.devcontainer
      ?.pull,
    undefined,
  );
});

test("P3: stops on a devcontainer image that isn't an image reference", () => {
  assert.deepEqual(
    tryPlan(
      ["acme/widget-api", "1", "--fresh"],
      env,
      devcontainer({ image: "--help" }),
    ),
    {
      stop: `.devcontainer/devcontainer.json in acme/widget-api has image "--help", which isn't an image reference`,
    },
  );
});

test("each Factory Version builds its own image names for one Target Repo; the shared state keeps one name", () => {
  const devcontainer = repoFiles({ ".devcontainer.json": jsonc });
  const [a, b] = ["0123456789ab", "ba9876543210"].map((v) =>
    plan(
      ["acme/widget-api", "1"],
      { ...env, FACTORY_VERSION: v },
      devcontainer,
    ),
  );
  assert.equal(a.image.name, "sandcastle:acme__widget-api-0123456789ab");
  assert.equal(b.image.name, "sandcastle:acme__widget-api-ba9876543210");
  assert.equal(
    a.base.devcontainer?.image,
    "sandcastle-base:acme__widget-api-0123456789ab",
  );
  assert.equal(
    b.base.devcontainer?.image,
    "sandcastle-base:acme__widget-api-ba9876543210",
  );
  assert.equal(a.run.dirs, b.run.dirs);
  assert.equal(a.image.packageList, b.image.packageList);
});

test("a run started without the Launcher builds the -dev image; an unsafe FACTORY_VERSION stops", () => {
  for (const e of [env, { ...env, FACTORY_VERSION: "" }]) {
    assert.equal(
      plan(["acme/widget-api", "1"], e).image.name,
      "sandcastle:acme__widget-api-dev",
    );
  }
  for (const v of ["a b", "x;rm", "../x", "v/1", "a:b"]) {
    assert.deepEqual(
      tryPlan(
        ["acme/widget-api", "1"],
        { ...env, FACTORY_VERSION: v },
        anyOverride,
      ),
      {
        stop: `FACTORY_VERSION must be letters, digits, ".", "_" or "-", got ${JSON.stringify(v)}`,
      },
      v,
    );
  }
});
