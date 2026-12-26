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
import time
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ytdlp")
STATE = os.path.join(ROOT, "state.json")
PYPI = "https://pypi.org/pypi/yt-dlp/json"

CHECK_EVERY = 24 * 3600   # routine check
RETRY_AFTER = 3600        # after a failed check, or when a download fails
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


def read_state():
    try:
        with open(STATE, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def _write_state(state):
    os.makedirs(ROOT, exist_ok=True)
    tmp = f"{STATE}.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh)
    os.replace(tmp, STATE)


def due(on_failure=False):
    state = read_state()
    outdated = not (installed() and installed()[0].endswith(f"-{BUILD}"))
    wait = RETRY_AFTER if on_failure or outdated or state.get("error") else CHECK_EVERY
    age = time.time() - state.get("checkedAt", 0)
    return age < 0 or age >= wait


def _python():
    # The host runs under pythonw.exe, which has no usable stdio for pip.
    exe = os.path.join(os.path.dirname(sys.executable), "python.exe")
    return exe if sys.platform == "win32" and os.path.exists(exe) else sys.executable


def _run(args, timeout):
    proc = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          encoding="utf-8", errors="replace",
                          timeout=timeout, creationflags=NO_WINDOW)
    if proc.returncode != 0:
        lines = [l.strip() for l in proc.stderr.splitlines() if l.strip()]
        errors = [l for l in lines if l.startswith("ERROR")] or lines[-1:]
        raise RuntimeError(errors[0] if errors else f"exit code {proc.returncode}")
    return proc.stdout.strip()


def latest_version():
    req = urllib.request.Request(PYPI, headers={"User-Agent": "VidGrab"})
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.load(res)["info"]["version"]


def _folder(version):
    return os.path.join(ROOT, f"{version}-{BUILD}")


def _install(version):
    final = _folder(version)
    if os.path.isdir(final):
        return
    os.makedirs(ROOT, exist_ok=True)
    staging = tempfile.mkdtemp(prefix="staging-", dir=ROOT)
    try:
        _run([_python(), "-m", "pip", "--isolated", "install", "--target", staging,
              "--only-binary", ":all:", "--no-input", "--disable-pip-version-check",
              # curl_cffi comes along because the copy a system happens to have
              # can be old enough to crash the whole process.
              f"yt-dlp[default,curl-cffi]=={version}"], timeout=300)
        got = _run([_python(), "-c",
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


def check(current):
    """Install the newest release if it is newer than `current`.

    Never raises. "updated" means a restart of the host will pick up "version".
    """
    with _LOCK:
        result = {"updated": False, "version": current, "error": None}
        try:
            latest = latest_version()
            if vkey(latest) > vkey(current) or (
                    vkey(latest) == vkey(current) and not os.path.isdir(_folder(latest))):
                _install(latest)
                result.update(updated=True, version=latest)
        except Exception as exc:  # noqa: BLE001 - offline, no pip, bad release...
            result["error"] = str(exc)[:300] or type(exc).__name__
        try:
            _write_state({"checkedAt": time.time(), "error": result["error"]})
        except OSError:
            pass
        return result
