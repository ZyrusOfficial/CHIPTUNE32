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

shutil.rmtree(tmp, ignore_errors=True)
for f in fails:
    print("  FAIL:", f)
if fails:
    sys.exit(1)
print("engine3 checks OK")
