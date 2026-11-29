#!/usr/bin/env python3
"""Engine 3 music-theory, perceptual voice-leading, channel-purity, drum-ducking,
stride/oom-pah separation, OLED title, and real-world corpus regression checks.
Python stdlib only."""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import make_fixtures as mf  # noqa: E402

root = Path(__file__).parent.parent
Q = mf.PPQ
tmp = Path(tempfile.mkdtemp(prefix="engine3-"))
fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


def convert(mid, out_dir, *extra):
    r = subprocess.run(
        ["node", str(root / "dist" / "cli.js"), str(mid), str(out_dir), "--quiet", "--json"] + list(extra),
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        fails.append(f"{mid.name}: converter failed: {r.stderr.strip()[:200]}")
        return None
    jfiles = sorted(out_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    return json.loads(jfiles[0].read_text()) if jfiles else None


# 1. Multi-track section-aware Lead Relay & Bass Relay + 100% stream lock
tr_flute, tr_trombone, tr_pbass, tr_ebass = [], [], [], []
mel_notes = [72, 74, 76, 77, 79, 77, 76, 74]
for bar in range(12):
    t0 = bar * 4 * Q
    # Flute plays bars 0..3 and 8..11; Trombone takes the lead solo in bars 4..7
    target = tr_trombone if 4 <= bar < 8 else tr_flute
    pitch_off = -5 if 4 <= bar < 8 else 0
    for beat in range(4):
        p = mel_notes[(bar * 4 + beat) % len(mel_notes)] + pitch_off
        target += [(t0 + beat * Q, "on", 0 if target is tr_flute else 1, p, 95),
                   (t0 + (beat + 1) * Q - 20, "off", 0 if target is tr_flute else 1, p, 0)]
    # Piano bass covers bars 0..5; Electric bass covers bars 6..11
    b_target = tr_pbass if bar < 6 else tr_ebass
    b_ch = 2 if bar < 6 else 3
    for beat in range(4):
        bp = 48 if beat % 2 == 0 else 43
        b_target += [(t0 + beat * Q, "on", b_ch, bp, 85),
                     (t0 + (beat + 1) * Q - 30, "off", b_ch, bp, 0)]

relay_mid = tmp / "relay.mid"
mf.write(relay_mid, 1, [
    mf.track_bytes(tr_flute, tempo_bpm=120, name="Flute Lead", program=73),
    mf.track_bytes(tr_trombone, name="Trombone Solo", program=57),
    mf.track_bytes(tr_pbass, name="Piano Left", program=0),
    mf.track_bytes(tr_ebass, name="Bass Guitar", program=33),
])
js = convert(relay_mid, tmp / "o_relay", "--buzzers", "4")
if js:
    rep = js["report"]
    check(rep["melody"]["windowCoveragePct"] >= 95, f"1: lead relay coverage {rep['melody']['windowCoveragePct']}% < 95%")
    check(len(rep["melody"]["relayTracks"]) >= 1, f"1: expected trombone relay track, got {rep['melody']['relayTracks']}")
    check(rep["voicing"]["leadBuzzerPct"] == 100, f"1: B1 lead stream lock {rep['voicing']['leadBuzzerPct']}% != 100%")
    check(rep["voicing"]["bassBuzzerPct"] >= 95, f"1: B2 bass stream lock {rep['voicing']['bassBuzzerPct']}% < 95%")
    check(rep["bass"]["kept"] == 48, f"1: expected 48 relayed bass notes, got {rep['bass']['kept']}")

# 2. Rolled Amaj7 Jazz Chord Consolidation -> Simultaneous 4-Part Guide-Tone Voicing (zero 30Hz arp spam)
ev_roll = []
# A2 (45) at +0 ticks, E3 (52) at +12 ticks (~15ms), G#3 (56) at +24 ticks (~29ms), C#4 (61) at +36 ticks (~44ms)
for idx, p in enumerate([45, 52, 56, 61]):
    ev_roll += [(idx * 12, "on", 0, p, 88), (4 * Q - 20, "off", 0, p, 0)]
roll_mid = tmp / "rolled_amaj7.mid"
mf.write(roll_mid, 0, [mf.track_bytes(ev_roll, tempo_bpm=100, name="Grand Piano")])
js = convert(roll_mid, tmp / "o_roll", "--buzzers", "4")
if js:
    rep = js["report"]
    check(rep["inner"]["arpGroups"] == 0, f"2: 4-buzzer rolled Amaj7 triggered {rep['inner']['arpGroups']} arpeggios")
    pcs = {n[2] % 12 for v in js["voices"] for n in v["notes"] if n[3] == 0 and n[0] <= 200 and n[1] >= 1200}
    check(pcs == {9, 4, 8, 1}, f"2: expected all 4 Amaj7 pitch classes {{A,E,G#,C#}}, got {pcs}")
    check(rep["voicing"]["chordUnderBassPct"] == 0 and rep["voicing"]["chordAboveMelodyPct"] == 0,
          f"2: crossed voicing bounds {rep['voicing']}")

# 3. Stride / Ragtime "Oom-Pah" Separation: off-beat staccato LH dyads stay out of Melody & Bass
ev_stride = []
stride_mel = [65, 72, 74, 72, 69, 65, 67, 69]
for beat in range(8):
    t_beat = beat * Q
    mp = stride_mel[beat]
    # Melody note lasts 0.65 of a beat (leaving an eighth-note breath over the off-beat "pah"!)
    ev_stride += [(t_beat, "on", 0, mp, 95), (t_beat + int(0.65 * Q), "off", 0, mp, 0)]
    # Downbeat "oom" bass note D3 (50)
    ev_stride += [(t_beat, "on", 0, 50, 82), (t_beat + Q // 2 - 15, "off", 0, 50, 0)]
    # Off-beat "pah" staccato dyad [A3(57), C4(60)] lasting 80ms (~65 ticks at 100 BPM)
    t_pah = t_beat + Q // 2
    for cp in (57, 60):
        ev_stride += [(t_pah, "on", 0, cp, 72), (t_pah + 65, "off", 0, cp, 0)]
stride_mid = tmp / "stride.mid"
mf.write(stride_mid, 0, [mf.track_bytes(ev_stride, tempo_bpm=100, name="Piano")])
js = convert(stride_mid, tmp / "o_stride", "--buzzers", "4")
if js:
    b1_pitches = [n[2] for n in js["voices"][0]["notes"] if n[3] == 0]
    b2_pitches = [n[2] for n in js["voices"][1]["notes"] if n[3] == 0]
    harm_notes = [n for i in (2, 3) for n in js["voices"][i]["notes"] if n[3] == 0]
    check(all(p >= 65 for p in b1_pitches) and len(b1_pitches) == 8, f"3: stride 'pah' invaded B1 melody: {b1_pitches}")
    check(all(p % 12 == 2 for p in b2_pitches) and len(b2_pitches) == 8, f"3: stride 'pah' invaded B2 bass: {b2_pitches}")
    check(len(harm_notes) >= 12, f"3: expected off-beat 'pah' dyads on B3/B4, got {len(harm_notes)}")

# 4. Transient Drum Ducking on Buzzer 4 (4-part harmony + drums coexist without dropping either!)
tr_harm, tr_drums = [], []
for bar in range(4):
    t0 = bar * 4 * Q
    for p in (48, 55, 60, 64):
        tr_harm += [(t0, "on", 0, p, 88), (t0 + 4 * Q - 20, "off", 0, p, 0)]
    for beat in range(4):
        d_note = 36 if beat % 2 == 0 else 38  # Kick / Snare
        tr_drums += [(t0 + beat * Q, "on", 9, d_note, 100), (t0 + beat * Q + 40, "off", 9, d_note, 0)]
duck_mid = tmp / "duck.mid"
mf.write(duck_mid, 1, [
    mf.track_bytes(tr_harm, tempo_bpm=120, name="Piano"),
    mf.track_bytes(tr_drums, name="Drum Kit"),
])
js = convert(duck_mid, tmp / "o_duck", "--buzzers", "4")
if js:
    rep = js["report"]
    check(rep["drums"]["kept"] == 16, f"4: expected 16 drum hits kept on B4, got {rep['drums']['kept']}")
    check(rep["inner"]["keptAsNotes"] > 0 and rep["drums"]["duckedNotes"] > 0,
          f"4: expected harmony notes ducked around drums, got inner={rep['inner']} drums={rep['drums']}")

# 5. Repeated Vocal Syllable Re-Attack Breath & Anti-Screech Register Placement
ev_rep = []
for i in range(6):
    # Back-to-back zero-gap legato D#5 (75) quarter notes + LH bass octave [D#2(39), D#3(51)] on beat 5 during a vocal rest
    if i == 4:
        ev_rep += [(i * Q, "on", 0, 39, 80), ((i + 1) * Q - 10, "off", 0, 39, 0),
                   (i * Q, "on", 0, 51, 80), ((i + 1) * Q - 10, "off", 0, 51, 0)]
    else:
        ev_rep += [(i * Q, "on", 0, 75, 92), ((i + 1) * Q, "off", 0, 75, 0),
                   (i * Q, "on", 0, 39, 75), ((i + 1) * Q - 20, "off", 0, 39, 0)]
rep_mid = tmp / "syllables.mid.mid"
mf.write(rep_mid, 0, [mf.track_bytes(ev_rep, tempo_bpm=120, name="Vocal Piano")])
out_rep = tmp / "o_rep"
js = convert(rep_mid, out_rep, "--buzzers", "4")
if js:
    check((out_rep / "syllables.ct").exists(), "5: double .mid.mid extension was not stripped cleanly")
    check(js["report"]["melody"]["octaveShift"] == 0, f"5: LH bass octave caused unwanted octave shift {js['report']['melody']['octaveShift']}")
    b1 = [n for n in js["voices"][0]["notes"] if n[3] == 0]
    check(len(b1) == 5 and all(n[2] == 75 for n in b1), f"5: expected 5 clean D#5 vocal notes on B1, got {b1}")
    gaps = [b1[i + 1][0] - b1[i][1] for i in range(3)]
    check(all(g >= 12 for g in gaps), f"5: repeated legato vocal syllables missing articulation breath: gaps={gaps}")

# 6. OLED Title Normalization (fullwidth, diacritics, CJK + ASCII)
r = subprocess.run(
    ["node", "-e", """
      const { cleanTitle } = require('./dist/text');
      console.log(JSON.stringify([
        cleanTitle('Chainsaw Man： Reze ｜ Ushio！'),
        cleanTitle('Café Prelude'),
        cleanTitle('千本桜(Senbonsakura)'),
        cleanTitle('Shannon - Shibetsu (死別)'),
      ]));
    """],
    cwd=str(root),
    capture_output=True,
    text=True,
)
titles = json.loads(r.stdout)
check(titles == [
    "Chainsaw Man: Reze | Ushio!",
    "Cafe Prelude",
    "Senbonsakura",
    "Shannon - Shibetsu",
], f"6: unexpected cleanTitle results: {titles}")

# 7. Real-World Corpus Quality Gate (if ../MIDI exists)
midi_corpus = root.parent / "MIDI"
if midi_corpus.is_dir():
    corpus_out = tmp / "corpus4"
    for mf_path in sorted(midi_corpus.glob("*.mid")):
        cjs = convert(mf_path, corpus_out, "--buzzers", "4")
        if not cjs:
            continue
        rep = cjs["report"]
        v = rep["voicing"]
        check(rep["unplaced"] == 0, f"7 ({mf_path.name}): unplaced={rep['unplaced']}")
        check(rep["melody"]["addedLeaps"] == 0 and rep["melody"]["contourMismatches"] == 0,
              f"7 ({mf_path.name}): melody jumps/mismatches={rep['melody']}")
        check(rep["melody"]["windowCoveragePct"] >= 80,
              f"7 ({mf_path.name}): low melody section coverage {rep['melody']['windowCoveragePct']}%")
        check(v["chordUnderBassPct"] == 0 and v["chordAboveMelodyPct"] <= 2,
              f"7 ({mf_path.name}): voicing bounds violated {v}")
        check(v["leadBuzzerPct"] >= 98 and v["bassBuzzerPct"] >= 95,
              f"7 ({mf_path.name}): stream lock degraded {v}")
    cat_text = (corpus_out / "catalog.txt").read_text(encoding="utf-8")
    check(all(ord(ch) < 128 for ch in cat_text), "7: non-ASCII characters leaked into catalog.txt OLED titles")

def write_midi(path, tracks_spec, bpm=120):
    raw_tracks = []
    for idx, (tname, notes_list, prog) in enumerate(tracks_spec):
        evs = []
        for st, dur, mp, vel, ch in notes_list:
            evs.append((st, "on", ch, mp, vel))
            evs.append((st + dur, "off", ch, mp, 0))
        raw_tracks.append(mf.track_bytes(evs, tempo_bpm=(bpm if idx == 0 else None), name=tname, program=prog))
    mf.write(path, 1, raw_tracks)


# ---- 8. Homorhythmic Harmony-Twin Rejection & Solo Guitar Intro Relay ----
t0_vocal = []
t1_twin = []
t2_guitar_intro = []
t3_bass = []
# 0..4s (ticks 0..3840): Solo low guitar intro riff (midi 48..53) over bass; vocal silent
intro_riff = [48, 50, 52, 53, 52, 50, 48, 50] * 2
for i, mp in enumerate(intro_riff):
    t2_guitar_intro.append((i * 240, 210, mp, 85, 2))
for b in range(16):
    t3_bass.append((b * 480, 420, 36 if b % 2 == 0 else 41, 90, 3))
# 4..8s (ticks 3840..7680): Loud vocal lead (#0, vel=110) + quiet 3rd-below harmony twin (#1, vel=38)
vocal_mel = [67, 69, 71, 72, 71, 69, 67, 64] * 2
for i, mp in enumerate(vocal_mel):
    st = 3840 + i * 240
    t0_vocal.append((st, 220, mp, 110, 0))
    t1_twin.append((st, 180, mp - 3, 38, 1))
write_midi(tmp / "twin_intro.mid", [
    ("Synthesizer", t0_vocal, 90),
    ("8-Bit Square", t1_twin, 80),
    ("Distortion Guitar", t2_guitar_intro, 30),
    ("Bass Guitar", t3_bass, 33),
], bpm=120)
j8 = convert(tmp / "twin_intro.mid", tmp / "o8", "--buzzers", "4")
lead_tr_name = next(t["name"] for t in res_tr) if False else None
check(j8["report"]["melody"]["track"] == 0, f"8: harmony twin stole lead from #0: {j8['report']['melody']}")
check(len(j8["report"]["melody"]["relayTracks"]) >= 1 and j8["report"]["melody"]["kept"] == 32,
      f"8: solo guitar intro not relayed (expected 32 total lead notes): {j8['report']['melody']}")
check(j8["report"]["melody"]["windowCoveragePct"] >= 95, f"8: expected full coverage, got {j8['report']['melody']['windowCoveragePct']}%")

# ---- 9. Konzertmeister Foreground Solo Takeover (Overlapping Piano Handoff) ----
# 0..8s: Track 0 sings dense melody; 8..16s: Track 0 drops to sparse whole-note chords while Track 1 plays dense solo!
p0 = []
p1 = []
pb = []
for i in range(32):
    p0.append((i * 240, 210, 64 + (i % 5) * 2, 95, 0))
for bar in range(4):
    st = 7680 + bar * 1920
    p0.append((st, 1600, 60, 70, 0))
solo_contour = [72, 74, 76, 77, 79, 77, 76, 74, 72, 76, 79, 81, 79, 77, 76, 74,
                72, 71, 69, 71, 72, 74, 76, 79, 77, 76, 74, 72, 71, 74, 72, 72]
for i, mp in enumerate(solo_contour):
    st = 7680 + i * (240 if i % 4 != 3 else 240)
    p1.append((7680 + i * 240, 210 if i % 7 != 6 else 420, mp, 100, 1))
for b in range(32):
    pb.append((b * 480, 420, 45, 90, 2))
write_midi(tmp / "takeover.mid", [("Elec Piano", p0, 4), ("Grand Piano", p1, 0), ("Bass", pb, 33)], bpm=120)
j9 = convert(tmp / "takeover.mid", tmp / "o9", "--buzzers", "4")
check(len(j9["report"]["melody"]["relayTracks"]) >= 1 and j9["report"]["melody"]["kept"] >= 60,
      f"9: overlapping two-piano handoff missed notes: {j9['report']['melody']}")
b1_late = [n for n in j9["voices"][0]["notes"] if n[0] >= 8000]
check(len(b1_late) >= 20, f"9: expected dense solo notes on B1 after 8s, got {len(b1_late)}")

# ---- 10. Key Modulation Tracking & Wide Broken-Chord LH Bloom ----
mod_notes = []
# Bars 0..7 (0..16s, ticks 0..15360): D minor (D2-A2-F3-A3 wide broken LH + D5-F5-A5-G5-F5-E5-D5 melody)
dm_mel = [74, 77, 81, 79, 77, 76, 74, 76]
dm_lh = [38, 45, 53, 45]
for bar in range(8):
    base = bar * 1920
    for s, mp in enumerate(dm_mel):
        mod_notes.append((base + s * 240, 220, mp, 95, 0))
    for s, lp in enumerate(dm_lh * 2):
        mod_notes.append((base + s * 240, 220, lp, 80, 0))
# Bars 8..15 (16..32s, ticks 15360..30720): E minor (+2 semitones!)
for bar in range(8):
    base = 15360 + bar * 1920
    for s, mp in enumerate(dm_mel):
        mod_notes.append((base + s * 240, 220, mp + 2, 95, 0))
    for s, lp in enumerate(dm_lh * 2):
        mod_notes.append((base + s * 240, 220, lp + 2, 80, 0))
write_midi(tmp / "mod_bloom.mid", [("Piano", mod_notes, 0)], bpm=120)
j10 = convert(tmp / "mod_bloom.mid", tmp / "o10", "--buzzers", "4")
check("->" in j10["report"]["key"], f"10: expected modulation arrow in key summary, got {j10['report']['key']!r}")
check(j10["report"]["inner"]["keptAsNotes"] >= 8, f"10: expected broken-chord LH upper tones to bloom onto B3/B4, got {j10['report']['inner']}")

# ---- 11. Hardware Note Shapes (--shapes --vibrato) End-to-End + Firmware C++ Trace ----
shape_notes = [
    (0, 1200, 72, 105, 0),    # long lead note -> ~v vibrato
    (1440, 360, 74, 100, 0),  # downbeat quarter -> ~a accent
    (0, 1200, 48, 95, 1),     # sustained bass -> ~p pluck
    (0, 1200, 64, 85, 2),     # sustained inner chord -> ~p pluck
]
write_midi(tmp / "shapes.mid", [("Lead", [shape_notes[0], shape_notes[1]], 80), ("Bass", [shape_notes[2]], 33), ("Pad", [shape_notes[3]], 0)], bpm=120)
o11 = tmp / "o11"
subprocess.run(["node", str(root / "dist" / "cli.js"), str(tmp / "shapes.mid"), str(o11), "--buzzers", "4", "--shapes", "--vibrato", "--json", "--bin", "--quiet"], check=True)
ct11 = (o11 / "shapes.ct").read_text(encoding="utf-8")
check("~v" in ct11 and "~a" in ct11 and "~p" in ct11, f"11: expected ~v, ~a, ~p shapes in .ct, got:\n{ct11}")
vr11 = subprocess.run([sys.executable, str(root / "tools" / "verify.py"), str(o11 / "shapes.ct"), str(o11 / "shapes.json")], capture_output=True, text=True)
check(vr11.returncode == 0, f"11: verify.py failed on shaped .ct: {vr11.stdout}\n{vr11.stderr}")
fw_chk = root.parent / "esp32-player" / "tests" / "check_firmware.py"
if fw_chk.is_file():
    fwr = subprocess.run([sys.executable, str(fw_chk), str(o11)], capture_output=True, text=True)
    check(fwr.returncode == 0, f"11: C++ firmware trace check failed on shaped .ct: {fwr.stdout}\n{fwr.stderr}")

# ---- 12. Multi-Song Slug Collision Prevention (CJK-only & >24-char Shared Prefixes) ----
o12 = tmp / "o12"
cjk1 = tmp / "夜に駆ける.mid"
cjk2 = tmp / "アイドル.mid"
lp1 = tmp / "Chainsaw Man Reze Arc OST - Track 1.mid"
lp2 = tmp / "Chainsaw Man Reze Arc OST - Track 2.mid"
for p in (cjk1, cjk2, lp1, lp2):
    write_midi(p, [("Lead", [(0, 480, 72, 100, 0), (480, 480, 76, 100, 0)], 80)], bpm=120)
    subprocess.run(["node", str(root / "dist" / "cli.js"), str(p), str(o12), "--buzzers", "4", "--quiet"], check=True)
# Re-converting lp2 must update in place rather than creating a 5th file
subprocess.run(["node", str(root / "dist" / "cli.js"), str(lp2), str(o12), "--buzzers", "4", "--quiet"], check=True)
ct_files_12 = sorted(f.name for f in o12.glob("*.ct"))
check(len(ct_files_12) == 4, f"12: expected 4 distinct .ct songs without collision, got {ct_files_12}")

shutil.rmtree(tmp, ignore_errors=True)
for f in fails:
    print("  FAIL:", f)
if fails:
    sys.exit(1)
print("engine3 checks OK")
