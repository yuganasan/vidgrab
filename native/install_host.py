#!/usr/bin/env python3
"""Register (or remove) the VidGrab native messaging host for Firefox and Chrome.

    python install_host.py              install for the current user
    python install_host.py --offline    the same, without looking for a newer yt-dlp
    python install_host.py --uninstall  remove it again

Writes a launcher next to this file and a native-messaging manifest for each
browser family, then puts those where the browsers look: a registry key in HKCU on
Windows, a folder in the home directory elsewhere. Nothing needs administrator
rights.
"""

import argparse
import glob
import json
import os
import shutil
import sys

import self_update
import updates
import vlog
import ytdlp_update

HOST_NAME = "vidgrab"
EXTENSION_ID = "vidgrab@local"
CHROME_ID = "hpmkpfmifgijdjlleekjkogofbefnakm"   # follows from "key" in chrome/manifest.json

HERE = os.path.dirname(os.path.abspath(__file__))
HOST_SCRIPT = os.path.join(HERE, "vidgrab_host.py")
MANIFEST_PATH = os.path.join(HERE, f"{HOST_NAME}.json")
CHROME_MANIFEST_PATH = os.path.join(HERE, f"{HOST_NAME}-chrome.json")
LAUNCHER = os.path.join(HERE, "vidgrab-host.bat" if sys.platform == "win32" else "vidgrab-host.sh")


# Where each browser looks for the manifest. Brave, Vivaldi and Opera also read Chrome's.
if sys.platform == "win32":
    FIREFOX_KEYS = [r"Software\Mozilla"]
    CHROME_KEYS = [r"Software\Google\Chrome", r"Software\Microsoft\Edge",
                   r"Software\BraveSoftware\Brave-Browser", r"Software\Chromium"]
elif sys.platform == "darwin":
    _BASE = "~/Library/Application Support/"
    FIREFOX_DIRS = [_BASE + "Mozilla/NativeMessagingHosts"]
    CHROME_DIRS = [_BASE + d + "/NativeMessagingHosts" for d in (
        "Google/Chrome", "Microsoft Edge", "BraveSoftware/Brave-Browser", "Chromium", "Vivaldi")]
else:
    FIREFOX_DIRS = ["~/.mozilla/native-messaging-hosts"]
    CHROME_DIRS = ["~/.config/" + d + "/NativeMessagingHosts" for d in (
        "google-chrome", "microsoft-edge", "BraveSoftware/Brave-Browser", "chromium", "vivaldi")]


def manifest_copies():
    """(source, destination) of every manifest copy outside Windows."""
    pairs = [(MANIFEST_PATH, d) for d in FIREFOX_DIRS]
    # Only for the Chrome-like browsers that are there: the folder above is theirs.
    pairs += [(CHROME_MANIFEST_PATH, d) for d in CHROME_DIRS
              if os.path.isdir(os.path.dirname(os.path.expanduser(d)))]
    return [(src, os.path.join(os.path.expanduser(d), f"{HOST_NAME}.json")) for src, d in pairs]


def write_launcher():
    python = sys.executable
    if sys.platform == "win32":
        # pythonw avoids a console window flashing on every browser start.
        pyw = os.path.join(os.path.dirname(python), "pythonw.exe")
        if os.path.exists(pyw):
            python = pyw
        # cmd reads this file in the console's code page. Paths relative to the file
        # keep it plain ASCII, whatever letters the user name has.
        clean = ""
        if os.path.normcase(python).startswith(os.path.normcase(self_update.HOME) + os.sep):
            python = "%~dp0" + os.path.relpath(python, HERE)
            clean = 'set "PYTHONHOME="\r\nset "PYTHONPATH="\r\n'   # meant for another Python
        body = (
            f"@echo off\r\n{clean}"
            f'"{python}" -u "%~dp0{os.path.basename(HOST_SCRIPT)}" %*\r\n'
        )
    else:
        body = (
            "#!/bin/sh\n"
            f'exec "{python}" -u "{HOST_SCRIPT}" "$@"\n'
        )
    with open(LAUNCHER, "w", newline="", encoding="oem" if sys.platform == "win32" else "utf-8") as fh:
        fh.write(body)
    if sys.platform != "win32":
        os.chmod(LAUNCHER, 0o755)
    return LAUNCHER


def write_manifests(launcher):
    common = {
        "name": HOST_NAME,
        "description": "VidGrab download helper",
        "path": launcher,
        "type": "stdio",
    }
    for path, allowed in (
        (MANIFEST_PATH, {"allowed_extensions": [EXTENSION_ID]}),
        (CHROME_MANIFEST_PATH, {"allowed_origins": [f"chrome-extension://{CHROME_ID}/"]}),
    ):
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({**common, **allowed}, fh, indent=2)


