#!/bin/sh
# Runs every check of the firmware code on a PC (needs g++ and python3; Linux, macOS or Windows WSL).
cd "$(dirname "$0")/.." || exit 1
FAIL=0
echo "== 1/4 unit tests (decoder, catalog, buffer, buttons, player)"
g++ -std=c++11 -Wall -Wextra -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=undefined tests/host/test_core.cpp -o /tmp/ct_unit && /tmp/ct_unit || FAIL=1
echo "== 2/4 play every sample song through the decoder + player and compare with an independent reader"
python3 tests/check_firmware.py > /tmp/ct_check_firmware.log 2>&1 || FAIL=1
tail -2 /tmp/ct_check_firmware.log
echo "== 3/4 compile the ESP32 sketch against API stand-ins (C++11 and C++17)"
for std in gnu++11 gnu++17; do
  g++ -std=$std -fsyntax-only -Wall -Wextra -DARDUINO=10812 -Itests/stubs -Iesp32_player tests/stubs/sketch_check.cpp && echo "  $std OK" || FAIL=1
done
echo "== 4/4 run the real sketch on simulated hardware (flash, Wi-Fi, buttons, timers)"
python3 tests/run_sim.py > /tmp/ct_run_sim.log 2>&1 || FAIL=1
tail -3 /tmp/ct_run_sim.log
[ "$FAIL" = 0 ] && echo "ALL FIRMWARE TESTS PASSED" || { echo "SOME TESTS FAILED"; exit 1; }
