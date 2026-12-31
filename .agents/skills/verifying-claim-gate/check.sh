#!/usr/bin/env bash
# Checks ClaimGate.tla with TLC, each rule of each scenario (a .cfg beside this script) in its own
# run, and compares the rules that break with the ones its first line expects to break today:
#   \* expect: holds    or    \* expect: <rules> | <why: a finding or an accepted limit>
# One run per rule because with -continue TLC 1.7.4 reports only the first rule a state breaks,
# and still ends "No error has been found".
# Usage: check.sh [scenario ...]   (no arguments: all of them)
# Exit 0: every scenario as expected, and the covered code is as at the sync commit.
#      1: a scenario is not as expected (BROKEN, GONE or ERROR); wins over 3.
#      2: can't run: a .cfg without its expect line, an unknown scenario, no java, or a jar that isn't TLC 1.7.4.
#      3: every scenario as expected, but the covered code changed since the sync commit (DRIFT).
#      4: SKILL.md's sync commit doesn't parse or isn't in this clone; nothing ran.
set -euo pipefail
cd "$(dirname "$0")"

scenarios=$(printf '%s\n' *.cfg | LC_ALL=C sort | sed 's/\.cfg$//' | tr -s '[:space:]' ' ')
for scenario in $scenarios; do
  head -n 1 "$scenario.cfg" | grep -qE '^\\\* expect: (holds|[A-Za-z]+( [A-Za-z]+)* \| .+)$' ||
    { echo "$scenario.cfg must start \"\\* expect: holds\" or \"\\* expect: <rules> | <why>\"" >&2; exit 2; }
done
for arg in "$@"; do
  case " $scenarios " in *" $arg "*) ;; *) echo "No scenario \"$arg\". The scenarios: $scenarios" >&2; exit 2 ;; esac
done

# The code the model describes; SKILL.md records the commit it was last compared with.
COVERED=(src/claim.ts src/github.ts src/work.ts prompts/work-issue.md docs/frontend-protocol.md)

TLC_VERSION=1.7.4
TLC_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
JAR="${XDG_CACHE_HOME:-$HOME/.cache}/sandcastle-factory/tla2tools-$TLC_VERSION.jar"

command -v java >/dev/null || { echo "java (11 or later) is not on PATH: install a JDK" >&2; exit 2; }
if [ ! -f "$JAR" ]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR.part" "https://github.com/tlaplus/tlaplus/releases/download/v$TLC_VERSION/tla2tools.jar"
  mv "$JAR.part" "$JAR"
fi
if command -v sha256sum >/dev/null; then sum=$(sha256sum "$JAR"); else sum=$(shasum -a 256 "$JAR"); fi
[ "${sum%% *}" = "$TLC_SHA256" ] || { echo "$JAR is not TLC $TLC_VERSION: delete it and rerun" >&2; exit 2; }

sync=$(sed -n "s/^Sync commit: \`\([0-9a-f]*\)\`.*/\1/p" SKILL.md)
root=$(git rev-parse --show-toplevel)
[ -n "$sync" ] || { echo "SKILL.md has no line \"Sync commit: \`<sha>\`\"" >&2; exit 4; }
git -C "$root" cat-file -e "$sync^{commit}" 2>/dev/null || {
  echo "SKILL.md's sync commit $sync is not in this clone: git fetch --unshallow, or re-sync (SKILL.md, \"When the covered code changed\")" >&2
  exit 4
}
drift=0
if ! git -C "$root" diff --quiet "$sync" -- "${COVERED[@]}"; then
  echo "DRIFT  covered code changed since sync commit $sync. Compare it with the model (SKILL.md, \"When the covered code changed\"):"
  git -C "$root" diff --stat "$sync" -- "${COVERED[@]}"
  echo
  drift=1
fi

out=$(mktemp -d "${TMPDIR:-/tmp}/claim-gate-check.XXXXXX")
status=0
for scenario in $scenarios; do
  if [ $# -gt 0 ] && [[ " $* " != *" $scenario "* ]]; then continue; fi
  IFS='|' read -r expected why < <(head -n 1 "$scenario.cfg" | sed 's/^\\\* expect: //')
  why=${why# }
  rules=$(sed '1,/^INVARIANTS/d' "$scenario.cfg" | tr -s '[:space:]' ' ')
  for rule in $expected; do
    case " holds $rules " in *" $rule "*) ;; *) echo "ERROR  $scenario: its expect line names $rule, which $scenario.cfg doesn't check"; status=1 ;; esac
  done
  broke='' off=0
  for rule in $rules; do
    log="$out/$scenario-$rule.out"
    { sed '/^INVARIANTS/q' "$scenario.cfg"; echo "  $rule"; } >"$out/$scenario-$rule.cfg"
    java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers 1 -metadir "$out/$scenario-$rule.states" -config "$out/$scenario-$rule.cfg" ClaimGate.tla >"$log" 2>&1 || true
    if grep -q "No error has been found" "$log"; then
      case " $expected " in *" $rule "*) echo "GONE   $scenario: $rule holds now, but was known to break ($why)"; off=1 ;; esac
    elif grep -q "^Error: Invariant $rule is violated" "$log"; then
      broke="$broke $rule"
      case " $expected " in *" $rule "*) ;; *)
        echo "BROKEN $scenario: $rule breaks (expected to break: $expected). The steps, as action and what changed:"
        # One line per step: the action, then the issue's labels and assignees and where each run is.
        awk '/^State [0-9]+:/ { printf "\n  %s %s", $2, $3 }
             /^\/\\ (labels|assignees|prOpen|ref|pc|claimed) =/ { sub(/^\/\\ /, ""); printf " | %s", $0 }
             END { print "" }' "$log"
        off=1 ;;
      esac
    else
      echo "ERROR  $scenario: TLC did not finish checking $rule, read $log"
      off=1
    fi
  done
  if [ $off = 1 ]; then
    status=1
  elif [ -z "$broke" ]; then
    echo "ok     $scenario: every rule holds"
  else
    echo "known  $scenario:$broke break ($why)"
  fi
done

echo
echo "TLC output: $out"
[ $status = 0 ] && [ $drift = 1 ] && status=3
exit $status
