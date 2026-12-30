#!/bin/sh
# The braces make sh read the whole script before the pull can rewrite it.
{
  # Builds the root's commit as a Factory Version in versions/<commit>/, points current at it and
  # removes the idle old versions (ADR 0002). A version's .ready marker is written last and
  # removed only under an exclusive flock, so no marker means no live run: an unmarked version
  # is always safe to delete. Runs hold the marker's lock shared (see launcher.sh).
  cd "$(dirname "$0")" || exit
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
      # One row per run: each Launcher opens the marker itself, so each holds its own lock.
      runs=$(lslocks -rn -o MAJ:MIN,INODE | grep -cx "$(stat -c '%Hd:%Ld %i' "$older/.ready")")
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
    ln -sfn "$v" .current.tmp && mv -T .current.tmp current || exit
    current=$v
  fi

  # Cleanup: every version but current with no live run goes, with its image tags.
  for d in versions/*/; do
    d=${d%/}
    [ "$d" != "$current" ] && [ -d "$d" ] || continue
    if [ -e "$d/.ready" ]; then
      exec 7<"$d/.ready"
      flock -xn 7 || continue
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
