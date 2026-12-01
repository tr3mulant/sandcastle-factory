#!/bin/sh
# npm run work -- <repo> <issue-number>
# The braces make sh read the whole script before the self-update can rewrite it.
{
  git pull --ff-only -q &&
    { npm run -s image -- "$1" >/dev/null 2>&1 || { echo "image build failed, run: npm run image -- $1" >&2; exit 1; }; } &&
    tsx --env-file=.env work.ts "$1" "$2"
  exit
}
