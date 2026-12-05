#!/bin/sh
# The agent's only sudo: installs Debian packages by name and records the ones that weren't
# already installed. A name must start with [a-z0-9] and be 2+ characters of [a-z0-9+.-], not
# ending in "-" (apt reads "foo-" as remove foo), so no option, path or shell character ever
# reaches apt. A fixed PATH, since sudo may pass the agent's on; the record, which the agent can
# swap for a symlink, is appended to as the agent, never as root.
set -u
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive
record=/home/agent/.factory-run/packages-added
[ $# -gt 0 ] || { echo "usage: sudo add-package <package>..." >&2; exit 2; }
for p in "$@"; do
  case $p in
    ?|[!a-z0-9]*|*[!a-z0-9+.-]*|*-) echo "add-package: not an apt package name: $p" >&2; exit 2 ;;
  esac
done
if [ -L "$record" ] || { [ -e "$record" ] && [ ! -f "$record" ]; }; then
  echo "add-package: $record isn't a regular file" >&2; exit 1
fi
apt-get update -qq || exit 1
status=0
for p in "$@"; do
  if dpkg-query -W -f='${Status}' -- "$p" 2>/dev/null | grep -qx 'install ok installed'; then
    echo "add-package: $p is already installed"
  elif ! apt-cache pkgnames -- "$p" | grep -qxF -- "$p"; then
    # apt reads an unknown name with "." or "+" as a regex and installs every match.
    echo "add-package: no package named $p" >&2
    status=1
  elif apt-get install -y -- "$p"; then
    printf '%s\n' "$p" | runuser -u agent -- tee -a "$record" >/dev/null
  else
    status=1
  fi
done
exit $status
