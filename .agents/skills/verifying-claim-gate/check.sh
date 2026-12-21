#!/usr/bin/env bash
# Checks ClaimGate.tla with TLC in every scenario below and compares each result with what is
# expected today. Exit 0: all as expected. Exit 1: a rule broke that held before, or a known
# finding no longer shows. Usage: check.sh [scenario ...]   (no arguments: all of them)
set -euo pipefail
cd "$(dirname "$0")"

# scenario (its .cfg) | the rule known to break today, or "holds" | why
EXPECTED='
back-to-back-one-login|holds|
back-to-back-own-logins|holds|
concurrent-one-login|NoDoubleClaim|finding: issue #83
concurrent-own-logins|NoDoubleClaim|finding: issue #83
start-during-hand-back|NoStuckClaim|finding: issue #99
hand-back-gh-fails|NoStuckClaim|accepted limit: handBack() tells the dev to reset the issue by hand
'

# The code the model describes; SKILL.md records the commit it was last compared with.
COVERED=(src/work.ts src/run-plan.ts prompts/work-issue.md)

TLC_VERSION=1.7.4
TLC_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
JAR="${XDG_CACHE_HOME:-$HOME/.cache}/sandcastle-factory/tla2tools-$TLC_VERSION.jar"

command -v java >/dev/null || { echo "java (11 or later) is not on PATH: install a JDK" >&2; exit 2; }
if [ ! -f "$JAR" ]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR.part" "https://github.com/tlaplus/tlaplus/releases/download/v$TLC_VERSION/tla2tools.jar"
  mv "$JAR.part" "$JAR"
fi
echo "$TLC_SHA256  $JAR" | sha256sum --check --quiet || { echo "$JAR is not TLC $TLC_VERSION: delete it and rerun" >&2; exit 2; }

sync=$(sed -n 's/^Sync commit: `\([0-9a-f]*\)`.*/\1/p' SKILL.md)
root=$(git rev-parse --show-toplevel)
if ! git -C "$root" diff --quiet "$sync" -- "${COVERED[@]}"; then
  echo "WARNING: covered code changed since sync commit $sync. Compare it with the model (SKILL.md, \"When the covered code changed\"):"
  git -C "$root" diff --stat "$sync" -- "${COVERED[@]}"
  echo
fi

out=$(mktemp -d "${TMPDIR:-/tmp}/claim-gate-check.XXXXXX")
status=0
while IFS='|' read -r scenario expected why; do
  [ -n "$scenario" ] || continue
  if [ $# -gt 0 ] && [[ " $* " != *" $scenario "* ]]; then continue; fi
  log="$out/$scenario.out"
  java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers 1 -metadir "$out/$scenario.states" -config "$scenario.cfg" ClaimGate.tla >"$log" 2>&1 || true
  if grep -q "No error has been found" "$log"; then
    broke=holds
  else
    broke=$(sed -n 's/^Error: Invariant \([A-Za-z]*\) is violated.*/\1/p' "$log" | head -n 1)
  fi
  if [ -z "$broke" ]; then
    echo "ERROR  $scenario: TLC did not finish, read $log"
    status=1
  elif [ "$broke" = "$expected" ] && [ "$broke" = holds ]; then
    echo "ok     $scenario: every rule holds"
  elif [ "$broke" = "$expected" ]; then
    echo "known  $scenario: $broke breaks ($why)"
  elif [ "$broke" = holds ]; then
    echo "GONE   $scenario: every rule holds now, but $expected was known to break ($why)"
    status=1
  else
    echo "BROKEN $scenario: $broke breaks (expected: $expected). The steps, as action and what changed:"
    # One line per step: the action, then the issue's labels and assignees and where each run is.
    awk '/^State [0-9]+:/ { printf "\n  %s %s", $2, $3 }
         /^\/\\ (labels|assignees|prOpen|pc|claimed) =/ { sub(/^\/\\ /, ""); printf " | %s", $0 }
         END { print "" }' "$log"
    status=1
  fi
done <<<"$EXPECTED"

echo
echo "TLC output: $out"
exit $status
