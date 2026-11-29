#!/usr/bin/env python3
"""A loudness table (--response) moves the melody to where the buzzers are loud. Python stdlib only."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import make_fixtures as mf  # noqa: E402

root = Path(__file__).parent.parent
Q = mf.PPQ
tmp = Path(tempfile.mkdtemp(prefix="resp-"))
tune = [85, 87, 89, 91, 89, 87, 85, 87]
mf.write(tmp / "high.mid", 0, [mf.track_bytes(mf.notes([(n, Q) for n in tune], 0), tempo_bpm=120, name="Melody")])
table = {"notes": {str(m): (1.0 if 60 <= m <= 83 else 0.0) for m in range(50, 100)}}
(tmp / "resp.json").write_text(json.dumps(table))


def shift(extra):
    out = tmp / ("o" + str(len(extra)))
    r = subprocess.run(["node", str(root / "dist" / "cli.js"), str(tmp / "high.mid"), str(out), "--quiet", "--json"] + extra, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return json.loads((out / "high.json").read_text())["report"]["melody"]["octaveShift"]


plain = shift([])
loud = shift(["--response", str(tmp / "resp.json")])
if plain != 0 or loud != -12:
    print(f"  RESPONSE FAIL: shift without table {plain}, with table {loud} (wanted 0 and -12)")
    sys.exit(1)
print("response table check OK")
