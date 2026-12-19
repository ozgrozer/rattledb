#!/bin/sh
# Build the native SQLite benchmark against the SQLite 3.55.0 amalgamation.
# Downloads the amalgamation into bench/vendor/ (git-ignored) if it is missing.
set -e
cd "$(dirname "$0")"

SQLITE_VERSION_DIR=sqlite-amalgamation-3550000
SQLITE_URL=https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip
SQLITE_SHA256=c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782

if [ ! -f "vendor/$SQLITE_VERSION_DIR/sqlite3.c" ]; then
  mkdir -p vendor
  if [ ! -f "vendor/$SQLITE_VERSION_DIR.zip" ]; then
    curl -sSfLo "vendor/$SQLITE_VERSION_DIR.zip" "$SQLITE_URL"
  fi
  echo "$SQLITE_SHA256  vendor/$SQLITE_VERSION_DIR.zip" | sha256sum -c -
  unzip -oq "vendor/$SQLITE_VERSION_DIR.zip" -d vendor
fi

gcc -O3 -march=native -DNDEBUG -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -I"vendor/$SQLITE_VERSION_DIR" -o sqlite_bench sqlite_bench.c \
  "vendor/$SQLITE_VERSION_DIR/sqlite3.c" -lm -lpthread -ldl
