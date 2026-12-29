# Coding standards

## Comments

A comment on an exported declaration or a type member is `/** */` (TSDoc), not `//`. Use `//` only inside function bodies.

A comment that describes a function goes on that function, not at the top of the file above the imports.

Leave a blank line before each documented type member, so the type stays readable:

```ts
export type Target = {
  repo: string;

  /** Lowercase <owner>__<repo>: the image tag and the Overrides folder name. */
  tag: string;
};
```

## Shell scripts and Dockerfiles

Shell scripts and Dockerfiles live in their own files (`src/add-package.sh`, `src/factory-layer.Dockerfile`). They are inline strings only when built from runtime inputs, as `installScript` and the Claim Gate jq are.

## Types

A type lives in the module that owns its concept (`RunPlan` in `run-plan.ts`, `Stop` in `stop.ts`). Don't add a shared `types.ts`.

## Formatting and linting

Prettier, with its defaults, owns formatting. Run `npm run format` before you commit. Don't restate a formatting rule in this file.

oxlint owns the lint rules, configured in `.oxlintrc.json`. Fix a finding in the code. A new disable comment or rule change needs a reason in the PR.

ShellCheck covers every `.sh` file. CI decides what passes: it runs the version its pinned runner image ships (0.11.0 on `ubuntu-26.04`, set in `.github/workflows/ci.yml`). Install that version to run `npm run lint:sh` locally.

No tool enforces the other rules in this file, such as TSDoc on exported declarations and where a type lives. Review does.
