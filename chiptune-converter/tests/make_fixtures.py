#!/usr/bin/env python3
"""Writes small edge-case MIDI files into tests/fixtures/ (Python stdlib only)."""
import struct
import sys
from pathlib import Path

PPQ = 480


def vlq(n):
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(out))


def track_bytes(events, tempo_bpm=None, name=None, tempo_changes=(), program=None, channel=0):
    """events: list of (tick, kind, channel, note, velocity) kind 'on' or 'off'."""
    ev = []
    if name:
        ev.append((0, 0, b"\xff\x03" + vlq(len(name)) + name.encode()))
    if tempo_bpm:
        us = int(60_000_000 / tempo_bpm)
        ev.append((0, 0, b"\xff\x51\x03" + us.to_bytes(3, "big")))
    if program is not None:
        ev.append((0, 0, bytes([0xC0 | channel, program])))
    for tick, bpm in tempo_changes:
        ev.append((tick, 0, b"\xff\x51\x03" + int(60_000_000 / bpm).to_bytes(3, "big")))
    for tick, kind, ch, note, vel in events:
        status = (0x90 if kind == "on" else 0x80) | ch
        ev.append((tick, 0 if kind == "off" else 1, bytes([status, note, vel if kind == "on" else 0])))
    ev.sort(key=lambda e: (e[0], e[1]))
    body, last = b"", 0
    for tick, _, data in ev:
        body += vlq(tick - last) + data
        last = tick
    body += vlq(0) + b"\xff\x2f\x00"
    return b"MTrk" + struct.pack(">I", len(body)) + body


def write(path, fmt, tracks):
    data = b"MThd" + struct.pack(">IHHH", 6, fmt, len(tracks), PPQ) + b"".join(tracks)
    Path(path).write_bytes(data)


def notes(seq, ch, start_tick=0, vel=90):
    """seq: list of (note, ticks_long). Notes are back to back."""
    out, t = [], start_tick
    for n, d in seq:
        out.append((t, "on", ch, n, vel))
        out.append((t + d, "off", ch, n, 0))
        t += d
    return out


def main():
    out = Path(__file__).parent / "fixtures"
    out.mkdir(exist_ok=True)
    s16 = PPQ // 4  # sixteenth note in ticks

    # 1. Format 0: everything in ONE track on different channels
    melody = notes([(60 + i, s16) for i in (0, 2, 4, 5, 7, 9, 11, 12)] * 4, 0)
    bass = notes([(36, PPQ), (43, PPQ), (36, PPQ), (41, PPQ)] * 4, 1)
    drums = []
    for beat in range(16):
        t = beat * PPQ
        drums += [(t, "on", 9, 36, 110), (t + 60, "off", 9, 36, 0)]
        drums += [(t, "on", 9, 42, 70), (t + 60, "off", 9, 42, 0)]  # hat together with kick
        if beat % 2 == 1:
            drums += [(t, "on", 9, 38, 100), (t + 60, "off", 9, 38, 0)]
    write(out / "type0_channels.mid", 0, [track_bytes(melody + bass + drums, 120)])

    # 2. Single piano track: chords underneath a melody, all in one track and channel
    ev = []
    for bar in range(8):
        root = [48, 53, 55, 48][bar % 4]
        t0 = bar * 4 * PPQ
        for n in (root, root + 4, root + 7):
            ev += [(t0, "on", 0, n, 70), (t0 + 4 * PPQ - 10, "off", 0, n, 0)]
        ev += notes([(72 + (i * 2) % 7, PPQ) for i in range(4)], 0, t0, 100)
    write(out / "piano_chords.mid", 1, [track_bytes(ev, 100, "Piano")])

    # 3. Long silence (more than 65.5 s) between two notes
    ev = notes([(60, PPQ)], 0) + notes([(64, PPQ)], 0, 90 * PPQ)
    write(out / "long_gap.mid", 1, [track_bytes(ev, 60, "Lead")])

    # 4. Same pitch six times, notes touching each other
    ev = notes([(67, PPQ // 2)] * 6, 0)
    write(out / "repeated_notes.mid", 1, [track_bytes(ev, 120, "Repeats")])

    # 5. Many tracks: 5 melodic, bass, drums (more than the 4 voices can hold)
    tracks = []
    for i in range(5):
        seq = [(60 + i * 3 + (j * (i + 2)) % 9, PPQ // 2) for j in range(24)]
        tracks.append(track_bytes(notes(seq, i, 0, 80 + i * 5), 130 if i == 0 else None, f"Melody {i}"))
    tracks.append(track_bytes(notes([(36, PPQ), (40, PPQ)] * 6, 6), None, "Bass"))
    d = []
    for beat in range(24):
        d += [(beat * PPQ // 2, "on", 9, 42, 80), (beat * PPQ // 2 + 40, "off", 9, 42, 0)]
    tracks.append(track_bytes(d, None, "Drums"))
    write(out / "dense_tracks.mid", 1, tracks)

    # 6. Tempo change: 120 BPM, then 60 BPM from beat 4 (checked by tests/check_timing.py)
    ev = notes([(60, PPQ)] * 8, 0)
    write(out / "tempo_change.mid", 1, [track_bytes(ev, 120, "Tempo", tempo_changes=[(4 * PPQ, 60)])])

    # 7. Edge cases that must not crash
    write(out / "empty.mid", 1, [track_bytes([], 120, "Nothing")])
    write(out / "single_note.mid", 1, [track_bytes(notes([(69, PPQ)], 0), 120, "One")])
    dup = notes([(60, PPQ)], 0) + notes([(60, PPQ)], 0)  # identical notes at the same moment
    write(out / "duplicate_notes.mid", 1, [track_bytes(dup, 120, "Dup")])
    wide = notes([(n, PPQ // 2) for n in (12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 127)], 0)
    write(out / "extreme_range.mid", 1, [track_bytes(wide, 120, "Range")])
    tiny = notes([(60 + (i % 5), 10) for i in range(40)], 0)  # 10 tick notes = about 10 ms
    write(out / "tiny_notes.mid", 1, [track_bytes(tiny, 120, "Tiny")])
    only_drums = []
    for b in range(8):
        only_drums += [(b * PPQ, "on", 9, 36, 100), (b * PPQ + 30, "off", 9, 36, 0)]
    write(out / "only_drums.mid", 1, [track_bytes(only_drums, 120, "Drums")])
    print("wrote", len(list(out.glob("*.mid"))), "files to", out)


if __name__ == "__main__":
    sys.exit(main())
