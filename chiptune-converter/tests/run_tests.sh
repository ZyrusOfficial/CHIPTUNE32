#!/bin/sh
# Run from anywhere: sh tests/run_tests.sh [extra.mid ...]
set -e
cd "$(dirname "$0")/.."
python3 tests/make_fixtures.py
rm -rf tests/out tests/out4 && mkdir -p tests/out tests/out4
for f in tests/fixtures/*.mid "$@"; do
  node dist/cli.js "$f" tests/out --quiet --json --bin --buzzers 3
  node dist/cli.js "$f" tests/out4 --quiet --json --bin --buzzers 4
done
FAIL=0
for b in tests/out/*.ct tests/out4/*.ct; do
  python3 tools/verify.py "$b" || FAIL=1
done
node tests/check_flow.js || FAIL=1
python3 tests/check_melody.py || FAIL=1
python3 tests/check_response.py || FAIL=1
python3 tests/check_real_world.py || FAIL=1
python3 tests/check_theory.py || FAIL=1
python3 tests/check_rules.py out 3 || FAIL=1
python3 tests/check_rules.py out4 4 || FAIL=1
python3 tests/check_publish.py || FAIL=1
python3 tests/check_limits.py || FAIL=1
python3 tests/check_engine3.py || FAIL=1
node tests/check_studio.js || FAIL=1
[ "$FAIL" = 0 ] && echo "ALL OK" || { echo "SOME FAILED"; exit 1; }
