#!/usr/bin/env python3
"""Convert every MIDI file in midi_examples/ (four-buzzer mode) and print the measurements used in HANDOFF.md. Python stdlib only.

Usage: python3 tools/measure_examples.py [--buzzers 3|4] [extra converter options...]
Example: python3 tools/measure_examples.py --no-chords      (compare with the chord work switched off)"""
import glob
import json
import os
import subprocess
import sys
import tempfile

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
extra = sys.argv[1:]
if "--buzzers" not in extra:
    extra = ["--buzzers", "4"] + extra
out = tempfile.mkdtemp(prefix="measure-")
files = sorted(glob.glob(os.path.join(root, "midi_examples", "*.mid")))
if not files:
    sys.exit("no files in midi_examples/")
print("file  melody  jumps  under-bass  above-melody  bass/s  chords  arp-chords  bass-thinned  buzzers busy %")
for f in files:
    r = subprocess.run(["node", os.path.join(root, "dist", "cli.js"), f, out, "--quiet", "--json"] + extra, capture_output=True, text=True)
    if r.returncode != 0:
        print(os.path.basename(f)[:2], "FAILED:", r.stderr.strip()[:120])
        continue
    stem = os.path.basename(f).rsplit(".", 1)[0]
    slug = "".join(c if c.isalnum() else "_" for c in stem.lower()).strip("_")
    # the converter names the song after the file: find the json it just wrote
    js = None
    for cand in glob.glob(os.path.join(out, "*.json")):
        if os.path.getmtime(cand) >= os.path.getmtime(f) and (js is None or os.path.getmtime(cand) > os.path.getmtime(js)):
            js = cand
    rep = json.load(open(js))["report"]
    m, v, c = rep["melody"], rep["voicing"], rep["chords"]
    print(f"{os.path.basename(f)[:2]:>4}  {m['kept']:>6}  {m['addedLeaps']:>5}  {v['chordUnderBassPct']:>9}%  {v['chordAboveMelodyPct']:>11}%  {v['bassPerSec']:>6}  {c['spans']:>6}  {rep['inner']['arpGroups']:>10}  {c['bassThinned']:>12}  {rep['busyPercent']}")
