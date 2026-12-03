#!/bin/sh
# The braces make sh read the whole script before the self-update can rewrite it.
{
  git pull --ff-only -q &&
    tsx --env-file=.env src/main.ts "$@"
  exit
}
