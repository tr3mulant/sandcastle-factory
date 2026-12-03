import { allows } from "../versions.ts";
import { type Detected, type Files, toolchainOnly } from "./stack.ts";

// Official php images, oldest first. Detection picks the lowest one require.php allows.
const PHP_VERSIONS = ["8.2", "8.3", "8.4", "8.5"];

type Requires = { require?: Record<string, string>; "require-dev"?: Record<string, string> };

export function detectPhp({ read }: Files, overridePath: string): Detected | undefined {
  const composerJson = read("composer.json");
  if (composerJson === undefined) return;
  const install = "composer install --no-interaction";
  const composerLock = read("composer.lock");
  let json: Requires, lock: { packages?: Requires[]; "packages-dev"?: Requires[]; platform?: object; "platform-dev"?: object };
  try {
    json = JSON.parse(composerJson);
    lock = composerLock === undefined ? {} : JSON.parse(composerLock);
  } catch {
    return { stop: `can't parse composer.json or composer.lock: fix it, or ${toolchainOnly(overridePath)}`, install };
  }
  const declared = [json.require, json["require-dev"], lock.platform, lock["platform-dev"],
    ...[...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])].map((p) => p.require)];
  const exts = [...new Set(declared.flatMap((r) => Object.keys(r ?? {})).filter((k) => k.startsWith("ext-")).map((k) => k.slice(4).toLowerCase()))].sort();
  const constraint = json.require?.php;
  const php = constraint === undefined ? PHP_VERSIONS.at(-1) : PHP_VERSIONS.find((v) => allows(constraint, v));
  if (!php) {
    return { stop: `no supported PHP (${PHP_VERSIONS.join(", ")}) matches require.php "${constraint}": ${toolchainOnly(overridePath)}`, install };
  }
  const lines = ["COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer"];
  if (exts.length) {
    lines.push(
      "COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/",
      `RUN install-php-extensions ${exts.join(" ")}`,
    );
  }
  return { summary: `php ${php}, ${exts.length ? `ext ${exts.join(" ")}, ` : ""}composer`, from: `php:${php}-cli-trixie`, lines, install };
}
