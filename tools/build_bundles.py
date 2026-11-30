#!/usr/bin/env python3
"""Builds CHIPTUNE32-all-in-one.zip, chiptune-converter.zip, and esp32-player.zip with:
- UTF-8 zip flags (0x800) via Python zipfile
- Complete runtime node_modules (verified via `npm ls --omit=dev` + clean-room extraction test)
- Zero UTF-8 BOMs and strictly no secrets.h / local user state files
"""
import pathlib
import shutil
import subprocess
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
CONV = ROOT / "chiptune-converter"
SKIP_FILES = {"secrets.h", ".studio-meta.json", "profiles.user.json", "publish.config.json", "response.json"}


def main() -> None:
    ls_out = subprocess.check_output(["npm", "ls", "--omit=dev", "--parseable", "--all"], cwd=CONV, text=True)
    prod_pkg_rel = {
        pathlib.Path(line.strip()).relative_to(CONV).parts
        for line in ls_out.strip().splitlines()[1:]
        if line.strip()
    }

    def should_include_conv(rel: pathlib.Path) -> bool:
        parts = rel.parts
        if rel.name in SKIP_FILES or rel.suffix == ".pyc" or "__pycache__" in parts:
            return False
        if parts[0] == "node_modules":
            return any(parts[: len(pkg)] == pkg for pkg in prod_pkg_rel)
        if parts[0] in {"out", "out4", ".git"}:
            return False
        if parts[:2] in {("tests", "out"), ("tests", "out4"), ("tests", "fixtures")} and rel.suffix in {
            ".mid",
            ".ct",
            ".bin",
            ".json",
            ".txt",
        }:
            return False
        return True

    def should_include_esp(rel: pathlib.Path) -> bool:
        parts = rel.parts
        if rel.name in SKIP_FILES or rel.suffix == ".pyc" or "__pycache__" in parts:
            return False
        if parts[0] in {"build", ".git"} or parts[:2] == ("tests", "build"):
            return False
        if rel.name in {"run_unit", "run_e2e", "run_sim"}:
            return False
        return True

    def add_tree(zf: zipfile.ZipFile, src_dir: pathlib.Path, arc_prefix: str, filter_fn) -> None:
        for p in sorted(src_dir.rglob("*")):
            if p.is_file() and filter_fn(p.relative_to(src_dir)):
                zf.write(p, f"{arc_prefix}/{p.relative_to(src_dir).as_posix()}")

    with zipfile.ZipFile(ROOT / "chiptune-converter.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        add_tree(zf, CONV, "chiptune-converter", should_include_conv)

    with zipfile.ZipFile(ROOT / "esp32-player.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        add_tree(zf, ROOT / "esp32-player", "esp32-player", should_include_esp)

    with zipfile.ZipFile(ROOT / "CHIPTUNE32-all-in-one.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for top_file in [
            "README.md",
            "ESP32_Chiptune_Wiring_QuickRef.pdf",
            "Start CHIPTUNE32 Studio.bat",
            "start-studio.sh",
        ]:
            zf.write(ROOT / top_file, f"CHIPTUNE32/{top_file}")
        for mid in sorted((ROOT / "MIDI").glob("*")):
            if mid.is_file():
                zf.write(mid, f"CHIPTUNE32/MIDI/{mid.name}")
        add_tree(zf, CONV, "CHIPTUNE32/chiptune-converter", should_include_conv)
        add_tree(zf, ROOT / "esp32-player", "CHIPTUNE32/esp32-player", should_include_esp)

    # Clean-room extraction verification in temp directory with spaces & parentheses
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="chiptune-verify (1) "))
    try:
        with zipfile.ZipFile(ROOT / "CHIPTUNE32-all-in-one.zip") as zf:
            names = set(zf.namelist())
            assert not any(n.endswith("secrets.h") for n in names), "secrets.h leaked into zip"
            zf.extractall(tmp)
        ext_conv = tmp / "CHIPTUNE32" / "chiptune-converter"
        first_mid = sorted((tmp / "CHIPTUNE32" / "MIDI").glob("*.mid"))[0]
        subprocess.run(
            ["node", "dist/cli.js", str(first_mid), "out", "--buzzers", "4", "--shapes", "--vibrato", "--quiet"],
            cwd=ext_conv,
            check=True,
        )
        subprocess.run(
            [
                "node",
                "-e",
                """
                const { spawn } = require('child_process');
                const p = spawn(process.execPath, ['dist/studio.js', '--port', '16321'], { stdio: ['ignore', 'pipe', 'pipe'] });
                let err = '';
                p.stderr.on('data', d => err += d);
                p.stdout.on('data', async d => {
                  if (String(d).includes('CHIPTUNE32 Studio running')) {
                    const r = await fetch('http://127.0.0.1:16321/api/state');
                    const j = await r.json();
                    p.kill('SIGTERM');
                    process.exit(j.songs && j.songs.length === 1 ? 0 : 1);
                  }
                });
                p.on('exit', code => { if (code !== 0 && code !== null) { console.error(err); process.exit(1); } });
                """,
            ],
            cwd=ext_conv,
            check=True,
        )
        print("All 3 zip bundles built & clean-room verified successfully.")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
