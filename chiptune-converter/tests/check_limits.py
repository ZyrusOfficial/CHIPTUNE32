#!/usr/bin/env python3
"""Checks the converter's knowledge of the ESP32 player's limits (pitch range, song count, file size)."""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
fx = root / "tests" / "fixtures" / "repeated_notes.mid"
fails = []


def cli(out, *flags, mid=fx):
    r = subprocess.run(["node", str(root / "dist" / "cli.js"), str(mid), str(out), "--quiet"] + list(flags), capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def check(cond, msg):
    if not cond:
        fails.append(msg)


tmp = Path(tempfile.mkdtemp(prefix="limits-"))
out = tmp / "out"
# pitch range: the buzzer driver plays 80-12000 Hz = MIDI 40..126
for flags, ok in ((["--lead-range", "39-80"], False), (["--lead-range", "0-60"], False), (["--lead-range", "40-80"], True), (["--lead-range", "60-127"], False), (["--lead-range", "60-126"], True), (["--lead-range", "60-65"], False), (["--buzzers", "5"], False), (["--buzzers", "4"], True)):
    rc, o = cli(out, *flags)
    check((rc == 0) == ok, f"{flags}: expected {'success' if ok else 'refusal'}, got exit {rc}: {o.strip()[:100]}")
    if not ok and flags[-1] in ("39-80", "0-60", "60-127"):
        check("cannot play" in o, f"{flags}: refusal does not explain why")

# more songs than the player lists: exactly 96 is fine, 97 gives a warning (and still works)
shutil.rmtree(out, ignore_errors=True)
rc, o = cli(out)
src = next(out.glob("*.ct"))
for i in range(95):
    shutil.copy(src, out / f"copy_{i:03d}.ct")
rc, o = cli(out, "--name", "Last One", mid=root / "tests" / "fixtures" / "single_note.mid")  # 97th song: repeated_notes + 95 copies + this
cat = (out / "catalog.txt").read_text().split("\n")
check(len(cat) - 2 == 97, f"expected 97 songs in catalog.txt, got {len(cat) - 2}")
check(rc == 0 and "only shows the first 96" in o, f"no warning for 97 songs: {o.strip()[:120]}")
(out / "copy_000.ct").unlink()
rc, o = cli(out, "--name", "Last One", mid=root / "tests" / "fixtures" / "single_note.mid")
check(rc == 0 and "Warning" not in o, f"warning with exactly 96 songs: {o.strip()[:120]}")

# file size warning (the function is what the CLI and publisher call)
r = subprocess.run(["node", "-e", "const t=require(%r);console.log(JSON.stringify([t.limitWarnings(1,999999),t.limitWarnings(1,1000001),t.limitWarnings(96,10),t.limitWarnings(97,10)]))" % str(root / "dist" / "text.js")], capture_output=True, text=True)
import json
w = json.loads(r.stdout)
check(w[0] == [] and len(w[1]) == 1 and "may not fit" in w[1][0] and w[2] == [] and len(w[3]) == 1, f"limitWarnings wrong: {w}")

shutil.rmtree(tmp, ignore_errors=True)
for f in fails:
    print("  FAIL:", f)
if fails:
    sys.exit(1)
print("limit checks OK")
