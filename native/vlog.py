"""The log: native/logs/vidgrab.log.

Every failure gets a code such as VG-4F9A21. The browser shows it, and the log
has the full story under the same code. Records stay on this computer. They are
written so that one can be sent to somebody else all the same: addresses lose
their secrets, cookies are never written, the home folder becomes "~", and for a
private window neither addresses nor messages are recorded.
"""

import faulthandler
import os
import re
import secrets
import sys
import threading
import time
import traceback
from urllib.parse import parse_qsl, urlsplit

DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs")
FILE = os.path.join(DIR, "vidgrab.log")
CRASH = os.path.join(DIR, "crash.log")   # written by Python itself when it dies
MAX_SIZE = 1024 * 1024
HOME = os.path.expanduser("~")
_LOCK = threading.Lock()
_crash_file = None


def start(about):
    """Open the log for this run. Failing to log must never stop a download."""
    global _crash_file
    try:
        os.makedirs(DIR, exist_ok=True)
        for path in (FILE, CRASH):
            if os.path.exists(path) and os.path.getsize(path) > MAX_SIZE:
                os.replace(path, path + ".old")
        _crash_file = open(CRASH, "a", encoding="utf-8")   # noqa: SIM115 - open until exit
        faulthandler.enable(_crash_file)
    except OSError:
        pass
    write("INFO", "started: " + about)


def _address(match):
    try:
        u = urlsplit(match[0])
        host = u.hostname or "?"
        port = f":{u.port}" if u.port else ""
    except ValueError:
        return "<address>"
    # Long or "a=b" parts of a path are where CDNs put their access tokens.
    parts = ["…" if len(p) > 40 or "=" in p or "~" in p else p for p in u.path.split("/")]
    query = "&".join(f"{k[:20]}={v if k in ('v', 'id') and len(v) <= 20 else '…'}"
                     for k, v in parse_qsl(u.query, keep_blank_values=True)[:12])
    return f"{u.scheme}://{host}{port}{'/'.join(parts)}" + (f"?{query}" if query else "")


def redact(text, private=False):
    text = re.sub(r"(?i)\b((?:set-)?cookies?|authorization|x-[\w-]*token)\b(['\"]?\s*[:=]).*", r"\1\2 …", str(text))
    text = re.sub(r"(?i)https?://[^\s'\"<>()\[\]{}|]+", "<address>" if private else _address, text)
    for home in {HOME, HOME.replace("\\", "/"), HOME.replace("\\", "\\\\")}:
        text = re.sub(re.escape(home), "~", text, flags=re.I)
    return text


def write(level, text, ref=None, private=False):
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    head = f"{stamp} {level:<5} {os.getpid()} [{ref or '-'}] "
    lines = redact(text, private)[:20000].splitlines() or [""]
    record = head + "\n    ".join(lines) + "\n"   # continuation lines are indented
    with _LOCK:
        for target in (FILE, None):
            try:
                if target:
                    with open(target, "a", encoding="utf-8") as fh:
                        fh.write(record)
                else:
                    sys.stderr.write(record)
                    sys.stderr.flush()
            except (OSError, ValueError, UnicodeError):
                pass


def failure(what, exc, ref=None, private=False):
    """Record an exception with its traceback. Returns the code for the user."""
    code = "VG-" + secrets.token_hex(3).upper()
    if private:
        frames = "".join(traceback.format_tb(exc.__traceback__))
        text = f"{frames}{type(exc).__name__} (message left out: private window)"
    else:
        text = "".join(traceback.format_exception(exc))
    write("ERROR", f"{code} {what}\n{text}", ref, private)
    return code


class YtdlpLogger:
    """What yt-dlp has to say about one request."""

    def __init__(self, ref, private=False):
        self.ref, self.private = ref, private
        self.errors = 0

    def _write(self, level, text):
        if not self.private:
            write(level, "yt-dlp: " + str(text), self.ref)

    def debug(self, text):
        # Progress would drown the rest.
        text = str(text)
        if "Got error" in text:   # why a piece had to be asked for again
            self.errors += 1
            if self.errors <= 20:
                self._write("DEBUG", text.strip())
        elif "already been downloaded" in text or "Skipping fragment" in text or not re.match(r"\[(download|debug)\]", str(text)):
            self._write("DEBUG", text)

    def info(self, text):
        self._write("INFO", text)

    def warning(self, text):
        self._write("WARN", text)

    def error(self, text):
        self._write("WARN", text)   # not always fatal; failure() records what is


def report(about, ref=None, code=None):
    """The records of one download, or the latest ones, ready to be sent."""
    records = []
    for path in (FILE + ".old", FILE):
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("    ") and records:
                        records[-1] += line
                    else:
                        records.append(line)
        except OSError:
            continue
    if code and not ref:
        found = re.search(rf"\[([^\]]+)\] {re.escape(code)} ", "".join(records))
        ref = found[1] if found and found[1] != "-" else None
    if ref or code:
        wanted = [r for r in records if (ref and f"[{ref}]" in r.split("\n")[0]) or (code and code in r)]
    else:
        wanted = [r for r in records if " ERROR " in r[:40] or " WARN " in r[:40]]
    text = "".join(wanted[-80:]) or "No records about this were found.\n"
    return f"VidGrab error report\n{about}\n\n{text[-30000:]}"
