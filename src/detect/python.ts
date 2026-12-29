import { allows } from "../versions.ts";
import { type Detected, type Files, toolchainOnly } from "./stack.ts";

/** Official python images (versions still maintained), oldest first. */
const PYTHON_VERSIONS = ["3.11", "3.12", "3.13", "3.14", "3.15"];

/** First match wins. A pyproject.toml alone installs nothing. */
const PYTHON_LOCKFILES = [
  { file: "uv.lock", pm: "uv", install: "uv sync --frozen" },
  { file: "poetry.lock", pm: "poetry", install: "poetry install" },
  {
    file: "requirements.txt",
    pm: "pip",
    install: "pip install -r requirements.txt",
  },
];

export function detectPython(
  { read, exists }: Files,
  overridePath: string,
): Detected | undefined {
  const pyproject = read("pyproject.toml");
  if (pyproject === undefined && !exists("requirements.txt")) return;
  const lockfile = PYTHON_LOCKFILES.find((l) => exists(l.file));
  const install = lockfile?.install;
  // .python-version names one version; requires-python is a PEP 440 range. ponytail: a regex, not
  // a TOML parser; parse pyproject.toml properly if requires-python ever spans lines.
  const file = read(".python-version")?.trim();
  const declared =
    file ?? pyproject?.match(/^requires-python\s*=\s*["']([^"']*)["']/m)?.[1];
  let python: string | undefined;
  if (declared === undefined) python = PYTHON_VERSIONS.at(-1);
  else if (file !== undefined)
    python = PYTHON_VERSIONS.find((v) => file.match(/^\d+\.\d+/)?.[0] === v);
  else python = PYTHON_VERSIONS.find((v) => allows(declared, v));
  if (!python) {
    return {
      stop: `no supported Python (${PYTHON_VERSIONS.join(", ")}) matches ${file === undefined ? "requires-python" : ".python-version"} "${declared}": ${toolchainOnly(overridePath)}`,
      install,
    };
  }
  const pm = lockfile?.pm ?? "pip";
  const lines = [];
  if (pm === "uv")
    lines.push(
      "COPY --from=ghcr.io/astral-sh/uv:0.13 /uv /uvx /usr/local/bin/",
    );
  if (pm === "poetry") lines.push("RUN pip install --no-cache-dir poetry");
  const image = `python:${python}-slim-trixie`;
  return {
    summary: `python ${python}, ${pm}`,
    from: image,
    // The official image keeps CPython, pip and their libraries under /usr/local, next to nothing else.
    copy: [`COPY --from=${image} /usr/local /usr/local`, "RUN ldconfig"],
    lines,
    install,
  };
}
