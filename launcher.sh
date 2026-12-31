#!/bin/sh
# The Launcher (ADR 0002): starts one run on the Factory Version that `current` points at, with
# the root as its working directory. The run inherits fd 9 and the shared flock on the version's
# .ready marker, which keeps a sync's cleanup from removing the version while the run lives.
cd "$(dirname "$0")" || exit
command -v flock >/dev/null || {
  [ "$(uname)" = Darwin ] && fix='run brew install flock' || fix='install util-linux'
  echo "flock(1) not found: $fix, the factory needs it for its locks" >&2
  exit 1
}
for _ in 1 2 3 4 5; do
  v=$(readlink current) || {
    echo "no Factory Version to run: run npm run sync first" >&2
    exit 1
  }
  # command: a failed redirection on a bare exec would exit the shell. A sync removes .ready
  # only under an exclusive lock, so a marker still there once the shared lock is granted means
  # the version stays; a missing one means cleanup removed it while we waited: read current again.
  if { command exec 9<"$v/.ready"; } 2>/dev/null; then
    flock -s 9 || exit
    [ -e "$v/.ready" ] &&
      FACTORY_VERSION=${v#versions/} exec "$v/node_modules/.bin/tsx" --env-file=.env "$v/src/main.ts" "$@"
  fi
done
echo "current points at $v, which has no .ready marker: run npm run sync" >&2
exit 1
