# Frontend Protocol: the factory declares its version, and only the latest is supported

Frontends drive the factory through `--events` and its JSON-line stream. To stop being tied to tidepool, the stream is a versioned Frontend Protocol. We follow Terraform's machine-readable UI: `--events` stays an on/off switch, the first line is always `{"type":"version","protocol":<major>}`, and a Frontend rejects a major it doesn't speak. The factory serves only the current major. The only Frontend there is (tidepool) moves in lockstep with the factory and neither has shipped, so serving older majors would mean code nobody calls.

## Considered Options

- **A version flag from the Frontend** (`--protocol <n>`, or cargo's `--format-version`): the factory would pick a version from it. With only one version served, the flag selects nothing. Tools ask for a version only when they serve several.
- **The version in the mode flag** (`--events=<n>`, like git's `--porcelain=v2`): one flag that both turns events on and names a version. It reads poorly when building a command.
- **Serving several majors** through an adapter or separate emitters: not until a Frontend we don't control exists. Revisit this ADR then.

## Consequences

Compatibility rules: a new event type or a new optional field keeps the major, and Frontends ignore what they don't know. A new `result.outcome`, a new exit code, or any rename, removal or change of meaning bumps it. An update of the checkout can move a factory to a new major between two runs. For a dev and a Frontend alike, it happens only when someone syncs the checkout (`npm run sync`). With Factory Versions, a live run stays on the version it started on, so two live runs can be on different majors at once ([ADR 0002](0002-factory-versions-side-by-side-state-version-drains.md)). The `version` line on every run is how a Frontend notices.