def windows_keys():
    for base in FIREFOX_KEYS:
        yield rf"{base}\NativeMessagingHosts\{HOST_NAME}", MANIFEST_PATH
    for base in CHROME_KEYS:
        yield rf"{base}\NativeMessagingHosts\{HOST_NAME}", CHROME_MANIFEST_PATH


def register():
    """Returns where the browsers will find the manifests."""
    if sys.platform != "win32":
        copies = manifest_copies()
        for src, dest in copies:
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copyfile(src, dest)
        return [dest for _, dest in copies]
    import winreg
    for name, path in windows_keys():
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, name, 0, winreg.KEY_WRITE) as key:
            winreg.SetValueEx(key, None, 0, winreg.REG_SZ, path)
    return ["HKCU\\" + name for name, _ in windows_keys()]


def unregister():
    if sys.platform != "win32":
        gone = [dest for _, dest in manifest_copies() if os.path.exists(dest)]
        for dest in gone:
            os.remove(dest)
        return gone
    import winreg
    gone = []
    for name, path in windows_keys():
        try:
            # Another copy of VidGrab may have registered itself since.
            if os.path.normcase(winreg.QueryValue(winreg.HKEY_CURRENT_USER, name)) != os.path.normcase(path):
                continue
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, name)
            gone.append("HKCU\\" + name)
        except FileNotFoundError:
            pass
    return gone


def check_deps(offline=False):
    problems = []
    res = {"error": None}
    if not offline:
        print("Fetching the latest yt-dlp...")
        have = ytdlp_update.installed()
        res = ytdlp_update.check(os.path.basename(have[0]) if have else None)

    try:
        if ytdlp_update.installed():
            sys.path.insert(0, ytdlp_update.installed()[0])
        import yt_dlp  # noqa: F401
        ytdlp = f"yt-dlp {yt_dlp.version.__version__} ({os.path.dirname(yt_dlp.__file__)})"
        if res["error"]:
            problems.append(f"yt-dlp could not be updated: {res['error']}")
    except Exception:
        binary = shutil.which("yt-dlp") or shutil.which("yt-dlp.exe")
        if binary:
            ytdlp = f"yt-dlp binary at {binary}"
        else:
            ytdlp = None
            problems.append(
                "yt-dlp not found.  Install it with:\n"
                f"    {sys.executable} -m pip install -U yt-dlp"
            )

    ffmpeg = (shutil.which("ffmpeg", path=self_update.TOOLS) or shutil.which("ffmpeg")
              or shutil.which("ffmpeg.exe"))
    if not ffmpeg:
        problems.append(
            "ffmpeg not found on PATH.  MP3 output and merged high-resolution\n"
            "    MP4 need it.  Windows:  winget install Gyan.FFmpeg\n"
            "    macOS:    brew install ffmpeg\n"
            "    Linux:    sudo apt install ffmpeg"
        )

    return ytdlp, ffmpeg, problems


def install(offline=False):
    if not os.path.exists(HOST_SCRIPT):
        sys.exit(f"Cannot find {HOST_SCRIPT}")

    launcher = write_launcher()
    write_manifests(launcher)
    located = register()

    ytdlp, ffmpeg, problems = check_deps(offline)

    print("VidGrab helper installed.")
    print(f"  python    {sys.version.split()[0]}  ({sys.executable})")
    print(f"  launcher  {launcher}")
    for where in located:
        print(f"  manifest  {where}")
    print(f"  yt-dlp    {ytdlp or 'MISSING'}")
    print(f"  ffmpeg    {ffmpeg or 'MISSING'}")

    if problems:
        print("\nStill to do:")
        for p in problems:
            print(f"  - {p}")

    print("\nNow load the extension, then restart the browser so it picks up the helper.")


def uninstall():
    removed = unregister()
    for path in (MANIFEST_PATH, CHROME_MANIFEST_PATH, LAUNCHER, updates.STATE,
                 *glob.glob(os.path.join(glob.escape(HERE), "connected-*"))):
        if os.path.exists(path):
            os.remove(path)
            removed.append(path)
    for folder in (ytdlp_update.ROOT, vlog.DIR):
        if os.path.isdir(folder):
            shutil.rmtree(folder, ignore_errors=True)
            removed.append(folder)
    print("Removed: " + (", ".join(removed) if removed else "nothing (was not installed)"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Install the VidGrab native messaging host.")
    parser.add_argument("--uninstall", action="store_true", help="remove the host instead")
    parser.add_argument("--offline", action="store_true", help="do not look for a newer yt-dlp")
    args = parser.parse_args()
    uninstall() if args.uninstall else install(args.offline)
