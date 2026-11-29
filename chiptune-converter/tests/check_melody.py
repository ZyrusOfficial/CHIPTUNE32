#!/usr/bin/env python3
"""Does the converter find a known melody inside a single-track piano arrangement? (Python stdlib only)

Builds two piano files with a known tune plus accompaniment, converts them, and checks that the notes on the
melody buzzer are exactly the tune (same start time, same note name, one line, no octave jumps added)."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import make_fixtures as mf  # noqa: E402

root = Path(__file__).parent.parent
Q = mf.PPQ
# Ode to Joy, first two phrases, in C major (MIDI notes), quarter notes
TUNE = [64, 64, 65, 67, 67, 65, 64, 62, 60, 60, 62, 64, 64, 62, 62]
DUR = [Q] * 14 + [Q * 2]
fails = []


def build(path, high_ostinato):
    ev = []
    t = 0
    starts = []
    for n, d in zip(TUNE, DUR):
        ev += [(t, "on", 0, n + 12, 90), (t + d - 20, "off", 0, n + 12, 0)]  # melody an octave up: E5...
        starts.append((round(t * 500 / Q), n + 12))
        t += d
    total = t
    # left hand: Alberti bass in eighths (C3 G3 E3 G3 ...), changing with the bar
    bar = 0
    for tick in range(0, total, Q // 2):
        root = [48, 43, 48, 43][(tick // (4 * Q)) % 4]
        pat = [root, root + 7, root + 4, root + 7][(tick // (Q // 2)) % 4]
        ev += [(tick, "on", 0, pat, 60), (tick + Q // 2 - 10, "off", 0, pat, 0)]
    # a chord of two inner notes under the melody on beat 1 of every bar
    for tick in range(0, total, 4 * Q):
        for n in (55, 59):
            ev += [(tick, "on", 0, n, 55), (tick + 3 * Q, "off", 0, n, 0)]
    if high_ostinato:
        # a soft high note once a bar, above the tune
        for tick in range(0, total, 4 * Q):
            ev += [(tick + Q, "on", 0, 96, 40), (tick + 2 * Q, "off", 0, 96, 0)]
    mf.write(path, 0, [mf.track_bytes(ev, tempo_bpm=120, name="Piano")])
    return starts


tmp = Path(tempfile.mkdtemp(prefix="melody-"))
for label, ost in (("plain piano", False), ("piano with a high ostinato note", True)):
    mid = tmp / ("a.mid" if not ost else "b.mid")
    starts = build(mid, ost)
    out = tmp / ("out_a" if not ost else "out_b")
    r = subprocess.run(["node", str(root / "dist" / "cli.js"), str(mid), str(out), "--quiet", "--json"], capture_output=True, text=True)
    if r.returncode != 0:
        fails.append(f"{label}: converter failed: {r.stderr.strip()[:200]}")
        continue
    js = json.loads((out / "a.json" if not ost else out / "b.json").read_text())
    rep = js["report"]["melody"]
    # the melody buzzer = the one that plays the first tune note
    first_t, first_n = starts[0]
    voice = None
    for vi, v in enumerate(js["voices"]):
        if any(abs(n[0] - first_t) <= 2 and n[2] % 12 == first_n % 12 for n in v["notes"]):
            voice = vi
    if voice is None:
        fails.append(f"{label}: no buzzer plays the first tune note")
        continue
    got = [n for n in js["voices"][voice]["notes"] if n[3] == 0]
    hit = 0
    for t0, n0 in starts:
        if any(abs(n[0] - t0) <= 3 and n[2] % 12 == n0 % 12 for n in got):
            hit += 1
    extra = max(0, len(got) - len(starts))
    if hit != len(starts):
        fails.append(f"{label}: only {hit}/{len(starts)} tune notes on the melody buzzer")
    if extra > 1:
        fails.append(f"{label}: {extra} extra notes on the melody buzzer")
    if rep["addedLeaps"] or rep["contourMismatches"]:
        fails.append(f"{label}: melody contour changed {rep}")
    print(f"{label}: {hit}/{len(starts)} tune notes found on buzzer {voice + 1}, {extra} extra")

for f in fails:
    print("  MELODY FAIL:", f)
if fails:
    sys.exit(1)
print("melody checks OK")
