#!/usr/bin/env python3
"""Rule checks on converted fixtures. Usage: check_rules.py <out_dir_name> <buzzers 3|4>. Python stdlib only."""
import json
import sys
import zlib
from pathlib import Path

name = sys.argv[1] if len(sys.argv) > 1 else "out"
K = int(sys.argv[2]) if len(sys.argv) > 2 else 3
out = Path(__file__).parent / name
LOW, HIGH = 40, 126  # what the ESP32 can play
fails = []


def load(stem):
    return json.loads((out / f"{stem}.json").read_text())


def check(cond, msg):
    if not cond:
        fails.append(f"[{name}] {msg}")


def melodic(js):
    return [n for v in js["voices"] for n in v["notes"] if n[3] == 0]


def drums(js):
    return [n for v in js["voices"] for n in v["notes"] if n[3] == 1]


# general rules for every converted file
for f in sorted(out.glob("*.json")):
    js = load(f.stem)
    check(js["report"]["unplaced"] == 0, f"{f.stem}: {js['report']['unplaced']} notes could not be placed")
    for v, voice in enumerate(js["voices"]):
        notes = voice["notes"]
        for s, e, val, is_drum in notes:
            if is_drum:
                check(0 <= val <= 5, f"{f.stem}: bad drum id {val}")
            else:
                check(LOW <= val <= HIGH, f"{f.stem}: buzzer {v + 1} pitch {val} outside {LOW}-{HIGH}")
                check(e > s, f"{f.stem}: buzzer {v + 1} note with no length at {s} ms")
        if K == 3 and v == 3:
            check(all(n[3] == 1 for n in notes), f"{f.stem}: a note on buzzer 4 in a 3-buzzer song")
            continue
        for a, b in zip(notes, notes[1:]):
            check(a[1] <= b[0], f"{f.stem}: buzzer {v + 1} notes overlap at {b[0]} ms")
    if K == 3:
        check(not any(n[3] == 0 for n in js["voices"][3]["notes"]), f"{f.stem}: note on buzzer 4")

# specific fixtures
t = load("tempo_change")
starts = sorted(n[0] for n in melodic(t))
want = [0, 500, 1000, 1500, 2000, 3000, 4000, 5000]
check(len(starts) == len(want) and all(abs(a - b) <= 1 for a, b in zip(starts, want)), f"tempo_change starts {starts} != {want}")

check(not drums(load("tiny_notes")), "tiny_notes: melody was sent to the drums")
check(len(melodic(load("duplicate_notes"))) == 1, "duplicate_notes: identical notes not collapsed")

for v in load("repeated_notes")["voices"]:
    r = [n for n in v["notes"] if n[3] == 0]
    check(all(r[i + 1][0] - r[i][1] >= 5 for i in range(len(r) - 1) if r[i][2] == r[i + 1][2]), "repeated_notes: repeated pitch not re-articulated")

e = melodic(load("extreme_range"))
check(len(e) == 11 and all(55 <= n[2] <= 108 for n in e), "extreme_range: melody not moved into the lead range 60-96 (a note may sit 5 semitones below or 12 above)")

sys.path.insert(0, str(Path(__file__).parent.parent / "tools"))
import verify  # noqa: E402

gap_events = verify.decode(out / "long_gap.bin")["events"]
check(any(ev[2] == verify.CTRL and ev[3] == 1 for ev in gap_events), "long_gap: no NOP event for the long silence")
check(max(b[0] - a[0] for a, b in zip(gap_events, gap_events[1:])) <= 65535, "long_gap: a time step exceeds 65535 ms")

d = load("only_drums")
check(len(drums(d)) == 8 and all(n[2] == 0 for n in drums(d)) and not melodic(d), "only_drums: expected 8 kick hits and no notes")

# the melody of a single-track piano is the top line and the low notes become the bass
p = load("piano_chords")
check(p["report"]["melody"]["kept"] == p["report"]["melody"]["total"], "piano_chords: melody notes were dropped")
check(p["report"]["bass"]["total"] > 0, "piano_chords: no bass split from the piano track")
if K == 4:
    check(p["report"]["inner"]["arpGroups"] == 0, "piano_chords: chords that fit on 4 buzzers were turned into arpeggios")
else:
    check(p["report"]["inner"]["arpGroups"] > 0, "piano_chords: chords did not become arpeggios on 3 buzzers")

# melody stays one line: no octave jumps were added to the tune
for stem in ("piano_chords", "type0_channels", "single_note", "tempo_change", "repeated_notes"):
    r = load(stem)["report"]["melody"]
    check(r["addedLeaps"] == 0 and r["contourMismatches"] == 0, f"{stem}: melody contour changed ({r})")

# catalog.txt must match the files in the folder
cat = (out / "catalog.txt").read_text().split("\n")
check(cat[0] == "CATALOG 2" and cat[-1] == "", "catalog.txt header or final newline wrong")
listed = [l.split("\t") for l in cat[1:-1]]
check(all(len(x) == 5 for x in listed), "catalog.txt line without 5 tab-separated fields")
check(sorted(x[0] for x in listed) == sorted(p.name for p in out.glob("*.ct")), "catalog.txt does not list exactly the .ct files")
for x in listed:
    f = out / x[0]
    data = f.read_bytes()
    hdr = data.decode().split("\n")[0].split(" ", 3)
    check(int(x[1]) == len(data), f"catalog size wrong for {x[0]}")
    check(len(x[2]) == 8 and x[2] == f"{zlib.crc32(data):08x}", f"catalog crc wrong for {x[0]}")
    check(int(x[3]) == int(hdr[1]) and x[4] == hdr[3], f"catalog length or title wrong for {x[0]}")

for x in fails:
    print("  RULE FAIL:", x)
if fails:
    sys.exit(1)
print(f"rule checks OK ({name})")
