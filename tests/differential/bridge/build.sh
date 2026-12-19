#!/bin/sh
# Build the SQLite reference bridge against the SQLite 3.55.0 amalgamation in bench/vendor/.
# If the amalgamation is missing, bench/build.sh downloads it (checksum-verified).
set -e
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
V="$root/bench/vendor/sqlite-amalgamation-3550000"
if [ ! -f "$V/sqlite3.c" ]; then
  sh "$root/bench/build.sh" >/dev/null
fi
mkdir -p "$root/tests/differential/.build"
cc -O2 -DNDEBUG -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -I"$V" -o "$root/tests/differential/.build/sqlite_bridge" \
  "$here/sqlite_bridge.c" "$V/sqlite3.c" -lm -lpthread -ldl
echo "$root/tests/differential/.build/sqlite_bridge"
