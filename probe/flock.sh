#!/bin/sh
# Throwaway probe for #132: does this host's flock(1) behave as the factory's call sites need?
t=$(mktemp -d)
f=$t/lock
: >"$f"
say() { printf '%-74s %s\n' "$1" "$2"; }
# want <label> <expected status> <command...>
want() {
  label=$1 exp=$2
  shift 2
  "$@" >/dev/null 2>&1
  got=$?
  [ "$got" = "$exp" ] && say "$label" ok || say "$label" "FAIL (status $got, want $exp)"
}
free() { flock -xn "$f" true; }
sfree() { flock -sn "$f" true; }

echo "== host: $(uname -sr); flock: $(command -v flock) $(flock -V 2>&1 | head -1)"
for tool in lslocks perl python3; do say "tool $tool" "$(command -v $tool || echo missing)"; done
want "GNU stat -c" 0 stat -c '%Hd:%Ld %i' "$f"
ln -s a "$t/l1" && want "mv -T" 0 mv -T "$t/l1" "$t/l2"

echo "== launcher.sh: exec 9<file; flock -s 9; exec child"
sh -c 'exec 9<"$1"; flock -s 9 || exit; exec sleep 30' sh "$f" &
pid=$!
sleep 1
want "shared lock on read-only fd outlives flock, survives exec: -xn refused" 1 free
want "second shared holder granted" 0 sfree
kill $pid; wait $pid 2>/dev/null
want "released when the holder dies" 0 free

echo "== sync.sh: exec 7<file; flock -xn 7 (exclusive on a read-only fd)"
sh -c 'exec 7<"$1"; flock -xn 7 || exit; exec sleep 30' sh "$f" &
pid=$!
sleep 1
want "exclusive held: -xn refused" 1 free
want "exclusive held: -sn refused" 1 sfree
kill $pid; wait $pid 2>/dev/null
want "released when the holder dies" 0 free

echo "== sync.sh: blocking flock -x waits for a shared holder, fds closed on the waiter"
sh -c 'exec 9<"$1"; flock -s 9; sleep 3' sh "$f" &
sleep 1
start=$(date +%s)
(exec 6>>"$f" 8>"$t/other"; flock -x 6 8>&- && echo got) >"$t/out" 2>&1
waited=$(($(date +%s) - start))
say "blocking -x granted after the holder ended (waited ${waited}s, want ~2)" "$(cat "$t/out")"
wait

echo "== sync.sh live(): flock -xn <file> true"
want "file form on an existing free file" 0 flock -xn "$f" true
flock -xn "$t/missing" true 2>/dev/null
[ -e "$t/missing" ] && say "file form creates a missing file" yes || say "file form creates a missing file" no

echo "== src/drain.ts + src/work.ts: node opens the file, flock locks fd 3, node keeps the lock"
node -e '
const { spawnSync, execFileSync } = require("node:child_process");
const { openSync, closeSync } = require("node:fs");
const f = process.argv[1];
const free = (flag) => spawnSync("flock", [flag, f, "true"]).status === 0;
const say = (l, ok) => console.log(l.padEnd(74), ok ? "ok" : "FAIL");
const a = openSync(f, "a");
say("flock -sn 3 on node fd granted", spawnSync("flock", ["-sn", "3"], { stdio: ["ignore", 2, 2, a] }).status === 0);
say("node still holds it after flock exits: -xn refused", !free("-xn"));
const b = openSync(f, "a");
say("second open file description, -sn 3 granted", spawnSync("flock", ["-sn", "3"], { stdio: ["ignore", 2, 2, b] }).status === 0);
closeSync(b);
say("closing the second leaves the first held: -xn refused", !free("-xn"));
closeSync(a);
say("closeSync releases: -xn granted", free("-xn"));
const c = openSync(f, "a");
execFileSync("flock", ["3"], { stdio: ["ignore", 2, 2, c] });
say("flock 3 (exclusive, blocking) held by node: -sn refused", !free("-sn"));
const d = openSync(f, "a");
let timedOut = false;
try { execFileSync("flock", ["3"], { stdio: ["ignore", 2, 2, d], timeout: 1500 }); } catch (e) { timedOut = e.code === "ETIMEDOUT"; }
say("a second flock 3 waits, and the timeout kills it with ETIMEDOUT", timedOut);
closeSync(c);
execFileSync("flock", ["3"], { stdio: ["ignore", 2, 2, d], timeout: 1500 });
say("granted once the first closes", true);
' "$f"

echo "== alternative: perl flock() on an inherited fd, mixed with flock(1)"
if command -v perl >/dev/null; then
  plock() { perl -e 'use Fcntl qw(:flock); open(my $h, "<&=", $ARGV[1]) or exit 2; exit(flock($h, $ARGV[0] eq "s" ? LOCK_SH|LOCK_NB : LOCK_EX|LOCK_NB) ? 0 : 1)' "$@"; }
  sh -c 'exec 9<"$1"; perl -e '\''use Fcntl qw(:flock); open(my $h, "<&=", 9) or exit 2; exit(flock($h, LOCK_SH|LOCK_NB) ? 0 : 1)'\'' || exit; exec sleep 30' sh "$f" &
  pid=$!
  sleep 1
  want "perl shared lock outlives perl; flock(1) -xn refused" 1 free
  want "flock(1) -sn granted beside perl's shared lock" 0 sfree
  (exec 7<"$f"; plock x 7); say "perl exclusive refused while shared held (status 1 = refused)" "status $?"
  kill $pid; wait $pid 2>/dev/null
  (exec 7<"$f"; plock x 7); say "perl exclusive granted once free (status 0)" "status $?"
fi
rm -rf "$t"
