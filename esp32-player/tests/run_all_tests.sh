#!/bin/sh
# Runs every check of the firmware code on a PC (needs g++ and python3; Linux, macOS or Windows WSL).
cd "$(dirname "$0")/.." || exit 1
FAIL=0
echo "== 1/4 unit tests (decoder, catalog, buffer, buttons, player)"
g++ -std=c++11 -Wall -Wextra -Werror -O1 -fsanitize=address,undefined -fno-sanitize-recover=undefined tests/host/test_core.cpp -o /tmp/ct_unit && /tmp/ct_unit || FAIL=1
echo "== 2/4 play every sample song through the decoder + player and compare with an independent reader"
python3 tests/check_firmware.py > /tmp/ct_check_firmware.log 2>&1 || FAIL=1
tail -2 /tmp/ct_check_firmware.log
echo "== 3/4 compile ESP32 sketches & check BOM/ASCII hygiene (C++11, C++17, C++20, C++23)"
python3 -c '
import glob, sys
for p in sorted(glob.glob("esp32_player/*") + glob.glob("ESP32_Buzzer_Sweep/*")):
    b = open(p, "rb").read()
    if b.startswith((b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff")) or any(x >= 128 for x in b):
        print("Non-ASCII or BOM in:", p); sys.exit(1)
' || FAIL=1
for std in gnu++11 gnu++17 gnu++20 gnu++23; do
  g++ -std=$std -fsyntax-only -Wall -Wextra -Wpedantic -Werror -DARDUINO=10819 -DESP32 -Itests/stubs -Iesp32_player tests/stubs/sketch_check.cpp && \
  g++ -std=$std -fsyntax-only -Wall -Wextra -Wpedantic -Werror -DARDUINO=10819 -DESP32 -DCONFIG_IDF_TARGET_ESP32=1 -Itests/stubs -Iesp32_player tests/stubs/sketch_check.cpp && \
  g++ -std=$std -fsyntax-only -Wall -Wextra -Wpedantic -Werror -DARDUINO=10819 -DESP32 -Itests/stubs -x c++ ESP32_Buzzer_Sweep/ESP32_Buzzer_Sweep.ino && \
  echo "  $std OK" || FAIL=1
done
echo "== 4/4 run the real sketch on simulated hardware (flash, Wi-Fi, buttons, timers)"
python3 tests/run_sim.py > /tmp/ct_run_sim.log 2>&1 || FAIL=1
tail -3 /tmp/ct_run_sim.log
[ "$FAIL" = 0 ] && echo "ALL FIRMWARE TESTS PASSED" || { echo "SOME TESTS FAILED"; exit 1; }
