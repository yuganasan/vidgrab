#!/usr/bin/env python
"""Build both packages:

    vidgrab.xpi          the Firefox/Zen add-on (extension/ as it is)
    VidGrab-Chrome.zip   Chrome extension, helper and Setup.bat in one folder

The Chrome extension is extension/ plus the files in chrome/, which adapt it.

Windows' Compress-Archive writes backslash separators, which produces an XPI
whose files the browser cannot find. zipfile always writes forward slashes, so
this is the reliable way to rebuild on any platform.

    python build.py
    python build.py --unpacked DIR   also write the Chrome extension to DIR
"""

import argparse
import json
import os
import re
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
XPI = os.path.join(ROOT, "vidgrab.xpi")
CHROME_ZIP = os.path.join(ROOT, "VidGrab-Chrome.zip")

SKIP_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini"}
SKIP_EXTS = (".bak", ".orig", ".rej", "~")
HELPER = ("vidgrab_host.py", "install_host.py", "ytdlp_update.py", "self_update.py",
          "updates.py", "vlog.py")


def read(*parts):
    with open(os.path.join(ROOT, *parts), "rb") as fh:
        return fh.read()


def tree(folder):
    """{path inside folder: contents}"""
    top = os.path.join(ROOT, folder)
    found = {}
    for dirpath, dirnames, filenames in os.walk(top):
        dirnames[:] = sorted(d for d in dirnames if d not in {"__pycache__", ".git"})
        for name in sorted(filenames):
            if name in SKIP_NAMES or name.endswith(SKIP_EXTS):
                continue
            full = os.path.join(dirpath, name)
            found[os.path.relpath(full, top).replace(os.sep, "/")] = read(full)
    return found


def chrome_extension(firefox):
    """The Firefox files, adapted: PNG icons, compat.js first, its own manifest."""
    files = {**firefox, **tree("chrome")}
    manifest = json.loads(files["manifest.json"])
    manifest["version"] = json.loads(firefox["manifest.json"])["version"]
    files["manifest.json"] = json.dumps(manifest, indent=2).encode()
    for name in [n for n in files if n.endswith(".html")]:
        html = files[name].decode("utf-8")
        html, n = re.subn(r"(<script src=)", r'<script src="../compat.js"></script>\n  \1', html, count=1)
        if not n:
            raise SystemExit(f"{name}: no <script> to put compat.js in front of")
        files[name] = html.encode("utf-8")
    return files


def write_zip(path, files):
    # manifest.json first: some tools expect to find it without scanning.
    order = sorted(files, key=lambda n: (n != "manifest.json", n))
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name in order:
            # A fixed date, so that the same files always give the same package.
            info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, files[name])
    print("built %s  (%d files, %d bytes)" % (os.path.basename(path), len(files), os.path.getsize(path)))


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the VidGrab packages.")
    ap.add_argument("--unpacked", metavar="DIR", help="also write the Chrome extension to DIR")
    args = ap.parse_args(argv)

    firefox = tree("extension")
    chrome = chrome_extension(firefox)
    print("VidGrab", json.loads(firefox["manifest.json"])["version"])
    write_zip(XPI, firefox)

    bundle = {f"VidGrab/chrome-extension/{n}": data for n, data in chrome.items()}
    bundle.update({f"VidGrab/native/{n}": read("native", n) for n in HELPER})
    bundle.update({f"VidGrab/{n}": data for n, data in tree("windows").items()})
    bundle["VidGrab/LICENSE"] = read("LICENSE")
    write_zip(CHROME_ZIP, bundle)

    if args.unpacked:
        for name, data in chrome.items():
            dest = os.path.join(args.unpacked, name)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as fh:
                fh.write(data)


if __name__ == "__main__":
    main()
