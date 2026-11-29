#!/usr/bin/env python3
"""Music-theory checks on small songs with a known answer. Python stdlib only.

 1  a known chord progression (C Am F G) is found, from a left hand that only plays single notes
 2  chord notes lie above the bass and under the melody
 3  a busy bass is thinned to the beat, a calm bass is left alone
 4  arpeggio notes are chord tones and the arpeggio goes on for the whole chord
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import make_fixtures as mf  # noqa: E402

root = Path(__file__).parent.parent
Q = mf.PPQ
tmp = Path(tempfile.mkdtemp(prefix="theory-"))
fails = []
PROG = [("C", 48, [0, 4, 7]), ("Am", 45, [0, 3, 7]), ("F", 41, [0, 4, 7]), ("G", 43, [0, 4, 7])]
MELODY = [76, 74, 72, 74, 77, 76, 74, 72, 76, 77, 79, 77, 74, 72, 71, 72]  # four notes a bar, mostly chord tones


def convert(mid, *extra, name="o"):
    out = tmp / name
    r = subprocess.run(["node", str(root / "dist" / "cli.js"), str(mid), str(out), "--quiet", "--json"] + list(extra), capture_output=True, text=True)
    if r.returncode != 0:
        fails.append(f"{mid.name}: converter failed {r.stderr.strip()[:200]}")
        return None
    return json.loads((out / (mid.stem + ".json")).read_text())


def song(path, bass="alberti", chords=False, bars=8):
    ev = []
    for bar in range(bars):
        name, b, iv = PROG[bar % 4]
        t0 = bar * 4 * Q
        for i in range(4):  # melody, quarter notes
            n = MELODY[(bar * 4 + i) % len(MELODY)] + 0
            ev += [(t0 + i * Q, "on", 0, n, 90), (t0 + (i + 1) * Q - 20, "off", 0, n, 0)]
        if bass == "alberti":  # eighth notes: root, fifth, third, fifth
            for k in range(8):
                p = b + [0, iv[2], iv[1], iv[2]][k % 4]
                ev += [(t0 + k * Q // 2, "on", 0, p, 60), (t0 + (k + 1) * Q // 2 - 10, "off", 0, p, 0)]
        elif bass == "busy":  # sixteenth notes
            for k in range(16):
                p = b + [0, 7, 12, 7][k % 4]
                ev += [(t0 + k * Q // 4, "on", 0, p, 60), (t0 + (k + 1) * Q // 4 - 10, "off", 0, p, 0)]
        elif bass == "calm":  # one note per beat
            for k in range(4):
                p = b + (0 if k % 2 == 0 else 7)
                ev += [(t0 + k * Q, "on", 0, p, 60), (t0 + (k + 1) * Q - 20, "off", 0, p, 0)]
        if chords:  # two chord tones under the melody on every beat
            for k in range(4):
                for tone in (iv[1], iv[2]):  # the third and the fifth of this bar's chord, in the octave from G3 up
                    p = 55 + ((b + tone - 55) % 12)
                    ev += [(t0 + k * Q, "on", 0, p, 55), (t0 + (k + 1) * Q - 30, "off", 0, p, 0)]
    mf.write(path, 0, [mf.track_bytes(ev, tempo_bpm=120, name="Piano")])


# 1 + 2: chords from a plain Alberti left hand
song(tmp / "a.mid", "alberti", chords=True)
js = convert(tmp / "a.mid", "--buzzers", "4", name="oa")
if js:
    got = js["report"]["chords"]["first"]
    if got[:4] != ["C", "Am", "F", "G"]:
        fails.append(f"1: chords found {got}, expected C Am F G")
    v = js["report"]["voicing"]
    if v["chordUnderBassPct"] != 0 or v["chordAboveMelodyPct"] > 10:
        fails.append(f"2: chord notes under the bass {v['chordUnderBassPct']}%, above the melody {v['chordAboveMelodyPct']}%")

# 3: busy bass is thinned, calm bass is not
song(tmp / "b.mid", "busy")
js = convert(tmp / "b.mid", name="ob")
if js:
    r = js["report"]
    if r["chords"]["bassThinned"] == 0 or r["voicing"]["bassPerSec"] > 4.2:
        fails.append(f"3: busy bass not thinned: {r['chords']['bassThinned']} thinned, {r['voicing']['bassPerSec']} notes/s")
song(tmp / "c.mid", "calm")
js = convert(tmp / "c.mid", name="oc")
if js and js["report"]["chords"]["bassThinned"] != 0:
    fails.append(f"3: a calm bass was thinned ({js['report']['chords']['bassThinned']} notes)")

# 4: arpeggio notes are chord tones, and they last the whole chord (3 buzzers: melody, bass and one place for the chord)
song(tmp / "d.mid", "calm", chords=True)
js = convert(tmp / "d.mid", "--buzzers", "3", name="od")
if js:
    steps = [(n[0], n[1], n[2]) for vo in js["voices"][:3] for n in vo["notes"] if n[3] == 0 and n[1] - n[0] <= 40]
    if len(steps) < 40:
        fails.append(f"4: only {len(steps)} arpeggio steps found")
    else:
        bad = 0
        covered = [0.0] * 8
        for s, e, p in steps:
            bar = min(7, s // 2000)
            name, b, iv = PROG[bar % 4]
            if (p - b) % 12 not in iv:
                bad += 1
            covered[bar] += (e - s)
        if bad > len(steps) * 0.05:
            fails.append(f"4: {bad} of {len(steps)} arpeggio notes are not tones of the chord")
        # most of every bar is arpeggio; a beat or two may be a plain chord note where bass and melody leave hardly any room between them
        low = [round(c / 2000, 2) for c in covered if c < 900]
        if low:
            fails.append(f"4: the arpeggio does not last the chord (covers {low} of a bar)")

for f in fails:
    print("  THEORY FAIL:", f)
if fails:
    sys.exit(1)
print("theory checks OK")
