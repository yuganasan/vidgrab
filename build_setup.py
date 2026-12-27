#!/usr/bin/env python
"""Build dist/VidGrab-Setup.exe, the installer for people who only want to click.

    python build_setup.py        after release.py, on Windows

It holds the packages release.py made, plus what the helper needs: this Python,
ffmpeg, Node and yt-dlp, all taken from this computer. So nothing else has to be
installed, and nothing has to be downloaded while it runs.

The file is setup/VidGrabSetup.cs, compiled with the C# compiler that is part of
Windows, followed by a zip and the length of that zip. The big parts are kept in
dist/cache, because compressing them takes minutes.
"""

import glob
import hashlib
import io
import json
import lzma
import os
import shutil
import struct
import subprocess
import sys
import tarfile
import zipfile
from concurrent.futures import ThreadPoolExecutor

import build

ROOT = build.ROOT
DIST = os.path.join(ROOT, "dist")
CACHE = os.path.join(DIST, "cache")
OUT = os.path.join(DIST, "VidGrab-Setup.exe")
CSC = os.path.join(os.environ["WINDIR"], r"Microsoft.NET\Framework64\v4.0.30319\csc.exe")
MAGIC = b"VGSETUP1"
PY = sys.base_prefix

# Parts of Python that VidGrab never uses.
NO_LIB = {"test", "idlelib", "ensurepip", "turtledemo", "pydoc_data", "__pycache__", "site-packages", "venv"}
NO_DLL = ("_test", "_ctypes_test", "py.ico", "pyc.ico", "pyd.ico", "python_lib.cat")


def files_in(top, prefix, skip=()):
    """[(name in the archive, path)]"""
    found = []
    for folder, dirs, names in os.walk(top):
        dirs[:] = sorted(d for d in dirs if d != "__pycache__" and not (folder == top and d in skip))
        found += [(prefix + os.path.relpath(os.path.join(folder, n), top).replace(os.sep, "/"),
                   os.path.join(folder, n)) for n in sorted(names)]
    return found


def python_files():
    out = [(f"runtime/{n}", os.path.join(PY, n)) for n in os.listdir(PY)
           if n.lower().endswith((".dll", ".exe")) or n == "LICENSE.txt"]
    out += files_in(os.path.join(PY, "Lib"), "runtime/Lib/", NO_LIB)
    out += [(n, p) for n, p in files_in(os.path.join(PY, "DLLs"), "runtime/DLLs/")
            if not os.path.basename(p).startswith(NO_DLL)]
    out += files_in(os.path.join(PY, "tcl"), "runtime/tcl/")
    # pip, because yt-dlp's updates come through it. Nothing else that is installed here.
    site = os.path.join(PY, "Lib", "site-packages")
    for folder in [os.path.join(site, "pip"), *glob.glob(os.path.join(glob.escape(site), "pip-*.dist-info"))]:
        out += files_in(folder, f"runtime/Lib/site-packages/{os.path.basename(folder)}/")
    return out


def real(name):
    path = shutil.which(name)
    if not path:
        sys.exit(f"{name} is not on this computer.")
    return os.path.realpath(path)


def compressed(name, files, dictionary):
    """A .tar.xz of the files, from the cache when they have not changed."""
    stamp = hashlib.sha256(json.dumps(
        [(n, p, os.path.getsize(p), os.path.getmtime(p)) for n, p in files] + [dictionary]).encode()).hexdigest()[:16]
    path = os.path.join(CACHE, f"{name}-{stamp}.tar.xz")
    if not os.path.exists(path):
        for old in glob.glob(os.path.join(glob.escape(CACHE), f"{name}-*")):
            os.remove(old)
        filters = [{"id": lzma.FILTER_X86},
                   {"id": lzma.FILTER_LZMA2, "preset": 6, "dict_size": dictionary}]
        with lzma.open(path + ".tmp", "wb", filters=filters) as xz, tarfile.open(fileobj=xz, mode="w|") as tar:
            for arc, src in files:
                info = tar.gettarinfo(src, arc)
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                with open(src, "rb") as fh:
                    tar.addfile(info, fh)
        os.replace(path + ".tmp", path)
    print(f"  {name}: {sum(os.path.getsize(p) for _, p in files) / 1e6:.0f} MB -> {os.path.getsize(path) / 1e6:.0f} MB")
    return path


def icon():
    """An .ico made of the extension's PNG icons."""
    images = [(size, build.read("chrome", "icons", f"icon-{size}.png")) for size in (16, 32, 48, 128)]
    head, offset = struct.pack("<HHH", 0, 1, len(images)), 6 + 16 * len(images)
    for size, data in images:
        head += struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    return head + b"".join(data for _, data in images)


