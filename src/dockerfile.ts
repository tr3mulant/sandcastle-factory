import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The build context named "factory": the folder holding add-package.sh. Passed to docker build
 * with --build-context, so the Overrides folder stays the main context.
 */
export const FACTORY_CONTEXT = dirname(fileURLToPath(import.meta.url));

/** The devcontainer CLI, installed by `npm ci` beside this code. */
export const DEVCONTAINER_CLI = join(
  FACTORY_CONTEXT,
  "../node_modules/.bin/devcontainer",
);

/** The Factory Layer, beside this code. Shared by every Base Image (Debian/Ubuntu only). */
const FACTORY_LAYER = readFileSync(
  join(FACTORY_CONTEXT, "factory-layer.Dockerfile"),
  "utf8",
);

/** The Factory Layer, plus one apt install layer from the Package List's names, on top of any Base Image. */
export function buildDockerfile(base: string, packages: string[]): string {
  const layer = packages.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n\n${FACTORY_LAYER}${layer}`;
}
