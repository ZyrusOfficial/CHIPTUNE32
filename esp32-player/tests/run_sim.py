#!/usr/bin/env python3
"""Builds and runs the simulation of the real sketch against the converter's output."""
import shutil
import subprocess
import sys
import zlib
from pathlib import Path

here = Path(__file__).parent
fw = here.parent
server = Path(sys.argv[1]) if len(sys.argv) > 1 else fw / "sample_songs"
import tempfile  # noqa: E402

tmp = Path(tempfile.gettempdir())
big = tmp / "sim_big"
shutil.rmtree(big, ignore_errors=True)
big.mkdir()
src = (server / "single_note.ct").read_bytes()
lines = ["CATALOG 2"]
for i in range(1, 46):
    name = f"song_{i:02d}.ct"
    data = src.replace(b"single_note", b"x")  # same notes, different file names
    (big / name).write_bytes(data)
    lines.append(f"{name}\t{len(data)}\t{zlib.crc32(data):08x}\t500\tSong {i:02d}")
(big / "catalog.txt").write_text("\n".join(lines) + "\n")

# five songs of 5 seconds or more, so button-navigation tests never hit a song that ends by itself
nav = tmp / "sim_nav"
shutil.rmtree(nav, ignore_errors=True)
nav.mkdir()
lines = ["CATALOG 2"]
for name in ("type0_channels", "test2_multitrack", "piano_chords", "only_drums", "dense_tracks"):
    data = (server / f"{name}.ct").read_bytes()
    (nav / f"{name}.ct").write_bytes(data)
    length = int(data.split(b"\n", 1)[0].split(b" ")[1])
    title = "Type Zero Channels Test Song" if name == "type0_channels" else name  # one title is too long for the screen
    lines.append(f"{name}.ct\t{len(data)}\t{zlib.crc32(data):08x}\t{length}\t{title}")
(nav / "catalog.txt").write_text("\n".join(lines) + "\n")

exe = tmp / "sim_main"
cmd = ["g++", "-std=gnu++11", "-O1", "-g", "-Wall", "-Wextra", "-DARDUINO=10812", "-fsanitize=address,undefined", "-fno-sanitize-recover=undefined",
       f"-I{here / 'sim' / 'include'}", f"-I{fw / 'esp32_player'}", str(here / "sim" / "sim_main.cpp"), "-o", str(exe)]
r = subprocess.run(cmd, capture_output=True, text=True)
if r.returncode != 0:
    print(r.stderr[:6000])
    sys.exit(1)
if r.stderr.strip():
    print(r.stderr[:3000])
r = subprocess.run([str(exe), str(server), str(big), str(nav)], text=True, capture_output=True)
print(r.stdout[-6000:])
if r.stderr.strip():
    print(r.stderr[-3000:])
sys.exit(r.returncode)
