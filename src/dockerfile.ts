import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The build context named "factory": the folder holding add-package.sh. Passed to docker build
 * with --build-context, so the Overrides folder stays the main context.
 */
export const FACTORY_CONTEXT = dirname(fileURLToPath(import.meta.url));

/**
 * The Factory Layer, plus one apt install layer from the Package List's names, on top of any Base Image.
 * factoryLayer is the text of factory-layer.Dockerfile.
 */
export function buildDockerfile(base: string, factoryLayer: string, packages: string[]): string {
  const layer = packages.length
    ? `\n# Package List\nUSER root\nRUN apt-get update && apt-get install -y ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*\nUSER agent\n`
    : "";
  return `${base}\n\n${factoryLayer}${layer}`;
}
