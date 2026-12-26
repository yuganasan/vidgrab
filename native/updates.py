"""Finds out which updates there are, and installs the ones the user agreed to.

Nothing is installed from here on its own: the extension shows what is on offer
and sends back the exact versions that were accepted.
"""

import json
import os
import time

import self_update
import ytdlp_update
from ytdlp_update import vkey

STATE = os.path.join(self_update.HERE, "updates.json")
CHECK_EVERY = 24 * 3600
RETRY_AFTER = 3600   # after a failed check, or when a download fails


def read_state():
    try:
        with open(STATE, encoding="utf-8") as fh:
            state = json.load(fh)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def due(on_failure=False):
    state = read_state()
    wait = RETRY_AFTER if on_failure or state.get("error") else CHECK_EVERY
    age = time.time() - state.get("checkedAt", 0)
    return age < 0 or age >= wait


def look():
    """Ask PyPI and the repository for the newest versions. Never raises."""
    state = read_state()
    errors = []
    for name, ask in (("ytdlp", ytdlp_update.latest_release), ("app", self_update.latest_release)):
        try:
            state[name] = ask()
        except Exception as exc:  # noqa: BLE001 - offline, bad signature...
            errors.append(f"{'yt-dlp' if name == 'ytdlp' else 'VidGrab'}: {str(exc)[:200] or type(exc).__name__}")
    state.update(checkedAt=time.time(), error="; ".join(errors) or None)
    try:
        tmp = f"{STATE}.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh)
        os.replace(tmp, STATE)
    except OSError:
        pass
    return state


def offers(browser, extension, host, ytdlp):
    """What is newer than the versions in use. `extension` is the running one."""
    state = read_state()
    out = {"ytdlp": None, "app": None, "checkedAt": state.get("checkedAt"), "error": state.get("error")}
    new = state.get("ytdlp")
    if new and ytdlp_update.is_newer(new["version"], ytdlp):
        out["ytdlp"] = {"from": ytdlp, "to": new["version"], "released": new.get("released")}
    new = state.get("app")
    if new:
        how = []
        if vkey(new["version"]) > vkey(host):
            how.append("files" if self_update.managed() else "git")
        if browser == "firefox" and vkey(new["version"]) > vkey(extension):
            how.append("addon")
        if how and how != ["git"]:
            out["app"] = {"from": extension, "to": new["version"], "notes": new.get("notes") or [], "how": how}
    return out


def install(browser, extension, host, ytdlp=None, app=None):
    """Install the versions the user agreed to. Raises on the first problem."""
    done = {"restart": False, "files": False, "addon": False}
    if ytdlp:
        ytdlp_update.install(ytdlp)
        done["restart"] = True
    if app:
        release = self_update.latest_release()
        if release["version"] != app:
            raise RuntimeError(f"VidGrab {release['version']} came out in the meantime. Check for updates again.")
        if self_update.managed() and vkey(app) > vkey(host):
            self_update.install(release)
            done["restart"] = done["files"] = True
        if browser == "firefox" and vkey(app) > vkey(extension):
            self_update.open_addon(release)
            done["addon"] = True
    return done
