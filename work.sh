#!/bin/sh
# The braces make sh read the whole script before the self-update can rewrite it.
{
  # A pull brings new code, not new dependencies. npm ci writes node_modules/.package-lock.json
  # last, so it's older than the lockfile (or missing) until an install of this lockfile succeeds.
  git pull --ff-only -q &&
    { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci; } &&
    tsx --env-file=.env src/main.ts "$@"
  exit
}
