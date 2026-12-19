#!/bin/sh
# Run the SQLite baseline 3 times (pinned to CPU 7) and aggregate.
set -e
cd "$(dirname "$0")"
mkdir -p runs data
[ -x sqlite_bench ] || ./build.sh
for i in 1 2 3; do taskset -c 7 ./sqlite_bench runs/run$i.json > runs/run$i.txt 2>&1; done
python3 aggregate.py runs/run1.json runs/run2.json runs/run3.json
cat sqlite-baseline.md
