"""Updates of VidGrab itself: this helper and the extension.

release.py publishes updates/release.json in the repository. It names the newest
version and the SHA-256 of both packages, and is signed with a private key that is
not in the repository, so somebody who gets into the GitHub account still cannot
put code on this computer. A release is started once from a temporary folder
before any file is replaced.

A git checkout is never touched: that is where releases are made, and `git pull`
updates it. Firefox and Zen are handed the checked add-on and ask before they
install it.
"""

import base64
import hashlib
import io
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
import zipfile

import ytdlp_update
from ytdlp_update import vkey

BASE = os.environ.get("VIDGRAB_UPDATE_BASE") or "https://raw.githubusercontent.com/yuganasan/vidgrab/main/"
HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.dirname(HERE)
LOCK = os.path.join(HERE, "updating")
ADDONS = os.path.join(HERE, "addon")
EXTENSION = "chrome-extension"
TOOLS = os.path.join(HOME, "bin")   # only there when VidGrab-Setup.exe installed it
MAX_SIZE = 20 * 1024 * 1024
NO_WINDOW = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
_LOCK = threading.Lock()

# The public half of the release key (RSA). release.py checks that it matches.
KEY_E = 65537
KEY_N = int(
    "c04d85faa6136902bde10bde270001d37fa3d4be04b445b07a0d27368023023431c0a4f20747e929ccac06cf0521032f"
    "26d86feadf53c7a77789f0d033bbac2999486595cb1dff329cd1b33f3b842a2694dc20c8ad929d96a756d7db23d7e642"
    "34c59e0751e534506b5c89821c71dd8559c7b5bebbb3a91438634da299cfae2f35d30b3feb71ab2b7281bf858d48d159"
    "7c45b0e65a3303ba6f8010ffe332797defd1fbd4a3c4e0b75f9a46d1c374f00a1d743d5408b8bef417ca8eba6015da7b"
    "99814a5cf24fdf434b209ffe6f95ccc286b7df3f90829d793c0d6cd0ab5c2e2600a733b4fc773fec222de839eaa5d113"
    "14373a58e12cc580f89583aa50ee112c4c6ea0a2d2b04d86a1402a22644bd557283af10387af4c9809c7c7cf9d83c40f"
    "529c6aca4660a5e689822145517cc4feae4706eaa748ebfc968e927e26a7074c7221f62e998592966e4b2918409bfbb7"
    "e3e7ae2ba94d0cbdc2e394a226e3f9a1ea2e5edad73af2bd2d0a7857c9b5a765d5b638e50d4d9199d2cdd663c6bcba77", 16)

# DigestInfo header for SHA-256, RFC 8017 section 9.2
_SHA256 = bytes.fromhex("3031300d060960864801650304020105000420")


def verify(data, signature):
    """RSASSA-PKCS1-v1_5 with SHA-256, compared against the one valid encoding."""
    size = (KEY_N.bit_length() + 7) // 8
    if len(signature) != size:
        return False
    tail = _SHA256 + hashlib.sha256(data).digest()
    expected = b"\x00\x01" + b"\xff" * (size - len(tail) - 3) + b"\x00" + tail
    return pow(int.from_bytes(signature, "big"), KEY_E, KEY_N).to_bytes(size, "big") == expected


def managed():
    """Whether this copy may replace its own files."""
    return (not os.path.exists(os.path.join(HOME, ".git"))
            and os.path.isfile(os.path.join(HOME, EXTENSION, "manifest.json")))


def extension_version():
    """Version of the Chrome extension on disk, which may be newer than the running one."""
    try:
        with open(os.path.join(HOME, EXTENSION, "manifest.json"), encoding="utf-8") as fh:
            return json.load(fh)["version"]
    except (OSError, ValueError, KeyError):
        return None


def _get(name, limit):
    req = urllib.request.Request(BASE + name, headers={"User-Agent": "VidGrab"})
    with urllib.request.urlopen(req, timeout=60) as res:
        data = res.read(limit + 1)
    if len(data) > limit:
        raise RuntimeError(f"{name} is too large")
    return data


def latest_release():
    """The signed description of the newest release."""
    envelope = json.loads(_get("updates/release.json", 64 * 1024))
    payload = envelope["payload"].encode("utf-8")
    if not verify(payload, base64.b64decode(envelope["signature"])):
        raise RuntimeError("the update is not signed with VidGrab's key, so it was refused")
    release = json.loads(payload)
    if not re.fullmatch(r"\d+\.\d+\.\d+", release["version"]):
        raise RuntimeError("unexpected version number in the release")
    return release


def _package(release, name):
    data = _get(name, MAX_SIZE)
    if hashlib.sha256(data).hexdigest() != release["files"][name]:
        # GitHub's cache can be a few minutes behind on one of the two.
        raise RuntimeError("the download does not match the release. Try again in ten minutes.")
    return data


