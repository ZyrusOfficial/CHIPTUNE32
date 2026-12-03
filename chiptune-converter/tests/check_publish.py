#!/usr/bin/env python3
"""Tests publish.js end to end with a fake Wrangler and a local web server standing in for Cloudflare Pages."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parent.parent
fx = root / "tests" / "fixtures"
tmp = Path(tempfile.mkdtemp(prefix="pubtest-"))
site, out, log, cfgp = tmp / "site", tmp / "out", tmp / "wrangler.log", tmp / "config.json"
site.mkdir()


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(site)))
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{port}/"
fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


def env(mode="ok", **extra):
    e = dict(os.environ)
    e.update(CHIPTUNE_PUBLISH_CONFIG=str(cfgp), CHIPTUNE_WRANGLER=f"node {root / 'tests' / 'fake_wrangler.js'}",
             FAKE_SITE=str(site), FAKE_LOG=str(log), FAKE_MODE=mode, CHIPTUNE_VERIFY_DELAY_MS="300", CHIPTUNE_VERIFY_TRIES="12")
    e.update(extra)
    return e


def node(args, mode="ok", **extra):
    r = subprocess.run(["node", str(root / "dist" / "publish.js")] + args, capture_output=True, text=True, env=env(mode, **extra))
    return r.returncode, r.stdout + r.stderr


def convert(name, *flags, publish=False, mode="ok"):
    args = ["node", str(root / "dist" / "cli.js"), str(fx / name), str(out), "--quiet"] + list(flags) + (["--publish"] if publish else [])
    r = subprocess.run(args, capture_output=True, text=True, env=env(mode))
    return r.returncode, r.stdout + r.stderr


def calls():
    return log.read_text().strip().split("\n") if log.exists() and log.read_text().strip() else []


def site_files():
    return sorted(p.name for p in site.iterdir())


# ---- setup
rc, o = node(["--setup", "Bad Name"])
check(rc == 1 and "lowercase" in o, "setup accepts an invalid project name")
rc, o = node(["--setup", "demo-songs", "--url", "ftp://x"])
check(rc == 1, "setup accepts a non-http address")
rc, o = node(["--setup", "demo-songs", "--url", BASE], mode="create-fail")
check(rc == 1 and not cfgp.exists() and "log in" in o, "failed project creation must not save a config")
rc, o = node(["--setup", "demo-songs", "--url", BASE])
cfg = json.loads(cfgp.read_text()) if cfgp.exists() else {}
check(rc == 0 and cfg.get("project") == "demo-songs" and cfg.get("baseUrl") == BASE and cfg.get("branch") == "main", f"setup did not save the config: {o}")
check("BASE_URL" in o, "setup does not tell the user what to put in secrets.h")
n_before = len(calls())
rc, o = node(["--setup", "demo-songs", "--existing", "--url", BASE.rstrip("/")])
check(rc == 0 and len(calls()) == n_before and json.loads(cfgp.read_text())["baseUrl"] == BASE, "--existing must not call wrangler and must add the trailing slash")

# ---- no config / empty folder
cfgp.rename(tmp / "config.bak")
rc, o = node([str(out)])
check(rc == 1 and "--setup" in o, "missing config gives no hint")
(tmp / "config.bak").rename(cfgp)
rc, o = node([str(out)])
check(rc == 1 and "catalog.txt" in o, "missing catalog gives no hint")

# ---- first publish; .json and .bin copies must not go online
for f in ("single_note.mid", "piano_chords.mid", "type0_channels.mid"):
    rc, o = convert(f, "--json", "--bin")
    check(rc == 0, f"convert {f} failed: {o}")
n_before = len(calls())
rc, o = node([str(out), "--dry-run"])
check(rc == 0 and "would upload catalog.txt" in o and "would upload piano_chords.ct" in o and len(calls()) == n_before and not site_files(), "dry run uploaded or listed wrongly")
check(".json" not in o and ".bin" not in o, "dry run lists .json/.bin files")
rc, o = node([str(out)])
check(rc == 0 and "match" in o and BASE in o, f"first publish failed: {o}")
check(
    site_files()
    == [
        "catalog.txt",
        "index.html",
        "piano_chords.ct",
        "piano_chords.mid",
        "single_note.ct",
        "single_note.mid",
        "studio.manifest",
        "type0_channels.ct",
        "type0_channels.mid",
    ],
    f"wrong files online: {site_files()}",
)
last = calls()[-1]
check("pages deploy" in last and "--project-name demo-songs" in last and "--branch main" in last, f"wrong wrangler call: {last}")
check((site / "catalog.txt").read_bytes() == (out / "catalog.txt").read_bytes(), "online catalog differs")

# ---- pull onto a brand-new empty folder ("second device") downloads catalog.txt, .ct, and editable .mid files
out_second = tmp / "out_second"
rc, o = node([str(out_second), "--pull"])
check(rc == 0 and (out_second / "catalog.txt").exists(), f"--pull failed: {o}")
check((out_second / "piano_chords.ct").read_bytes() == (out / "piano_chords.ct").read_bytes(), "pulled .ct differs")
check((out_second / "piano_chords.mid").read_bytes() == (fx / "piano_chords.mid").read_bytes(), "pulled editable .mid differs")

# ---- convert --publish does everything in one go; adding a song updates the catalog online
rc, o = convert("repeated_notes.mid", publish=True)
check(rc == 0 and "match" in o, f"convert --publish failed: {o}")
check("repeated_notes.ct" in site_files() and "repeated_notes.ct" in (site / "catalog.txt").read_text(), "new song not online")
order = [l.split("\t")[0] for l in (site / "catalog.txt").read_text().split("\n")[1:-1]]
check(order == ["single_note.ct", "piano_chords.ct", "type0_channels.ct", "repeated_notes.ct"], f"songs moved position: {order}")

# ---- a deleted song disappears online
(out / "single_note.ct").unlink()
rc, o = convert("long_gap.mid", publish=True)
check(rc == 0 and "single_note.ct" not in site_files() and "long_gap.ct" in site_files(), f"deleted song still online: {site_files()}")

# ---- refuses to upload a local song that no longer matches the catalog
n_before = len(calls())
p = out / "piano_chords.ct"
data = bytearray(p.read_bytes())
i = len(data) // 2
while not (48 <= data[i] <= 57):
    i += 1
data[i] = 56 if data[i] == 55 else 55
p.write_bytes(bytes(data))
rc, o = node([str(out)])
check(rc == 1 and "does not match" in o and len(calls()) == n_before, f"damaged local file was uploaded: {o}")
convert("piano_chords.mid")  # rebuild it

# ---- failure modes
rc, o = node([str(out)], mode="fail")
check(rc == 1 and "log in" in o, "wrangler failure not reported")
rc, o = node([str(out)], mode="partial")
check(rc == 2 and "not online" in o, f"partial upload not detected: {o}")
rc, o = node([str(out)], mode="corrupt")
check(rc == 2 and "differs" in o, f"corrupt upload not detected: {o}")
convert("empty.mid")  # catalog changes, so a stale online catalog is detectable
rc, o = node([str(out)], mode="stale")
check(rc == 2 and "not the new one" in o, f"stale catalog not detected: {o}")
rc, o = node([str(out)], mode="slow")  # site updates 2.5 s after wrangler returns: the check must wait and succeed
check(rc == 0 and "waiting for the site" in o, f"slow update not handled: {o}")
rc, o = node([str(out)], mode="ok", CHIPTUNE_VERIFY_TRIES="2")
check(rc == 0, "publish after recovery failed")
# wrong address
cfg = json.loads(cfgp.read_text())
cfg["baseUrl"] = "http://127.0.0.1:1/"
cfgp.write_text(json.dumps(cfg))
rc, o = node([str(out)], CHIPTUNE_VERIFY_TRIES="2")
check(rc == 2 and "cannot reach" in o and "--existing" in o, f"wrong address gives no hint: {o}")
rc, o = node([str(out), "--no-verify"])
check(rc == 0 and "check skipped" in o, "--no-verify not honoured")

# ---- Windows quoting of arguments (checked as text, this machine is not Windows)
r = subprocess.run(["node", "-e", """
const { quoteArg } = require(%s);
console.log(JSON.stringify([quoteArg('C:\\\\Users\\\\Me\\\\My Music\\\\x', true), quoteArg('--branch', true), quoteArg('a"b', true), quoteArg('a b', false), quoteArg('--commit-dirty=true', true)]));
""" % json.dumps(str(root / "dist" / "publish.js"))], capture_output=True, text=True)
q = json.loads(r.stdout)
check(q[0] == '"C:\\Users\\Me\\My Music\\x"' and q[1] == "--branch" and q[2] == '"a\\"b"' and q[3] == "a b" and q[4] == "--commit-dirty=true", f"quoting wrong: {q}")

srv.shutdown()
shutil.rmtree(tmp, ignore_errors=True)
for f in fails:
    print("  FAIL:", f)
if fails:
    sys.exit(1)
print("publish checks OK")
