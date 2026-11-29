#!/usr/bin/env python3
"""Independent check of a song file (Python stdlib only).

Usage: python3 tools/verify.py out_dir/song.ct     (text format, the one the ESP32 uses)
       python3 tools/verify.py out_dir/song.bin    (legacy binary format)
Decodes the file with its own code (not the TypeScript encoder), then checks:
  header fields, event count, times never go backward, END is last and matches the
  header length, every silence follows a note start, and the notes rebuilt from the
  events equal the notes in song.json (1 ms tolerance) when that file exists.
For a .ct file that has a .bin next to it, both are decoded and must give identical events.
"""
import json
import struct
import sys
from pathlib import Path

ON, OFF, DRUM, CTRL = 0, 1, 2, 3


def decode(path):
    data = Path(path).read_bytes()
    assert data[:4] == b"CHIP", "bad magic"
    version, voices, flags, count, length_ms = struct.unpack_from("<BBHII", data, 4)
    duty = list(data[16:20])
    assert version == 1 and voices == 4 and flags == 0, "unexpected header"
    assert len(data) == 20 + 4 * count, f"size {len(data)} != 20 + 4*{count}"
    events, t = [], 0
    for i in range(count):
        delta, meta, value = struct.unpack_from("<HBB", data, 20 + 4 * i)
        t += delta
        events.append((t, (meta >> 2) & 3, meta & 3, value, meta >> 4))
    return {"length_ms": length_ms, "duty": duty, "events": events, "size": len(data)}


def decode_text(path):
    """Decode a CT1 text song. Returns the same structure as decode()."""
    raw = Path(path).read_bytes()
    text = raw.decode("utf-8")
    lines = text.split("\n")
    assert lines and lines[-1] == "", "file must end with a newline"
    lines = lines[:-1]
    parts = lines[0].split(" ", 3)
    assert parts[0] == "CT1" and len(parts) == 4, f"bad header: {lines[0]!r}"
    length_ms, count = int(parts[1]), int(parts[2])
    assert len(parts[3].encode()) <= 47 and parts[3] == parts[3].strip() and parts[3], "bad title"
    body = lines[1:]
    assert len(body) == count, f"{len(body)} event lines but header says {count}"
    last_vel = [15, 15, 15, 15]
    last_shape = ["s", "s", "s", "s"]
    events, shapes, t = [], [], 0
    for n, line in enumerate(body, start=2):
        i = 0
        while i < len(line) and line[i].isdigit():
            i += 1
        t += int(line[:i]) if i else 0
        assert i < len(line), f"line {n}: missing code"
        code, rest = line[i], line[i + 1:]
        if code in "ABCF":
            voice = 3 if code == "F" else ord(code) - 65
            main_part, has_tilde, sh = rest.partition("~")
            if has_tilde:
                assert len(sh) == 1 and sh in "sapv", f"line {n}: bad shape"
                last_shape[voice] = sh
            val, _, vel = main_part.partition(".")
            assert val.isdigit() and int(val) <= 127, f"line {n}: bad note"
            if vel:
                assert len(vel) == 1 and vel in "123456789abcdef", f"line {n}: bad velocity"
                last_vel[voice] = int(vel, 16)
            events.append((t, voice, ON, int(val), last_vel[voice]))
            shapes.append(last_shape[voice])
        elif code in "abcf":
            assert rest == "", f"line {n}: silence takes no value"
            events.append((t, 3 if code == "f" else ord(code) - 97, OFF, 0, 0))
            shapes.append("s")
        elif code in "DGHI":
            voice = {"D": 3, "G": 0, "H": 1, "I": 2}[code]
            val, _, vel = rest.partition(".")
            assert val.isdigit() and int(val) <= 5, f"line {n}: bad drum"
            if vel:
                assert len(vel) == 1 and vel in "123456789abcdef", f"line {n}: bad velocity"
                last_vel[voice] = int(vel, 16)
            events.append((t, voice, DRUM, int(val), last_vel[voice]))
            shapes.append("s")
        elif code == "E":
            assert rest == "" and n == len(body) + 1, f"line {n}: E must be last and take no value"
            events.append((t, 0, CTRL, 0, 0))
            shapes.append("s")
        else:
            raise AssertionError(f"line {n}: unknown code {code!r}")
    return {"length_ms": length_ms, "duty": None, "events": events, "shapes": shapes, "size": len(raw)}


def rebuild_notes(events):
    """Turn events back into per-voice notes: [start, end, value]."""
    notes = [[], [], [], []]
    sounding = [None] * 4
    problems = []
    for t, voice, typ, value, vel in events:
        if typ == ON:
            if sounding[voice] is not None and sounding[voice][1] is None:
                sounding[voice][1] = t  # a new note replaces the one still sounding
            sounding[voice] = [t, None, value]
            notes[voice].append(sounding[voice])
        elif typ == OFF:
            if sounding[voice] is None or sounding[voice][1] is not None:
                problems.append(f"OFF with nothing sounding on voice {voice} at {t} ms")
            else:
                sounding[voice][1] = t
        elif typ == DRUM:
            notes[voice].append([t, t, value])
    for v in range(4):
        for n in notes[v]:
            if n[1] is None:
                problems.append(f"note never ends on voice {v} at {n[0]} ms")
    return notes, problems


def main():
    binpath = Path(sys.argv[1])
    is_text = binpath.suffix == ".ct"
    d = decode_text(binpath) if is_text else decode(binpath)
    ev = d["events"]
    problems = []
    twin = binpath.with_suffix(".bin")
    if is_text and twin.exists():
        other = [e for e in decode(twin)["events"] if not (e[2] == CTRL and e[3] == 1)]  # drop NOP
        if other != ev:
            problems.append("text and binary versions decode to different events")
    times = [e[0] for e in ev]
    if times != sorted(times):
        problems.append("times go backward")
    ctrl_end = [i for i, e in enumerate(ev) if e[2] == CTRL and e[3] == 0]
    if len(ctrl_end) != 1 or ctrl_end[0] != len(ev) - 1:
        problems.append("END must appear exactly once, as the last event")
    elif ev[-1][0] != d["length_ms"]:
        problems.append("END time differs from header length")
    notes, p = rebuild_notes(ev)
    problems += p

    jpath = binpath.with_suffix(".json")
    js = json.loads(jpath.read_text()) if jpath.exists() else None
    if js and js["length_ms"] != d["length_ms"]:
        problems.append("json length differs from header length")
    for v in range(4 if js else 0):
        want = js["voices"][v]["notes"]
        got = notes[v]
        if len(want) != len(got):
            problems.append(f"voice {v}: {len(got)} notes in bin, {len(want)} in json")
            continue
        for w, g in zip(want, got):
            end_ok = True if w[3] == 1 else abs(w[1] - g[1]) <= 1
            if abs(w[0] - g[0]) > 1 or not end_ok or w[2] != g[2]:
                problems.append(f"voice {v}: mismatch json {w} vs bin {g}")
                break

    counts = [len(n) for n in notes]
    print(f"{binpath.name}: {d['size']} bytes, {len(ev)} events, {d['length_ms']/1000:.1f} s, notes per voice {counts}")
    if problems:
        print("  FAIL")
        for x in problems[:10]:
            print("   -", x)
        sys.exit(1)
    print("  OK")


if __name__ == "__main__":
    main()
