"""Keeps VidGrab's own copy of yt-dlp current.

Each release is installed into its own folder, native/ytdlp/<version>/, and the
host puts the newest one first on sys.path when it starts. A running host never
has files swapped underneath it (yt-dlp imports extractors lazily, so an
in-place upgrade would mix two versions), and a bad release cannot replace a
working one: it is test-imported before it is moved into place.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.request

ROOT = os.environ.get("VIDGRAB_YTDLP") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "ytdlp")
PYPI = "https://pypi.org/pypi/yt-dlp/json"

BUILD = 2                 # raise when _install() changes, so that the same
                          # yt-dlp release is installed again the new way
KEEP = 2                  # current release plus one to fall back on

NO_WINDOW = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
_LOCK = threading.Lock()


def vkey(version):
    return tuple(int(n) for n in re.findall(r"\d+", version or ""))


def installed():
    """Release folders, newest first."""
    try:
        names = os.listdir(ROOT)
    except OSError:
        return []
    names = [n for n in names if re.fullmatch(r"\d+(\.\d+)+(-\d+)?", n)]
    return [os.path.join(ROOT, n) for n in sorted(names, key=vkey, reverse=True)]


def python():
    # The host runs under pythonw.exe, which has no usable stdio for pip.
    exe = os.path.join(os.path.dirname(sys.executable), "python.exe")
    return exe if sys.platform == "win32" and os.path.exists(exe) else sys.executable


def _run(args, timeout):
    # cwd: "python -c" and "-m" import from the current folder first.
    proc = subprocess.run(args, cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          encoding="utf-8", errors="replace",
                          timeout=timeout, creationflags=NO_WINDOW)
    if proc.returncode != 0:
        lines = [l.strip() for l in proc.stderr.splitlines() if l.strip()]
        errors = [l for l in lines if l.startswith("ERROR")] or lines[-1:]
        raise RuntimeError(errors[0] if errors else f"exit code {proc.returncode}")
    return proc.stdout.strip()


def latest_release():
    req = urllib.request.Request(PYPI, headers={"User-Agent": "VidGrab"})
    with urllib.request.urlopen(req, timeout=20) as res:
        data = json.load(res)
    version = data["info"]["version"]
    if not re.fullmatch(r"\d+(\.\d+)+", version):
        raise RuntimeError("PyPI gave an unexpected version number")
    return {"version": version, "released": (data.get("urls") or [{}])[0].get("upload_time_iso_8601")}


def _folder(version):
    return os.path.join(ROOT, f"{version}-{BUILD}")


def _install(version):
    final = _folder(version)
    if os.path.isdir(final):
        return
    if not re.fullmatch(r"\d+(\.\d+)+", version):
        raise RuntimeError("not a version number")
    os.makedirs(ROOT, exist_ok=True)
    staging = tempfile.mkdtemp(prefix="staging-", dir=ROOT)
    try:
        _run([python(), "-m", "pip", "--isolated", "install", "--target", staging,
              "--only-binary", ":all:", "--no-input", "--disable-pip-version-check",
              # curl_cffi comes along because the copy a system happens to have
              # can be old enough to crash the whole process.
              f"yt-dlp[default,curl-cffi]=={version}"], timeout=300)
        got = _run([python(), "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); import yt_dlp; "
                    "yt_dlp.YoutubeDL({'quiet': True}).close(); "
                    "print(yt_dlp.version.__version__)", staging], timeout=90)
        if vkey(got) != vkey(version):
            raise RuntimeError(f"expected yt-dlp {version}, got {got}")
        try:
            os.rename(staging, final)
        except OSError:
            if not os.path.isdir(final):   # not just a second browser beating us to it
                raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    for old in installed()[KEEP:]:
        shutil.rmtree(old, ignore_errors=True)


def is_newer(version, current):
    """Also true for the same release when it has to be installed again."""
    return vkey(version) > vkey(current) or (
        vkey(version) == vkey(current) and not os.path.isdir(_folder(version)))


def install(version):
    """A restart of the host will then use it. Raises when it does not work."""
    with _LOCK:
        _install(version)


def check(current):
    """For install_host.py: get the newest release. Never raises."""
    result = {"updated": False, "version": current, "error": None}
    try:
        latest = latest_release()["version"]
        if is_newer(latest, current):
            install(latest)
            result.update(updated=True, version=latest)
    except Exception as exc:  # noqa: BLE001 - offline, no pip, bad release...
        result["error"] = str(exc)[:300] or type(exc).__name__
    return result
