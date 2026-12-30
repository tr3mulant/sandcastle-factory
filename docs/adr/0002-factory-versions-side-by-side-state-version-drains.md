# Factory Versions run side by side, and a State Version decides when a sync must drain

A sync used to rewrite the one factory checkout in place: `git pull`, then `npm ci`, which deletes `node_modules` before it installs. A run that was live at that moment could fail after it had claimed its issue (#88, #116). The factory is meant to keep long, parallel runs going for a Frontend, so "sync while no run is live" is a moment that may never come. We decided that a sync never writes to files a live run reads. Each sync builds a new Factory Version in its own directory, and new runs start on it while live runs finish on the one they started on.

Two Factory Versions then use the same state at the same time: a Target Repo's clone and its lock, the Package List, the claim on an issue. A number in the code, the State Version, says whether two versions can share that state. A sync to a version with the same State Version switches at once. A sync to a different State Version Drains first.

## Layout

```
factory/                  the root: an ordinary clone, and every run's working directory
├── launcher, sync.sh     the only code that runs from outside a Factory Version
├── current  ──────────►  symlink to the Factory Version new runs start on
├── versions/
│   ├── a1b2c3/           one Factory Version: a git worktree of that commit
│   │   ├── src/ prompts/
│   │   └── node_modules/ its own install
│   └── d4e5f6/
└── .repos/ .overrides/ .runs/ .logs/ and the env file: state, shared by all versions
```

- **The Launcher is the entry point**, for `npm run work` and for a Frontend. It reads `current` once, takes that Factory Version's shared lock, and starts that version's code. Node resolves the entry script to its real path, so a run stays on its version after `current` moves. A prototype confirmed this for lazy imports, `node_modules` and files read through `import.meta.url` (#116).
- **Code resolves from the code's own directory, state from the working directory.** Nothing a run loads as code may go through the working directory.
- **A sync** fast-forwards the root (for the Launcher and `sync.sh`), adds `versions/<commit>/` as a git worktree, runs `npm ci` in it, writes a marker as its last step, and then moves `current`. A version without its marker is never used, and the next sync rebuilds it. A sync fails when the root can't fast-forward.
- **Each Factory Version builds its own Sandbox Image tag.** The image changes with almost every factory change, so it is kept out of the shared state.
- **Cleanup is a step of the sync.** It removes each Factory Version that is not `current` and has no live run, with its image tags.

## The State Version rule

- **What it covers:** the repo lock's path and the `<owner>__<repo>` naming, the claim comment's marker with its `jq` program and the label names, the Package List's path and format, the branch name `agent/issue-<n>`, the `.runs/` layout, the log path layout and suffix, and the pinned version of `@ai-hero/sandcastle`, which owns the worktrees in a clone.
- **When it bumps:** a change to any of those that a run on the previous State Version would not handle correctly beside it.
- **What guards it:** a snapshot test pins those shapes. A PR that changes one fails the test until the author updates the snapshot, and that is when the author decides whether the number bumps. A change to the Sandcastle version always bumps.
- **At most two Factory Versions have live runs.** A sync that would need a third is refused. This keeps "the previous version" to exactly one.
- **A Drain:** the sync stays in the foreground and holds the Drain as a lock, so a sync that dies ends the Drain. While it holds, a run that starts is refused before the Claim Gate. Under `--events` that is `result` `failed` with a reason and an optional field that marks it as retryable. When the last run on the old State Version ends, the sync moves `current` and exits. Killing the sync cancels the Drain.
- **The check lives in the run, not only in the Launcher.** A run started directly from a clone's `src/`, as a dev changing the factory does, carries its own State Version, obeys a Drain, and builds its own image tag.

## Considered Options

- **A lock on the one checkout** (runs hold it shared, a sync takes it exclusive): small, and it reuses the repo lock's mechanism. Rejected because a busy factory never updates. Measured with util-linux `flock`: a new shared holder is granted while an exclusive one waits, so a sync never gets its turn while runs keep starting. Every sync would need a Drain, not only the rare incompatible one.
- **A README rule** ("sync while no run is live"): not enforcement.
- **`npm install` in place of `npm ci`, or copying what a run needs at start:** each narrows the window and neither closes it. Lazy imports from `node_modules` can't be copied ahead.
- **Sharing or hard-linking `node_modules` between versions with the same lockfile:** brings back a directory two versions share. Revisit only if a measured sync time is a problem.
- **A rollback command:** left out. The Launcher and `sync.sh` live outside the versions, so a broken version can't stop the next sync from replacing it. Fix forward.
- **A bare repository with an installer as the root:** makes first setup a custom procedure. The root stays a clone, and setup is `git clone`, then `npm run sync`.

## Consequences

- Every PR that touches the shared state now has to work beside the previous Factory Version, or bump the State Version. This is the lasting cost of the design.
- A State Version bump stops new runs until the longest live run ends. Bumps are meant to be rare.
- The Frontend Protocol's entry point becomes the Launcher. The stream is unchanged, so the protocol major is not bumped, as in the move off `npm run work`. A Frontend still on the direct `tsx` call fails at start, because the root has no `node_modules`.
- A dev changes the factory in a separate clone or worktree, not in the root that serves runs.
- Each sync that brings a new commit costs a full `npm ci` and its disk space until cleanup.
- Falling back is possible without changing the layout: if the rule proves too costly, every sync can Drain, which is the lock option's behavior. The entry point is the part Frontends would have to follow again, and the Launcher exists so that a later layout change doesn't reach them.
- ADR 0001 says an update of the checkout can move a factory to a new protocol major between two runs. With Factory Versions, two live runs can be on different majors at once. The `version` line on every run still tells a Frontend which one it got.
