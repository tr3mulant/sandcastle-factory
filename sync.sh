#!/bin/sh
# The braces make sh read the whole script before the pull can rewrite it.
{
  # Builds the root's commit as a Factory Version in versions/<commit>/, points current at it and
  # removes the idle old versions (ADR 0002). A version's .ready marker is written last and
  # removed only under an exclusive flock, so no marker means no live run: an unmarked version
  # is always safe to delete. Runs hold the marker's lock shared (see launcher.sh). A switch to
  # another State Version Drains first.
  cd "$(dirname "$0")" || exit
  command -v flock >/dev/null || {
    [ "$(uname)" = Darwin ] && fix='run brew install flock' || fix='install util-linux'
    echo "flock(1) not found: $fix, the factory needs it for its locks" >&2
    exit 1
  }
  mkdir -p versions || exit
  exec 8>versions/.sync.lock
  flock -xn 8 || {
    echo "another sync is running (it holds versions/.sync.lock)" >&2
    exit 1
  }
  git pull --ff-only -q || exit
  commit=$(git rev-parse --short=12 HEAD) || exit
  v=versions/$commit
  current=$(readlink current)

  # A version has a live run when its marker exists and the exclusive lock can't be had.
  # flock(1) would create a missing marker, so check it first; only this sync removes one.
  live() { [ -e "$1/.ready" ] && ! flock -xn "$1/.ready" true; }
  # The shared holders of a lock file. One row per run: each run opens the file itself.
  holders() { lslocks -rn -o MAJ:MIN,INODE,MODE | grep -cx "$(stat -c '%Hd:%Ld %i' "$1") READ"; }
  # A version's State Version, from its src/state.ts.
  state_version() {
    sed -n 's/^export const STATE_VERSION = \([0-9][0-9]*\);$/\1/p' "$1/src/state.ts" 2>/dev/null | grep . ||
      { echo "can't read the State Version in $1/src/state.ts" >&2 && return 1; }
  }
  drain=''

  if [ "$current" != "$v" ] || [ ! -e "$v/.ready" ]; then
    # The cap: at most two Factory Versions have live runs, so the previous one is always one.
    older='' others=0
    for d in versions/*/; do
      d=${d%/}
      if [ "$d" != "$v" ] && [ -d "$d" ] && live "$d"; then
        others=$((others + 1))
        [ "$d" = "$current" ] || older=$d
      fi
    done
    if [ "$others" -ge 2 ]; then
      runs=$(holders "$older/.ready")
      echo "two Factory Versions already have live runs: $older has $runs; sync again when they end" >&2
      exit 1
    fi
    if [ ! -e "$v/.ready" ]; then
      # A leftover without its marker is a build that died: start it over.
      rm -rf "$v" && git worktree prune &&
        git worktree add --detach -q "$v" HEAD &&
        (cd "$v" && npm ci) &&
        : >"$v/.ready" || exit
    fi
    new=$(state_version "$v") || exit
    if [ -d "$current" ] && [ "$current" != "$v" ]; then
      old=$(state_version "$current") || exit
    else
      old=$new
    fi
    if [ "$old" != "$new" ]; then
      # The Drain (ADR 0002): while this sync holds drain.lock, every run refuses to start (see
      # src/drain.ts). Each blocking flock below closes this sync's lock fds, so killing the sync
      # alone ends the Drain, even while an orphaned flock still waits.
      mkdir -p .drain || exit
      exec 5>.drain/drain.lock
      flock -x 5 6>&- 8>&- || exit
      echo "$old" >&5
      # Runs on the old State Version hold this shared for their whole life.
      exec 6>>".drain/state-$old.lock"
      if ! flock -xn 6; then
        runs=$(holders ".drain/state-$old.lock")
        [ "$runs" = 1 ] && runs='1 run' || runs="$runs runs"
        echo "draining: waiting for $runs on State Version $old to end before $v (State Version $new) becomes current. New runs are refused until then; kill this sync to cancel" >&2
        flock -x 6 5>&- 8>&- || exit
      fi
      drain=$new
    fi
    ln -sfn "$v" .current.tmp && mv -T .current.tmp current || exit
    current=$v
  fi

  # Cleanup: every version but current with no live run goes, with its image tags.
  for d in versions/*/; do
    d=${d%/}
    [ "$d" != "$current" ] && [ -d "$d" ] || continue
    if [ -e "$d/.ready" ]; then
      exec 7<"$d/.ready"
      if [ -n "$drain" ] && [ "$(state_version "$d" 2>/dev/null)" != "$drain" ]; then
        # Still holding the Drain: a Launcher that read the old current has its run refused and
        # lets go, so this wait ends, and no run starts on the old State Version after it.
        flock -x 7 5>&- 6>&- 8>&- || exit
      else
        flock -xn 7 || continue
      fi
      rm "$d/.ready" || exit
      exec 7<&-
    fi
    c=${d#versions/}
    # By name, not ID: another version's tag on the same image stays.
    if ! images=$(docker images --format '{{.Repository}}:{{.Tag}}' --filter "reference=sandcastle:*-$c" --filter "reference=sandcastle-base:*-$c") ||
      { [ -n "$images" ] && ! echo "$images" | xargs docker rmi >/dev/null; }; then
      echo "warning: can't remove the images of $d; the next sync retries" >&2
      continue
    fi
    rm -rf "$d" && git worktree prune || exit
  done
  exit
}
