#!/bin/sh
# Every test here is plain node with no dependencies, matching the app's
# no-build-step philosophy. Run from the repo root: sh tests/run.sh
set -e
cd "$(dirname "$0")/.."
fail=0
for t in tests/*.test.mjs; do
  node "$t" || fail=1
done
exit $fail
