# Faking the host in tests

A test whose expected value depends on the host asserts only its own host's value. It does not fake the other host (a stand-in `uname`, an overridden `process.platform`) to assert both values on every CI leg.

## Why this is out of scope

CI runs the suite on every host the factory supports (`.github/workflows/ci.yml`: `ubuntu-26.04` and `macos-26`). Each leg pins its own host's value, so between them every branch is asserted by a real host.

The request assumed a wrong mapping from host to value would pass on both legs. It fails on both. Swapping the two install lines of the missing-`flock(1)` message in `launcher.sh`, `sync.sh` and `src/drain.ts` fails all three tests on Linux:

```text
+ stderr: 'flock(1) not found: run brew install flock, the factory needs it for its locks\n'
- stderr: 'flock(1) not found: install util-linux, the factory needs it for its locks\n'
```

What faking the host would add is earlier feedback: a break in the macOS branch would show in a local Linux run, not one CI round trip later. That does not pay for a fake `uname` on `PATH` and a patched `process.platform`, which test a host the code never runs on and can pass while the real host fails.

A test that is skipped by host is a different matter and stays unwanted (#134): every test runs on every leg.

Reconsider if the factory supports a host that CI has no leg for.

## Prior requests

- #149: "The missing-flock tests check only the current host's install message"
