#!/bin/sh
# The braces make sh read the whole script before the self-update can rewrite it.
{
  # A pull brings new code, not new dependencies. npm ci writes node_modules/.package-lock.json
  # last, so it's older than the lockfile (or missing) until an install of this lockfile succeeds.
  # Their stdout goes to stderr: under --events, stdout is the Frontend Protocol, version line first.
  git pull --ff-only -q >&2 &&
    { [ -n "$(find node_modules/.package-lock.json -newer package-lock.json 2>/dev/null)" ] || npm ci >&2; } &&
    tsx --env-file=.env src/main.ts "$@"
  exit
}
