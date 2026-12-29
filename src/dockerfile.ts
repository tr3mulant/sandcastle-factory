import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The build context named "factory": the folder holding add-package.sh. Passed to docker build
 * with --build-context, so the Overrides folder stays the main context.
 */
export const FACTORY_CONTEXT = dirname(fileURLToPath(import.meta.url));

/** The Factory Layer, in the factory checkout. Shared by every Base Image (Debian/Ubuntu only). */
export const FACTORY_LAYER = "src/factory-layer.Dockerfile";

/** The Factory Layer, plus one apt install layer from the Package List's names, on top of any Base Image. */
export function buildDockerfile(
  base: string,
  factoryLayerText: string,
  packages: string[],
): string {
  const layer = packages.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n\n${factoryLayerText}${layer}`;
}
