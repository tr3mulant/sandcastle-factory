#!/bin/sh
# The braces make sh read the whole script before the self-update can rewrite it.
{
  # A pull brings new code, not new dependencies: install them when the lockfile changed.
  before=$(git rev-parse HEAD) &&
    git pull --ff-only -q &&
    { git diff --quiet "$before" HEAD -- package-lock.json || npm ci; } &&
    tsx --env-file=.env src/main.ts "$@"
  exit
}
