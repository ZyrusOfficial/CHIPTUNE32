#!/usr/bin/env python3
"""Plays every converter output (.ct) through the firmware's C++ decoder and player and compares
each sound command with an independent Python reading of the same file. Python stdlib only."""
import subprocess
import sys
from pathlib import Path

here = Path(__file__).parent
sys.path.insert(0, str(here))
import verify  # noqa: E402  (a copy of the converter's independent decoder)

outdirs = [Path(a) for a in sys.argv[1:]] or [here.parent / "sample_songs", here.parent / "sample_songs_v2_3buzzer", here.parent / "sample_songs_v2_4buzzer"]
import tempfile  # noqa: E402

exe = Path(tempfile.gettempdir()) / "trace_ct"
subprocess.run(["g++", "-std=c++11", "-O1", "-Wall", "-Wextra", "-Werror", str(here / "host" / "trace.cpp"), "-o", str(exe)], check=True)

BASE_DUTY = [500, 500, 500, 500]
# loudness 1-15 -> pulse width (1/1000), same table as player_core.h (round(asin(0.25 + 0.75 * (v - 1) / 14) / pi * 1000))
import math
PW = [round(math.asin(0.25 + 0.75 * (max(v, 1) - 1) / 14) / math.pi * 1000) for v in range(16)]
DRUMS = [(70, 260, 90, 0, 500), (90, 1800, 4500, 2, 450), (30, 4000, 7000, 1, 300), (110, 330, 180, 0, 450), (260, 3000, 7000, 1, 350), (40, 1200, 1200, 0, 400)]
fails = []
files = sorted(f for d in outdirs for f in d.glob("*.ct"))
for f in files:
    d = verify.decode_text(f)
    ev = d["events"]
    r = subprocess.run([str(exe), str(f)], capture_output=True, text=True)
    lines = r.stdout.strip().split("\n")
    if r.returncode != 0 or not lines[-1].startswith("END"):
        fails.append(f"{f.name}: player failed: {lines[-3:]}")
        continue
    end = lines[-1].split()
    end_tick, stalls, fed, count = int(end[1]), int(end[2]), int(end[3]), int(end[4])
    if stalls != 0 or fed != count or end_tick != d["length_ms"]:
        fails.append(f"{f.name}: END tick {end_tick} stalls {stalls} fed {fed}/{count} (length {d['length_ms']})")
    calls = []
    for ln in lines[:-1]:
        p = ln.split()
        if int(p[1]) >= 0:
            calls.append(p)
    # drum windows: a drum borrows its buzzer for the drum's length; sound commands inside are drum frames
    drum_len = [70, 90, 30, 110, 260, 40]
    dr = [(t0, voice, value) for t0, voice, typ, value, vel in ev if typ == verify.DRUM]
    # a drum ends at its length, or when the next drum hit begins (the player has one drum at a time)
    windows = [(t0, min(t0 + drum_len[value], dr[i + 1][0] if i + 1 < len(dr) else 1 << 60), voice) for i, (t0, voice, value) in enumerate(dr)]
    drum_voices = {voice for _, voice, _ in dr}
    # expected note commands on all four buzzers, in order (supports ~s, ~a, ~p, ~v hardware note shapes!)
    shapes = d.get("shapes", ["s"] * len(ev))
    vib_permil = [3, 6, 8, 4, -3, -6, -8, -4]
    raw_exp = []
    # Find end time of each ON event (next ON/OFF/DRUM on same voice, or END)
    for idx, (t, voice, typ, value, vel) in enumerate(ev):
        if typ == verify.ON:
            sh = shapes[idx]
            hz = int(440.0 * 2 ** ((value - 69) / 12) + 0.5)
            end_t = d["length_ms"]
            for t2, v2, typ2, _, _ in ev[idx + 1:]:
                if v2 == voice and typ2 in (verify.ON, verify.OFF, verify.DRUM):
                    end_t = t2
                    break
            v0 = min(15, vel + 2) if sh == "a" else vel
            raw_exp.append((t, 0, idx, ("T", t, voice, hz, BASE_DUTY[voice] * PW[v0] // 500)))
            if sh == "a" and v0 != vel and t + 32 < end_t:
                raw_exp.append((t + 32, 1, voice, ("T", t + 32, voice, hz, BASE_DUTY[voice] * PW[vel] // 500)))
            elif sh == "p":
                cur_v = v0
                for off_ms, sub in ((48, 2), (160, 4), (352, 6)):
                    if t + off_ms >= end_t:
                        break
                    nv = vel - sub if vel > sub + 1 else (1 if vel > 1 else vel)
                    if nv != cur_v:
                        cur_v = nv
                        raw_exp.append((t + off_ms, 1, voice, ("T", t + off_ms, voice, hz, BASE_DUTY[voice] * PW[nv] // 500)))
            elif sh == "v":
                age = 192
                while t + age < end_t:
                    ph = ((age - 192) >> 4) & 7
                    vhz = hz + int(hz * vib_permil[ph] / 1000)
                    raw_exp.append((t + age, 1, voice, ("T", t + age, voice, vhz, BASE_DUTY[voice] * PW[vel] // 500)))
                    age += 16
        elif typ == verify.OFF:
            raw_exp.append((t, 0, idx, ("S", t, voice, 0, 0)))
    raw_exp.sort(key=lambda x: (x[0], x[1], x[2]))
    exp = [x[3] for x in raw_exp]
    for v in range(4):  # the END event silences every buzzer
        exp.append(("S", d["length_ms"], v, 0, 0))
    exp_keys = {(e[1], e[2]) for e in exp if e[0] == "S"}  # silences the song itself asks for

    def is_drum_call(p):
        t0, v0 = int(p[1]), int(p[2])
        if p[0] == "S" and t0 == d["length_ms"]:
            return False  # the END silences every buzzer, even in the middle of a drum
        for ws, we, wv in windows:
            if wv == v0 and ws <= t0 < we:
                if p[0] == "S" and t0 == ws:
                    continue  # the silence of the note that ended right where the drum begins
                return True
            # the silence when the drum ends, unless a note takes the buzzer at that moment
            if wv == v0 and t0 == we and p[0] == "S" and (t0, v0) not in exp_keys:
                return True
        return False

    got = []
    for p in calls:
        if is_drum_call(p):
            continue
        got.append(("T", int(p[1]), int(p[2]), int(p[3]), int(p[4])) if p[0] == "T" else ("S", int(p[1]), int(p[2]), 0, 0))
    ok = len(got) == len(exp)
    if ok:
        for g, e in zip(got, exp):
            if g[0] != e[0] or g[1] != e[1] or g[2] != e[2] or abs(g[3] - e[3]) > 1 or g[4] != e[4]:
                ok = False
                fails.append(f"{f.name}: first difference got {g} expected {e}")
                break
    else:
        fails.append(f"{f.name}: {len(got)} note commands, expected {len(exp)}")
    # drums: every hit starts a sound at its own millisecond with the right loudness, on the buzzer the song names
    for t, voice, typ, value, vel in ev:
        if typ != verify.DRUM:
            continue
        dur, f0, f1, noise, d0 = DRUMS[value]
        first = [p for p in calls if p[0] == "T" and int(p[1]) == t and int(p[2]) == voice]
        if not first:
            fails.append(f"{f.name}: drum at {t} ms produced no sound on buzzer {voice + 1}")
            break
        lo, hi = min(f0, f1), max(f0, f1)
        if not (lo <= int(first[0][3]) <= hi) or int(first[0][4]) != d0 * PW[vel] // 500:
            fails.append(f"{f.name}: drum at {t} ms wrong first frame {first[0]}")
            break
    n_drum_calls = sum(1 for p in calls if is_drum_call(p))
    for v in range(4):
        vc = [p for p in calls if int(p[2]) == v]
        if vc and vc[-1][0] != "S":
            fails.append(f"{f.name}: buzzer {v + 1} not silent at the end")
    # nothing may happen after the song ends
    if calls and int(calls[-1][1]) > d["length_ms"]:
        fails.append(f"{f.name}: sound commands after END")
    # late data: slow feeding must keep the same order of melodic commands
    r2 = subprocess.run([str(exe), str(f), "--starve"], capture_output=True, text=True)
    l2 = r2.stdout.strip().split("\n")
    if r2.returncode != 0 or not l2[-1].startswith("END"):
        fails.append(f"{f.name}: starved run failed: {l2[-2:]}")
    else:
        # with slow feeding drum frames run on wall-clock time, so only buzzers that never play a drum are compared
        seq = [(p[0], p[2]) for p in (ln.split() for ln in l2[:-1]) if int(p[1]) >= 0 and int(p[2]) not in drum_voices]
        want = [(e[0], str(e[2])) for e in exp if e[2] not in drum_voices]
        if seq != want:
            fails.append(f"{f.name}: starved run changed the order of commands")
    print(f"{f.name}: {len(ev)} events -> {len(got)} note commands, {n_drum_calls} drum frames, stalls (slow feed) {l2[-1].split()[2] if l2[-1].startswith('END') else '?'}")

for x in fails:
    print("  FAIL:", x)
if fails or not files:
    sys.exit(1)
print("firmware playback matches the converter output")