def stub(version):
    """The program itself, without anything to install."""
    ico, info, exe = (os.path.join(CACHE, n) for n in ("setup.ico", "version.cs", "stub.exe"))
    with open(ico, "wb") as fh:
        fh.write(icon())
    with open(info, "w", encoding="utf-8") as fh:
        fh.write(f'''using System.Reflection;
[assembly: AssemblyTitle("VidGrab Setup")]
[assembly: AssemblyProduct("VidGrab")]
[assembly: AssemblyVersion("{version}.0")]
[assembly: AssemblyFileVersion("{version}.0")]
''')
    src = os.path.join(ROOT, "setup")
    proc = subprocess.run([
        CSC, "/nologo", "/target:winexe", "/optimize+", "/platform:x64", "/warnaserror+", f"/out:{exe}",
        f"/win32icon:{ico}", f"/win32manifest:{os.path.join(src, 'app.manifest')}",
        f"/resource:{os.path.join(ROOT, 'chrome', 'icons', 'icon-128.png')},icon.png",
        "/r:System.dll", "/r:System.Core.dll", "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll",
        "/r:System.IO.Compression.dll", os.path.join(src, "VidGrabSetup.cs"), info,
    ], capture_output=True, text=True, errors="replace")
    if proc.returncode:
        sys.exit(proc.stdout + proc.stderr)
    with open(exe, "rb") as fh:
        return fh.read()


def licenses():
    gyan = os.path.dirname(os.path.dirname(real("ffmpeg")))
    with open(os.path.join(gyan, "README.txt"), encoding="utf-8", errors="replace") as fh:
        about = fh.read()
    if "Source Code:" not in about:
        sys.exit("ffmpeg's README does not say where its source is, which its license asks for.")
    return {
        "licenses/ffmpeg-README.txt": about.encode(),
        "licenses/ffmpeg-LICENSE.txt": open(os.path.join(gyan, "LICENSE"), "rb").read(),
        "licenses/node-LICENSE.txt": NODE_LICENSE,
        "licenses/README.txt": (
            "VidGrab is under the MIT license, see LICENSE in the folder above.\n"
            "These programs come with it, unchanged, each under its own license:\n\n"
            "  runtime          Python, https://www.python.org (runtime/LICENSE.txt)\n"
            "  bin/ffmpeg.exe   FFmpeg, GPL version 3, built by https://www.gyan.dev\n"
            "  bin/ffprobe.exe    the source code: see ffmpeg-README.txt\n"
            "  bin/node.exe     Node.js, https://nodejs.org (node-LICENSE.txt)\n"
            "  native/ytdlp     yt-dlp and the packages it uses, licenses in *.dist-info\n").encode(),
    }


# node.exe carries no license file; its text is in the source tree under this name.
NODE_LICENSE = b"""Node.js is licensed for use as follows (MIT):

Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.

Node.js contains libraries with licenses of their own (V8, OpenSSL, ICU, libuv
and others). The complete list for this version is the file LICENSE at
https://github.com/nodejs/node
"""


def released(name):
    """A package, only if it is the one the signed release names."""
    data = build.read(name)
    release = json.loads(json.loads(build.read("updates", "release.json"))["payload"])
    if hashlib.sha256(data).hexdigest() != release["files"][name]:
        sys.exit(f"{name} is not the released one. Run release.py first.")
    return data, release["version"]


def main():
    os.makedirs(CACHE, exist_ok=True)
    bundle, version = released("VidGrab-Chrome.zip")
    xpi, _ = released("vidgrab.xpi")
    ytdlp = max((d for d in glob.glob(os.path.join(ROOT, "native", "ytdlp", "*-*")) if os.path.isdir(d)),
                key=lambda d: [int(n) for n in os.path.basename(d).replace("-", ".").split(".")])
    print(f"VidGrab {version} with Python {sys.version.split()[0]}, yt-dlp {os.path.basename(ytdlp)}")

    big = 256 << 20   # far enough to find what ffprobe has in common with ffmpeg
    parts = [
        ("ffmpeg", [("bin/ffmpeg.exe", real("ffmpeg")), ("bin/ffprobe.exe", real("ffprobe"))], big),
        ("node", [("bin/node.exe", real("node"))], 64 << 20),
        ("ytdlp", files_in(ytdlp, f"native/ytdlp/{os.path.basename(ytdlp)}/"), 64 << 20),
    ]
    with ThreadPoolExecutor() as pool:
        packed = list(pool.map(lambda p: compressed(*p), parts))

    program = stub(version)
    blob = io.BytesIO()
    with zipfile.ZipFile(blob, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        with zipfile.ZipFile(io.BytesIO(bundle)) as app:
            for name in app.namelist():
                short = name.split("/", 1)[1]
                if short not in ("Setup.bat", "setup.ps1"):   # the other way to install
                    z.writestr(short, app.read(name))
        z.writestr("vidgrab.xpi", xpi)
        for name, data in licenses().items():
            z.writestr(name, data)
        z.write(os.path.join(ROOT, "setup", "unpack.py"), "parts/unpack.py")
        for name, path in python_files():
            z.write(path, name)
        for (name, _, _), path in zip(parts, packed):
            z.write(path, f"parts/{name}.tar.xz", zipfile.ZIP_STORED)
    data = blob.getvalue()
    with open(OUT, "wb") as fh:
        fh.write(program + data + struct.pack("<Q", len(data)) + MAGIC)
    print(f"built dist/VidGrab-Setup.exe  ({os.path.getsize(OUT) / 1e6:.0f} MB, "
          f"SHA-256 {hashlib.sha256(program + data + struct.pack('<Q', len(data)) + MAGIC).hexdigest()})")


if __name__ == "__main__":
    main()
