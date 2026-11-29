#!/usr/bin/env python3
"""Problems found in real MIDI files, rebuilt as small general cases. Python stdlib only.

 A  right hand rests: the left-hand notes of that bar must not become melody
 B  the same notes on several tracks (layered instruments, octave copies) are used once
 C  the melody is louder than the chords
 D  the instrument number helps pick the melody (a lead synth over a pad that sits higher)
 E  a patch named "bass" on high notes is not treated as a bass
"""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import make_fixtures as mf  # noqa: E402

root = Path(__file__).parent.parent
Q = mf.PPQ
tmp = Path(tempfile.mkdtemp(prefix="real-"))
fails = []


def convert(mid, *extra, name="o"):
    out = tmp / name
    r = subprocess.run(["node", str(root / "dist" / "cli.js"), str(mid), str(out), "--json"] + list(extra), capture_output=True, text=True)
    if r.returncode != 0:
        fails.append(f"{mid.name}: converter failed {r.stderr.strip()[:200]}")
        return None, ""
    js = json.loads((out / (mid.stem + ".json")).read_text())
    return js, r.stdout


TUNE = [76, 76, 77, 79, 79, 77, 76, 74, 72, 72, 74, 76, 76, 74, 74]


def piano(path, rest_bar=None):
    ev, t = [], 0
    for i, n in enumerate(TUNE):
        bar = t // (4 * Q)
        if rest_bar is None or bar != rest_bar:
            ev += [(t, "on", 0, n, 90), (t + Q - 20, "off", 0, n, 0)]
        t += Q
    for tick in range(0, t, Q // 2):
        pat = [48, 55, 52, 55][(tick // (Q // 2)) % 4]
        ev += [(tick, "on", 0, pat, 60), (tick + Q // 2 - 10, "off", 0, pat, 0)]
    mf.write(path, 0, [mf.track_bytes(ev, tempo_bpm=120, name="Piano")])


# A: bar 2 (ticks 2*4Q..3*4Q) has no right hand
piano(tmp / "a.mid", rest_bar=2)
js, _ = convert(tmp / "a.mid", name="oa")
if js:
    total = js["report"]["melody"]["total"]
    want = len(TUNE) - 4
    if total != want:
        fails.append(f"A: melody has {total} notes, the right hand plays {want}: left-hand notes became melody")

# B: three tracks play the same tune (the second an octave higher), plus a bass
tune = [(n, Q) for n in TUNE]
tracks = [
    mf.track_bytes(mf.notes(tune, 0), tempo_bpm=120, name="Lead", program=80, channel=0),
    mf.track_bytes(mf.notes(tune, 1), name="Copy", program=81, channel=1),
    mf.track_bytes(mf.notes([(n + 12, d) for n, d in tune], 2), name="Octave copy", program=73, channel=2),
    mf.track_bytes(mf.notes([(40 if i % 2 == 0 else 47, Q) for i in range(len(TUNE))], 3), name="Bass", program=33, channel=3),
]
mf.write(tmp / "b.mid", 1, tracks)
js, out = convert(tmp / "b.mid", name="ob")
if js:
    dups = len(re.findall(r"same notes as track", out))
    if dups != 2:
        fails.append(f"B: {dups} duplicate tracks found, expected 2")
    notes = [(vi, n) for vi, v in enumerate(js["voices"]) for n in v["notes"] if n[3] == 0]
    both = 0
    for i, (vi, n) in enumerate(notes):
        for vj, m in notes[i + 1:]:
            if vj != vi and m[2] == n[2] and min(n[1], m[1]) - max(n[0], m[0]) > 30:
                both += 1
                break
    if both:
        fails.append(f"B: {both} notes sound at the same pitch on two buzzers")

# C: the melody is louder than the chords (loudness is the .x after the note number in the song file)
piano(tmp / "c.mid")
_, _ = convert(tmp / "c.mid", name="oc")
vel = {}
loud = []
for ln in (tmp / "oc" / "c.ct").read_text().split("\n")[1:]:
    m = re.match(r"^\d*([A-CF])(\d+)(?:\.([1-9a-f]))?$", ln)
    if m:
        vel[m.group(1)] = int(m.group(3), 16) if m.group(3) else vel.get(m.group(1), 15)
        loud.append(vel[m.group(1)])
if not loud or max(loud) < 12:
    fails.append(f"C: loudest note is {max(loud) if loud else None}, the melody should be near 15")

# D: a lead synth (program 80) below a pad (program 89), neutral names: the lead is the melody
mel = [(n, Q) for n in TUNE]
high = [(n + 14, Q * 2) for n in TUNE[::2]]
mf.write(tmp / "d.mid", 1, [
    mf.track_bytes(mf.notes(high, 0), tempo_bpm=120, name="Track 1", program=89, channel=0),
    mf.track_bytes(mf.notes(mel, 1), name="Track 2", program=80, channel=1),
])
_, out = convert(tmp / "d.mid", name="od")
line = [l for l in out.split("\n") if l.strip().startswith("#1 ")]
if not line or "MELODY" not in line[0]:
    fails.append(f"D: the lead synth was not chosen as melody: {out.strip().splitlines()[2:5]}")

# E: a "synth bass" patch on high notes next to a real melody is not a bass
mf.write(tmp / "e.mid", 1, [
    mf.track_bytes(mf.notes(mel, 0), tempo_bpm=120, name="Voice", program=0, channel=0),
    mf.track_bytes(mf.notes([(n + 12, Q) for n in TUNE], 1), name="Sparkle", program=38, channel=1),
])
_, out = convert(tmp / "e.mid", name="oe")
line = [l for l in out.split("\n") if l.strip().startswith("#1 ")]
if not line or "BASS" in line[0]:
    fails.append("E: a bass patch on high notes was treated as a bass")

for f in fails:
    print("  REAL-WORLD FAIL:", f)
if fails:
    sys.exit(1)
print("real-world checks OK")
