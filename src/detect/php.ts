import { allows } from "../versions.ts";
import { type Detected, type Files, toolchainOnly } from "./stack.ts";

/** Official php images, oldest first. Detection picks the lowest one require.php allows. */
const PHP_VERSIONS = ["8.2", "8.3", "8.4", "8.5"];

type Requires = {
  require?: Record<string, string>;
  "require-dev"?: Record<string, string>;
};

export function detectPhp(
  { read }: Files,
  overridePath: string,
): Detected | undefined {
  const composerJson = read("composer.json");
  if (composerJson === undefined) return;
  const install = "composer install --no-interaction";
  const composerLock = read("composer.lock");
  let json: Requires,
    lock: {
      packages?: Requires[];
      "packages-dev"?: Requires[];
      platform?: object;
      "platform-dev"?: object;
    };
  try {
    json = JSON.parse(composerJson);
    lock = composerLock === undefined ? {} : JSON.parse(composerLock);
  } catch {
    return {
      stop: `can't parse composer.json or composer.lock: fix it, or ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  const fromLock = [
    lock.platform,
    lock["platform-dev"],
    ...[...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])].map(
      (p) => p.require,
    ),
  ];
  const declared = [
    ...[json.require, json["require-dev"]].map((requires) => ({
      file: "composer.json",
      requires,
    })),
    ...fromLock.map((requires) => ({ file: "composer.lock", requires })),
  ];
  const exts = new Set<string>();
  for (const { file, requires } of declared) {
    for (const key of Object.keys(requires ?? {}).filter((k) =>
      k.startsWith("ext-"),
    )) {
      // Names end up in a RUN line, and both files come from the Target Repo.
      const ext = key.slice(4).toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(ext)) {
        return {
          stop: `${file} declares ${JSON.stringify(key)}, which isn't a PHP extension name: fix it, or ${toolchainOnly(overridePath)}`,
          install,
        };
      }
      exts.add(ext);
    }
  }
  const constraint = json.require?.php;
  const php =
    constraint === undefined
      ? PHP_VERSIONS.at(-1)
      : PHP_VERSIONS.find((v) => allows(constraint, v));
  if (!php) {
    return {
      stop: `no supported PHP (${PHP_VERSIONS.join(", ")}) matches require.php "${constraint}": ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  const lines = [
    "COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer",
  ];
  const sorted = [...exts].sort();
  if (sorted.length) {
    lines.push(
      "COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/",
      `RUN install-php-extensions ${sorted.join(" ")}`,
    );
  }
  return {
    summary: `php ${php}, ${sorted.length ? `ext ${sorted.join(" ")}, ` : ""}composer`,
    from: `php:${php}-cli-trixie`,
    lines,
    install,
  };
}