def _unpack(data):
    """{path under HOME: contents}; only the places a release may write to."""
    files = {}
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for info in z.infolist():
            name = info.filename
            if info.is_dir():
                continue
            if not re.fullmatch(r"VidGrab/((chrome-extension|native)/([\w-]+/)*)?[\w-]+(\.[\w-]+)*", name):
                raise RuntimeError(f"unexpected file in the update: {name}")
            files[name.split("/", 1)[1]] = z.read(info)
    return files


def _try_out(files, version):
    """Start the new helper from a temporary folder and ask it who it is."""
    with tempfile.TemporaryDirectory(prefix="vidgrab-", ignore_cleanup_errors=True) as tmp:
        for name, data in files.items():
            path = os.path.join(tmp, *name.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as fh:
                fh.write(data)
        proc = subprocess.run(
            [ytdlp_update.python(), "-B", os.path.join(tmp, "native", "vidgrab_host.py"), "--selftest"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=90, creationflags=NO_WINDOW,
            env={**os.environ, "VIDGRAB_YTDLP": ytdlp_update.ROOT})
        # The answer comes the way a browser would get it: a length, then JSON.
        if proc.returncode != 0 or len(proc.stdout) < 5 or json.loads(proc.stdout[4:]).get("hostVersion") != version:
            raise RuntimeError(f"version {version} does not start on this computer")


def _replace(files):
    """Put the files in place; on any error put the old ones back."""
    before = {}
    # The manifest goes last: it is what tells the browser about a new version.
    order = sorted(files, key=lambda n: (n == EXTENSION + "/manifest.json", n))

    def put(name, data):
        path = os.path.join(HOME, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.new"
        with open(tmp, "wb") as fh:
            fh.write(data)
        try:
            os.replace(tmp, path)
        except OSError:
            os.remove(tmp)
            raise

    try:
        for name in order:
            path = os.path.join(HOME, *name.split("/"))
            try:
                with open(path, "rb") as fh:
                    before[name] = fh.read()
            except FileNotFoundError:
                before[name] = None
            if before[name] != files[name]:
                put(name, files[name])
    except OSError:
        for name, data in before.items():
            try:
                if data is not None:
                    put(name, data)
                else:
                    os.remove(os.path.join(HOME, *name.split("/")))
            except OSError:
                pass
        raise

    # What the new version no longer has.
    top = os.path.join(HOME, EXTENSION)
    for folder, _, names in os.walk(top):
        for n in names:
            path = os.path.join(folder, n)
            if os.path.relpath(path, HOME).replace(os.sep, "/") not in files:
                try:
                    os.remove(path)
                except OSError:
                    pass


def _claim():
    """False while the helper of another browser is updating the same folder."""
    try:
        os.mkdir(LOCK)
        return True
    except FileExistsError:
        try:
            if time.time() - os.path.getmtime(LOCK) < 600:
                return False
            os.utime(LOCK)   # left behind by a helper that was killed
            return True
        except OSError:
            return False


def install(release):
    """Replace the helper and the Chrome extension. Raises when nothing changed."""
    with _LOCK:
        if not _claim():
            raise RuntimeError("another browser is installing this update right now")
        try:
            files = _unpack(_package(release, "VidGrab-Chrome.zip"))
            _try_out(files, release["version"])
            _replace(files)
        finally:
            shutil.rmtree(LOCK, ignore_errors=True)


def _browser():
    """The program that started this helper (there is a cmd.exe in between)."""
    import ctypes
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
                    ("heap", ctypes.c_void_p), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
                    ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
                    ("exe", wintypes.WCHAR * 260)]

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateToolhelp32Snapshot.restype = k.OpenProcess.restype = wintypes.HANDLE
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(Entry)]
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                             ctypes.POINTER(wintypes.DWORD)]
    snapshot, table = k.CreateToolhelp32Snapshot(2, 0), {}
    entry = Entry(size=ctypes.sizeof(Entry))
    more = k.Process32FirstW(snapshot, ctypes.byref(entry))
    while more:
        table[entry.pid] = (entry.parent, entry.exe.lower())
        more = k.Process32NextW(snapshot, ctypes.byref(entry))
    k.CloseHandle(snapshot)

    pid = os.getppid()
    for _ in range(4):
        parent, exe = table.get(pid, (0, ""))
        if not exe:
            break
        if exe not in ("cmd.exe", "python.exe", "pythonw.exe", "conhost.exe"):
            handle = k.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
            path, size = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
            ok = handle and k.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size))
            if handle:
                k.CloseHandle(handle)
            return path.value if ok else None
        pid = parent
    return None


def open_addon(release):
    """Give the add-on to Firefox or Zen, which asks the user before installing."""
    data = _package(release, "vidgrab.xpi")
    shutil.rmtree(ADDONS, ignore_errors=True)
    os.makedirs(ADDONS, exist_ok=True)
    path = os.path.join(ADDONS, f"vidgrab-{release['version']}.xpi")
    with open(path, "wb") as fh:
        fh.write(data)
    exe = _browser() if sys.platform == "win32" else None
    if not exe:
        raise RuntimeError(f"open this file with the browser to finish: {path}")
    subprocess.Popen([exe, path], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
