#!/usr/bin/env python3
"""VidGrab native messaging host.

Speaks Firefox's native messaging protocol (4-byte little-endian length
prefix + UTF-8 JSON) over stdin/stdout and drives yt-dlp + ffmpeg.

Commands (request has an "rpc" id, reply echoes it):
    hello                             -> capability report
    probe    {url, page, streams, played} -> title / duration / available heights / subtitles
    list     {url}                    -> the videos of a playlist, channel or post
    isList   {url}                    -> is that worth offering for this address
    download {jobId,url,mode,quality,outdir, page, streams}
                                      subs, srt: which subtitles, and whether to keep a
                                      copy as a file; subsAs: "track", "mkv" or
                                      "burn", see add_subtitle ("mkv" also without
                                      subtitles); folder, number, item, known: for
                                      a video that was picked from a list
                                      page: the tab's address when url is a frame
                                      inside it; streams: what the page was seen
                                      loading, tried when the addresses fail
    cancel   {jobId,keep}             -> stop; keep=true leaves the partial
                                         files so the same download can resume
    discard  {paths}                  -> delete a stopped download's partials
    reveal   {path}
    open     {path}
    pickFolder {initial}              -> native folder dialog, {path} or null
    update   {onFailure}              -> fetch a newer yt-dlp if there is one

Downloads also emit unsolicited events: {event, jobId, ...}. A background
yt-dlp update emits {event: "ytdlp-updated", version}; the extension restarts
the host when idle so the new version is loaded. "progress" carries percent (of
everything), steps (their names), step (its index), part (percent of that step) and
wait (seconds until a busy site is asked again).

IMPORTANT: stdout is the wire. The real stdout fd is duped away at import
time and sys.stdout is repointed at stderr so that a stray print() from any
library can never corrupt a message.
"""

import functools
import glob
import hashlib
import json
import math
import os
import platform
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time

import self_update
import updates
import vlog
import ytdlp_update

HOST_VERSION = "1.10.0"

# ---------------------------------------------------------------------------
# Wire
# ---------------------------------------------------------------------------

# Launched through pythonw.exe there may be no usable stderr at all, so make
# sure there is always somewhere safe for stray output to land.
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w")

if sys.platform == "win32":
    import msvcrt
    for stream in (sys.stdin, sys.stdout):
        try:
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
        except (AttributeError, OSError, ValueError):
            pass

_RAW_OUT = os.fdopen(os.dup(sys.stdout.fileno()), "wb", 0)
_RAW_IN = sys.stdin.buffer
sys.stdout = sys.stderr  # anything that prints goes to the browser log, not the wire

_WRITE_LOCK = threading.Lock()


def send(obj):
    data = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    with _WRITE_LOCK:
        try:
            _RAW_OUT.write(struct.pack("<I", len(data)))
            _RAW_OUT.write(data)
            _RAW_OUT.flush()
        except (BrokenPipeError, ValueError):
            os._exit(0)


def read_message():
    header = _RAW_IN.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("<I", header)
    if length == 0 or length > 64 * 1024 * 1024:
        return None
    body = _RAW_IN.read(length)
    if len(body) < length:
        return None
    return json.loads(body.decode("utf-8"))


CONTEXT = threading.local()   # .ref: which download or lookup this thread works on


def log(*parts, level="INFO"):
    vlog.write(level, " ".join(str(p) for p in parts), getattr(CONTEXT, "ref", None),
               getattr(CONTEXT, "private", False))


def failed(what, exc, message):
    """Log an exception. Returns the message for the user, with its log code."""
    code = vlog.failure(what, exc, getattr(CONTEXT, "ref", None), getattr(CONTEXT, "private", False))
    return f"{message[:400]} ({code})"


# "python -c" and Windows' search for programs look in the current folder first.
# The browser decides what that is, so do not stay in it.
os.chdir(os.path.dirname(os.path.abspath(__file__)))


# ---------------------------------------------------------------------------
# Environment discovery
# ---------------------------------------------------------------------------

NO_WINDOW = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0



def load_ytdlp():
    """Import the newest self-updated yt-dlp, falling back to pip's copy."""
    for path in ytdlp_update.installed() + [None]:
        if path:
            sys.path.insert(0, path)
        try:
            import yt_dlp
            return yt_dlp
        except Exception as exc:  # noqa: BLE001
            log("cannot load yt-dlp from", path or "site-packages", exc)
            if path:
                sys.path.remove(path)
            for name in [m for m in sys.modules if m.split(".")[0] == "yt_dlp"]:
                del sys.modules[name]
    return None


yt_dlp = load_ytdlp()
HAVE_LIB = yt_dlp is not None


def refresh_path():
    """Add the folders that joined PATH after the browser was started.

    A program keeps the PATH it began with, so without this ffmpeg stays
    "missing" until the next sign-in when it was installed a minute ago.
    """
    import winreg
    have = os.environ.get("PATH", "").split(os.pathsep)
    known = {p.rstrip("\\").lower() for p in have}
    for root, key in (
        (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
        (winreg.HKEY_CURRENT_USER, "Environment"),
    ):
        try:
            with winreg.OpenKey(root, key) as k:
                value = os.path.expandvars(winreg.QueryValueEx(k, "Path")[0])
        except OSError:
            continue
        for p in value.split(os.pathsep):
            if p and p.rstrip("\\").lower() not in known:
                known.add(p.rstrip("\\").lower())
                have.append(p)
    os.environ["PATH"] = os.pathsep.join(have)


if sys.platform == "win32":
    refresh_path()

# VidGrab-Setup.exe brings its own ffmpeg and Node, next to this folder.
if os.path.isdir(self_update.TOOLS):
    os.environ["PATH"] = self_update.TOOLS + os.pathsep + os.environ.get("PATH", "")


def which(name):
    from shutil import which as _which
    return _which(name) or (_which(name + ".exe") if sys.platform == "win32" else None)


YTDLP_BIN = which("yt-dlp")
FFMPEG_BIN = which("ffmpeg")
FFPROBE_BIN = which("ffprobe")


def ytdlp_version():
    if HAVE_LIB:
        try:
            return yt_dlp.version.__version__
        except Exception:
            return "library"
    if YTDLP_BIN:
        try:
            out = subprocess.run([YTDLP_BIN, "--version"], capture_output=True, text=True,
                                 timeout=20, creationflags=NO_WINDOW)
            return out.stdout.strip() or None
        except Exception:
            return None
    return None


def default_dir():
    return os.path.join(os.path.expanduser("~"), "Downloads", "VidGrab")


def resolve_outdir(requested):
    d = requested.strip() if isinstance(requested, str) and requested.strip() else default_dir()
    d = os.path.expanduser(d)
    if not os.path.isabs(d):
        raise RuntimeError("The download folder has to be a full path.")
    os.makedirs(d, exist_ok=True)
    return d


# ---------------------------------------------------------------------------
# Format selection
# ---------------------------------------------------------------------------

def video_format_spec():
    """Which streams to combine. How good is up to video_format_sort.

    Descriptions for blind viewers are a separate audio track on some sites and
    otherwise look just like the normal one. A silent video is better than none.
    """
    return "bv*+ba[format_id!*=?escription]/bv*+ba/b/bv*"


def video_format_sort(quality):
    """quality is "best" or a resolution such as 1080.

    Resolution decides, then the codec: H.264 where the site has it at that
    size, because everything plays it. "res" is the shorter side, so a vertical
    1080x1920 video counts as 1080p.
    """
    res = "res" if quality in ("best", None) else f"res:{int(quality)}"
    return [res, "fps", "vcodec:h264", "acodec:aac"]


def choose_like_the_player(ydl, played):
    """Get yt-dlp to fetch the sound where a playlist keeps it apart.

    Without a CODECS entry yt-dlp takes a stream for complete, and drops the
    separate sound as one too many: the result is a silent video. Of several
    sound tracks (languages) the one that was playing goes first.
    """
    choose = ydl.format_selector
    heard = played.get("heard") or []

    def select(ctx):
        formats = ctx["formats"]
        apart = {f.get("manifest_url") for f in formats if f.get("vcodec") == "none"} - {None}
        for f in formats:
            if f.get("height") and f.get("acodec") is None and f.get("vcodec") != "none" and f.get("manifest_url") in apart:
                f["acodec"] = "none"
        was_heard = lambda f: f.get("vcodec") == "none" and f.get("url") in heard
        return choose({**ctx, "formats": sorted(formats, key=was_heard)})   # the last one is the best

    ydl.format_selector = select


def _profiles_ini_paths(root):
    """Yield profile directories listed in a Mozilla-style profiles.ini."""
    ini = os.path.join(root, "profiles.ini")
    if not os.path.exists(ini):
        return
    import configparser
    parser = configparser.ConfigParser()
    try:
        parser.read(ini, encoding="utf-8")
    except Exception:
        return
    default_first = []
    others = []
    for section in parser.sections():
        if not section.lower().startswith("profile"):
            continue
        path = parser.get(section, "Path", fallback=None)
        if not path:
            continue
        is_rel = parser.get(section, "IsRelative", fallback="1") == "1"
        full = os.path.join(root, path.replace("/", os.sep)) if is_rel else path
        if not os.path.isdir(full):
            continue
        if parser.get(section, "Default", fallback="0") == "1":
            default_first.append(full)
        else:
            others.append(full)
    for p in default_first + others:
        yield p


def detect_browser_profile():
    """Find a Firefox-family profile with a cookie store, Zen included.

    Returns the 4-tuple yt-dlp's cookiesfrombrowser expects, or None.
    """
    if sys.platform == "win32":
        roots = [os.path.join(os.environ.get("APPDATA", ""), "zen"),
                 os.path.join(os.environ.get("APPDATA", ""), "Mozilla", "Firefox")]
    elif sys.platform == "darwin":
        base = os.path.expanduser("~/Library/Application Support")
        roots = [os.path.join(base, "zen"), os.path.join(base, "Firefox")]
    else:
        roots = [os.path.expanduser("~/.zen"), os.path.expanduser("~/.mozilla/firefox")]

    for root in roots:
        if not os.path.isdir(root):
            continue
        for profile in _profiles_ini_paths(root):
            if os.path.exists(os.path.join(profile, "cookies.sqlite")):
                return ("firefox", profile, None, None)
    return None


def is_manifest(cand):
    return cand["stream"] == "manifest" or bool(re.search(r"\.(m3u8|mpd)(\?|#|$)", cand["url"], re.I))


def sanitize_title(text):
    """Make an arbitrary page title safe for both a filename and an outtmpl."""
    if not text:
        return None
    text = re.sub(r"[\x00-\x1f]", "", str(text))
    text = re.sub(r'[<>:"/\\|?*]', "-", text)          # illegal on Windows
    text = re.sub(r"\s+", " ", text).strip(" .-")
    return text[:120].replace("%", "%%") or None        # literal in an outtmpl


def folder_name(title):
    """A list's title as the name of one folder, never a path out of its parent."""
    name = (sanitize_title(title) or "").replace("%%", "%")[:80].strip(" .-")
    if re.fullmatch(r"(?i)(con|prn|aux|nul|com\d|lpt\d)(\..*)?", name):
        name = f"_{name}"
    return name


def short_id(video_id):
    """Keep the id part of a filename within what Windows accepts.

    For a bare stream the id is the last part of its address, and signed links
    run to hundreds of characters. The hash keeps two of them apart when they
    start the same.
    """
    video_id = str(video_id or "video")
    if len(video_id) <= 40:
        return video_id
    return f"{video_id[:20]}-{hashlib.sha1(video_id.encode('utf-8')).hexdigest()[:10]}"


def origin_of(url):
    return "/".join((url or "").split("/")[:3])


def session_opts(cand, cookies=None):
    """Page context that turns 403 / login-required into a real download."""
    # YouTube needs a JavaScript runtime; yt-dlp only looks for deno by default.
    opts = {"js_runtimes": {"deno": {}, "node": {}},
            "logger": vlog.YtdlpLogger(getattr(CONTEXT, "ref", None), getattr(CONTEXT, "private", False))}
    referer = cand["referer"]
    if referer:
        headers = {"Referer": referer}
        # A player fetching HLS from a CDN also sends Origin, and segment CDNs
        # commonly check it. Browsers never send it for the page itself, and
        # some sites (CBS) refuse a page request that has it.
        if is_manifest(cand) and origin_of(cand["url"]) != origin_of(referer):
            headers["Origin"] = origin_of(referer)
        opts["http_headers"] = headers
    if cookies == "auto":   # a list of them comes from Chrome: see add_cookies()
        found = detect_browser_profile()
        if found:
            opts["cookiesfrombrowser"] = found
        else:
            log("browser session requested but no profile with cookies.sqlite was found")
    return opts


def add_cookies(ydl, cookies):
    """Cookies the extension sent along, for browsers whose store is locked."""
    if not isinstance(cookies, list):
        return
    from http.cookiejar import Cookie
    for c in cookies:
        dotted = c["domain"].startswith(".")
        ydl.cookiejar.set_cookie(Cookie(
            0, c["name"], c["value"], None, False, c["domain"], dotted, dotted, c["path"], True,
            c["secure"], c["expires"], c["expires"] is None, None, None, {}))


def common_opts(outdir, title_hint=None, number=None):
    # A sniffed stream carries no real metadata - yt-dlp names it after the
    # manifest ("pl.m3u8" -> "pl [pl].mp4"). The page title is far better.
    name = sanitize_title(title_hint)
    template = f"{name} [%(id)s].%(ext)s" if name else "%(title).120s [%(id)s].%(ext)s"
    if number:   # its place in the list it came from
        template = f"{number} - {template}"
    return {
        "noplaylist": True,
        "playlist_items": "1",   # the page's other videos are not wanted
        "socket_timeout": 20,
        "outtmpl": os.path.join(outdir.replace("%", "%%"), template),
        "windowsfilenames": sys.platform == "win32",
        "restrictfilenames": False,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "consoletitle": False,
        "color": "no_color",
        "retries": 5,
        "fragment_retries": 10,
        # Windows throws a transient FileNotFoundError on .part-FragNN temp
        # files when an on-access virus scanner or another writer holds them.
        # yt-dlp will retry the open instead of aborting the whole download.
        "file_access_retries": 10,
        "concurrent_fragment_downloads": 4,
        "ignoreerrors": False,
        "nocheckcertificate": False,
    }


# ---------------------------------------------------------------------------
# Probe
# ---------------------------------------------------------------------------

def resolution(fmt):
    """The "1080" in 1080p: the shorter side, also for vertical video."""
    sides = [n for n in (fmt.get("width"), fmt.get("height")) if n]
    return min(sides) if fmt.get("height") else None


def first_entry(info):
    if info.get("_type") != "playlist":
        return info
    entries = [e for e in (info.get("entries") or []) if e]
    if not entries:
        raise RuntimeError("No downloadable media found at that address.")
    return entries[0]


def summarize(raw):
    """Turn a yt-dlp info dict into the compact shape the UI wants."""
    formats = raw.get("formats") or []
    by_height = {}
    for f in formats:
        if f.get("vcodec") == "none":   # None only means the site did not say
            continue
        h = resolution(f)
        if not h:
            continue
        by_height[h] = f    # sorted as for a download, so the last one is what comes

    video_formats = []
    for h in sorted(by_height, reverse=True):
        f = by_height[h]
        size = f.get("filesize") or f.get("filesize_approx")
        approx = not f.get("filesize")
        if not size and f.get("tbr") and raw.get("duration"):
            size = int(f["tbr"] * 1000 / 8 * raw["duration"])
        # Video-only streams under-report; add a rough audio track allowance.
        if size and f.get("acodec") in (None, "none") and raw.get("duration"):
            size += int(raw["duration"] * 128 * 1000 / 8)
        video_formats.append({
            "height": h,
            "fps": f.get("fps"),
            "vcodec": (f.get("vcodec") or "").split(".")[0] or None,
            "filesize": size,
            "approx": approx,
        })

    thumb = raw.get("thumbnail")
    if not thumb:
        thumbs = raw.get("thumbnails") or []
        thumb = thumbs[-1].get("url") if thumbs else None

    return {
        "id": raw.get("id"),
        "title": raw.get("title") or raw.get("fulltitle") or "Untitled",
        "uploader": raw.get("uploader") or raw.get("channel") or raw.get("uploader_id"),
        "duration": raw.get("duration"),
        "thumbnail": thumb,
        "extractor": raw.get("extractor_key"),
        "bestHeight": video_formats[0]["height"] if video_formats else None,
        "subtitles": subtitle_tracks(raw) if HAVE_LIB else [],
        "videoFormats": video_formats,
        "webpage_url": raw.get("webpage_url"),
    }


# ---------------------------------------------------------------------------
# Subtitles
#
# A choice is a language code such as "tr", or "auto:tr": the ones a person
# wrote if there are any, else those the site made by speech recognition.
#
# They are added after the download, so that a site which refuses them costs
# the subtitles and not the video.
# ---------------------------------------------------------------------------

SUBTITLE_TYPES = ("srt", "vtt", "ttml", "dfxp", "ass", "ssa")
SUBTITLE_CODECS = {".mp4": "mov_text", ".m4v": "mov_text", ".mov": "mov_text", ".mkv": "srt", ".webm": "webvtt"}


class NoSubtitles(RuntimeError):
    pass


def base_language(code):
    return re.split(r"[-_]", code.lower())[0]


def usable_subtitles(tracks):
    """Without chat replays and the like, which some sites file under subtitles."""
    return {lang: [f for f in formats or [] if f.get("ext") in SUBTITLE_TYPES]
            for lang, formats in (tracks or {}).items()
            if lang not in ("live_chat", "danmaku", "rechat", "comments")
            and any(f.get("ext") in SUBTITLE_TYPES for f in formats or [])}


def automatic_subtitles(info):
    """Those in the language that is spoken. YouTube also lists translations into
    150 others, but answers "too many requests" to whoever asks for one."""
    tracks = usable_subtitles(info.get("automatic_captions"))
    spoken = [k for k in tracks if k.endswith("-orig")] or \
             [k for k in tracks if k == info.get("language")] or \
             (list(tracks) if len(tracks) <= 3 else [])
    return {k: tracks[k] for k in spoken}


def subtitle_tracks(info):
    written = usable_subtitles(info.get("subtitles"))
    out = [{"lang": lang, "name": formats[0].get("name"), "page": page_rank(formats)} for lang, formats in written.items()]
    have = {base_language(lang) for lang in written}
    for key in automatic_subtitles(info):
        lang = key.removesuffix("-orig")
        if base_language(lang) not in have:
            have.add(base_language(lang))
            out.append({"lang": f"auto:{lang}", "auto": True})
    return out[:200]


def add_page_subtitles(info, cand):
    """The subtitles the player on the page has, which yt-dlp does not know of.

    "page" is their rank, on those that were loaded: the first is most likely
    what the viewer was reading.
    """
    tracks = (cand.get("played") or {}).get("tracks") or []
    if not tracks or not (cand["stream"] or info.get("extractor_key") in ("Generic", "HTML5MediaEmbed")):
        return
    subs = {lang: list(formats) for lang, formats in (info.get("subtitles") or {}).items()}
    known = {f.get("url"): f for formats in subs.values() for f in formats}
    for rank, t in enumerate(tracks):
        entry = known.get(t["url"]) if t["url"] else None
        if not entry:
            entry = {"ext": t["ext"], "name": t["name"]}
            if t["text"]:
                entry["data"] = t["text"]
            else:
                entry.update(url=t["url"], http_headers={**(info.get("http_headers") or {}),
                                                         **({"Referer": t["referer"]} if t["referer"] else {})})
                if is_manifest({"url": t["url"], "stream": t["kind"]}):
                    entry["protocol"] = "m3u8_native"
            lang, n = t["lang"], 2
            while lang in subs:
                lang, n = f"{t['lang']}-{n}", n + 1
            subs[lang] = [entry]
        if t["loaded"]:
            entry["page"] = rank
    info["subtitles"] = subs


def page_rank(formats):
    return min((f["page"] for f in formats if f.get("page") is not None), default=None)


def choose_subtitle(info, wanted):
    """-> (language, automatic?, formats) or None"""
    if wanted == "page":
        ranked = [(page_rank(formats), lang, formats) for lang, formats in usable_subtitles(info.get("subtitles")).items()
                  if page_rank(formats) is not None]
        return next(((lang, False, formats) for _, lang, formats in sorted(ranked, key=lambda x: x[0])), None)
    auto, lang = wanted.startswith("auto:"), wanted.removeprefix("auto:")
    written, automatic = usable_subtitles(info.get("subtitles")), automatic_subtitles(info)
    for tracks, made in ((written, False), (automatic, True)) if auto else ((written, False),):
        for fits in (lambda k: k == f"{lang}-orig", lambda k: k == lang,
                     lambda k: base_language(k) == base_language(lang)):
            key = next((k for k in tracks if fits(k)), None)
            if key:
                return key.removesuffix("-orig"), made, tracks[key]
    return None


CUE_TIME = re.compile(r"(\d+):(\d\d):(\d\d)[,.](\d{3}) --> (\d+):(\d\d):(\d\d)[,.](\d{3})")


def one_at_a_time(srt):
    """Automatic subtitles overlap, line by line. MP4 has no such thing, so end
    each one when the next begins."""
    times = [[int(x) for x in m.groups()] for m in CUE_TIME.finditer(srt)]
    ms = [((a * 60 + b) * 60 + c) * 1000 + d for t in times for a, b, c, d in (t[:4], t[4:])]
    starts, ends = ms[::2], ms[1::2]
    for i, nxt in enumerate(starts[1:]):
        if starts[i] < nxt < ends[i]:
            ends[i] = nxt
    clock = lambda v: f"{v // 3600000:02}:{v // 60000 % 60:02}:{v // 1000 % 60:02},{v % 1000:03}"
    pairs = iter(zip(starts, ends))
    return CUE_TIME.sub(lambda m: "{} --> {}".format(*map(clock, next(pairs))), srt)


def run_ffmpeg(*args):
    proc = subprocess.run([FFMPEG_BIN, "-y", "-nostdin", "-loglevel", "error", *args], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          creationflags=NO_WINDOW)
    if proc.returncode:
        raise RuntimeError(f"ffmpeg: {proc.stderr.strip()[-300:]}")


def fetch_subtitle(ydl, info, wanted):
    """-> {"lang", "auto", "text"} with the text in SRT form"""
    if not FFMPEG_BIN:
        raise RuntimeError("ffmpeg is needed for subtitles.")
    found = choose_subtitle(info, wanted)
    if not found and wanted == "page":
        return None
    if not found:
        raise NoSubtitles("This video has none in the language you chose.")
    lang, auto, formats = found
    fmt = min(formats, key=lambda f: SUBTITLE_TYPES.index(f["ext"]))
    with tempfile.TemporaryDirectory(prefix="vidgrab-") as tmp:
        raw, srt = os.path.join(tmp, f"in.{fmt['ext']}"), os.path.join(tmp, "out.srt")
        if fmt.get("data") is not None:
            data = fmt["data"].encode("utf-8")
        else:
            ydl.dl(raw, {**fmt, "http_headers": fmt.get("http_headers") or info.get("http_headers")}, subtitle=True)
            with open(raw, "rb") as fh:
                data = fh.read()
        if fmt["ext"] in ("ttml", "dfxp"):
            text = yt_dlp.utils.dfxp2srt(data)
        else:
            try:
                text = data.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = data.decode("cp1252", "replace")
            with open(raw, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text)
            run_ffmpeg("-i", raw, "-f", "srt", srt)
            with open(srt, encoding="utf-8") as fh:
                text = fh.read()
    if wanted == "page" and re.search(r"#xywh=|^\S+\.(?:jpe?g|png|webp)\s*$", text, re.M | re.I):
        # The pictures above the seek bar. The next one may be the subtitles.
        info["subtitles"] = {k: v for k, v in info["subtitles"].items() if k != lang}
        return fetch_subtitle(ydl, info, wanted)
    if not CUE_TIME.search(text):
        raise RuntimeError("The site sent an empty file.")
    return {"lang": lang, "auto": auto, "text": one_at_a_time(text) if auto else text}


def remux(path, *args, ext=None, run=run_ffmpeg, keep=False):
    """Rewrite a finished file with ffmpeg; it is input 0. All or nothing.
    -> its path, which is a new one if it gets another ending. keep: then the
    old one stays, because it was there before this download"""
    root, old = os.path.splitext(path)
    final = root + (ext or old)
    out = f"{root}.vidgrab-tmp{ext or old}"

    def insist(action, *names):
        for attempt in range(10):   # a virus scanner may be looking at it
            try:
                return action(*names)
            except PermissionError:
                if attempt == 9:
                    raise
                time.sleep(0.3)

    try:
        run("-i", path, *args, out)
        insist(os.replace, out, final)
        if final != path and not keep:
            insist(os.remove, path)
        return final
    finally:
        if os.path.exists(out):
            insist(os.remove, out)


# The graphics chip first: several times faster, and the computer stays usable.
ENCODERS = (
    ("h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "24", "-b:v", "0"),
    ("h264_qsv", "-global_quality", "23"),
    ("h264_amf", "-rc", "cqp", "-qp_i", "21", "-qp_p", "23"),
    ("h264_videotoolbox", "-q:v", "65"),
    ("libx264", "-preset", "veryfast", "-crf", "21"),
)
BURNT = "VidGrab: subtitles in the picture"   # the mark on such a video track


@functools.lru_cache(maxsize=1)
def encoders():
    """Those that work here. ffmpeg lists them all, whatever the computer has."""
    def works(args):
        try:
            run_ffmpeg("-f", "lavfi", "-i", "color=s=640x360:d=0.2", "-pix_fmt", "yuv420p", "-c:v", *args, "-f", "null", "-")
            return True
        except RuntimeError:
            return False
    chip = next((e for e in ENCODERS[:-1] if works(e)), None)
    return [e for e in (chip, ENCODERS[-1]) if e]


def picture(path):
    """What ffprobe says about the video track"""
    if not FFPROBE_BIN:
        return {}
    proc = subprocess.run([FFPROBE_BIN, "-v", "error", "-select_streams", "v:0", "-show_entries",
                           "stream=color_transfer:stream_tags", "-of", "json", path], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    try:
        return (json.loads(proc.stdout).get("streams") or [{}])[0]
    except ValueError:
        return {}


def is_burnt(path):
    return BURNT in {str(v) for v in (picture(path).get("tags") or {}).values()}


def burn_subtitle(job_id, path, sub, progress):
    """Draw it on the picture, so every player shows it. -> the new path"""
    if picture(path).get("color_transfer") in ("smpte2084", "arib-std-b67"):
        raise RuntimeError("not possible for HDR video")
    seconds = max(tracks_in(path).values(), default=0)

    with tempfile.TemporaryDirectory(prefix="vidgrab-") as tmp:
        with open(os.path.join(tmp, "s.srt"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(sub["text"])

        def run(*args):
            started = time.time()
            with open(os.path.join(tmp, "errors"), "w+", encoding="utf-8", errors="replace") as errors:
                # In the folder of the subtitles: a path in a filter needs three kinds of quoting.
                proc = subprocess.Popen(
                    [FFMPEG_BIN, "-y", "-nostdin", "-loglevel", "error", "-progress", "pipe:1", "-nostats", *args],
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors, text=True, cwd=tmp,
                    creationflags=NO_WINDOW | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0))
                with JOBS_LOCK:
                    PROCS[job_id] = proc   # "cancel" ends it
                try:
                    for line in proc.stdout:
                        at = re.match(r"out_time_us=(\d+)", line)
                        if at and seconds:
                            part = min(1, int(at[1]) / 1e6 / seconds)
                            progress(part, (time.time() - started) * (1 - part) / part if part > 0.01 else None)
                        if CANCELED.get(job_id):
                            break
                finally:
                    if CANCELED.get(job_id):
                        proc.kill()
                    proc.stdout.close()
                    proc.wait()
                    with JOBS_LOCK:
                        PROCS.pop(job_id, None)
                if CANCELED.get(job_id):
                    raise Canceled()
                if proc.returncode:
                    errors.seek(0)
                    raise RuntimeError(f"ffmpeg: {errors.read().strip()[-300:]}")

        ext = os.path.splitext(path)[1].lower()
        for encoder in encoders():
            try:
                return remux(os.path.abspath(path), "-map", "0:v:0", "-map", "0:a?", "-vf", "subtitles=s.srt",
                             "-pix_fmt", "yuv420p", "-c:v", *encoder, "-c:a", "copy", "-metadata:s:v:0", f"handler_name={BURNT}",
                             *(() if ext == ".mkv" else ("-movflags", "+faststart")),
                             ext=None if ext in (".mp4", ".mkv", ".mov", ".m4v") else ".mp4", run=run)
            except RuntimeError as exc:   # too large for the chip, say
                if encoder == encoders()[-1]:
                    raise
                log(encoder[0], "failed:", exc, level="WARN")


def write_subtitle(path, sub):
    with open(f"{os.path.splitext(path)[0]}.{sub['lang']}.srt", "w", encoding="utf-8", newline="\n") as fh:
        fh.write(sub["text"])


def add_subtitle(path, sub, keep_file, mkv=False, keep=False):
    """Put it into the finished video, and next to it if asked. -> its path

    As a track that can be turned off. In an MKV most players show it by
    themselves; in an MP4 many (VLC) ignore the mark that asks for that.
    """
    root, ext = os.path.splitext(path)
    if mkv:
        ext = ".mkv"
    codec = SUBTITLE_CODECS.get(ext.lower())
    if keep_file or not codec:
        write_subtitle(path, sub)
    if not codec:
        return path
    code = yt_dlp.utils.ISO639Utils.short2long(base_language(sub["lang"])) or base_language(sub["lang"])
    with tempfile.TemporaryDirectory(prefix="vidgrab-") as tmp:
        srt = os.path.join(tmp, "s.srt")
        with open(srt, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(sub["text"])
        # -0:s: when it is done again, the old ones go.
        return remux(path, "-i", srt, "-map", "0", "-map", "-0:s", "-map", "1:0", "-dn", "-ignore_unknown",
              "-c", "copy", "-c:s", codec, "-metadata:s:s:0", f"language={code}", "-disposition:s:0", "default", ext=ext, keep=keep)


# ---------------------------------------------------------------------------
# Lists: playlists, channels, posts with several videos
# ---------------------------------------------------------------------------

MAX_LIST = 1000


@functools.lru_cache(maxsize=256)
def is_list(url):
    """Is this address known to be a list, going by yt-dlp's extractor for it?"""
    if not HAVE_LIB or not web(url) or re.match(r"https?://[^/?#]+/?(?:[?#]|$)", url):
        return False   # a front page is not a list anyone wants all of
    try:
        from yt_dlp.extractor import gen_extractor_classes
        for ie in gen_extractor_classes():
            if ie.IE_NAME != "generic" and ie.suitable(url):
                return "search" not in ie.IE_NAME and (ie.IE_NAME == "youtube:tab" or ie._RETURN_TYPE == "playlist")
    except Exception as exc:  # noqa: BLE001 - yt-dlp internals; only the offer is lost
        log("cannot tell whether this is a list:", exc, level="WARN")
    return False


def list_videos(url, referer=None, cookies=None):
    if not HAVE_LIB:
        raise RuntimeError("Lists need the yt-dlp Python package. Run: pip install yt-dlp")
    cand = {"url": url, "referer": referer, "stream": None}

    def read(address):
        opts = {"quiet": True, "no_warnings": True, "socket_timeout": 20, "skip_download": True, "color": "no_color",
                "extract_flat": "in_playlist", "playlist_items": f"1:{MAX_LIST + 1}"}
        opts.update(session_opts({**cand, "url": address}, cookies))
        with yt_dlp.YoutubeDL(opts) as ydl:
            add_cookies(ydl, cookies)
            return ydl.extract_info(address, download=False)

    entries = []

    def collect(info, address, group, depth):
        found = [(n, e) for n, e in enumerate(info.get("entries") or [], 1) if e]
        inner = [e for _, e in found if e.get("_type") in ("url", "url_transparent") and is_list(e.get("url"))]
        if len(inner) > 5 or (inner and depth):
            raise RuntimeError("This page is a list of playlists. Open one of them first.")
        for n, e in found:
            if len(entries) > MAX_LIST:
                return
            # A channel's front page: its videos, shorts and live tabs.
            if e.get("_type") == "playlist" or e in inner:
                collect(e if e.get("entries") else read(e["url"]), e.get("webpage_url") or e.get("url"),
                        e.get("title"), depth + 1)
                continue
            link = web(e.get("url")) if e.get("_type") in ("url", "url_transparent") else None
            title = str(e.get("title") or "").strip()
            if not title and link:
                title = re.sub(r"[-_]+", " ", link.split("?")[0].rstrip("/").rsplit("/", 1)[-1])
            entry = {"url": link or address, "id": str(e.get("id") or "")[:300], "title": title[:150] or "Untitled",
                     "duration": e.get("duration")}
            if not link:   # no address of its own: the n-th video of that page
                entry["item"] = n
            if group:
                entry["group"] = str(group)[:80]
            thumbs = [t["url"] for t in e.get("thumbnails") or [] if web(t.get("url"))]
            if thumbs or web(e.get("thumbnail")):
                entry["thumbnail"] = thumbs[0] if thumbs else e["thumbnail"]
            if title in ("[Private video]", "[Deleted video]") or e.get("live_status") == "is_upcoming":
                entry["off"] = True
            entries.append(entry)

    info = read(url)
    collect(info, url, None, 0)
    if not entries:
        if re.search(r"[?&]list=RD", url):
            raise RuntimeError("YouTube makes this mix up as you go, so there is no fixed list to download.")
        raise RuntimeError("There is only one video here, or the list is private.")
    more = len(entries) > MAX_LIST
    del entries[MAX_LIST:]
    if len(entries) > 300:   # the browser takes 1 MB per message
        for e in entries:
            e.pop("thumbnail", None)
    title = str(info.get("title") or info.get("uploader") or "Playlist")
    return {"title": title[:200], "url": url, "entries": entries, "more": more}


def already_there(outdir, video_id, mode):
    """The finished file of this video, whatever number the list gave it then."""
    if not video_id:
        return None
    end = tuple(f"[{short_id(video_id)}].{ext}" for ext in (("mp3",) if mode == "mp3" else ("mp4", "mkv")))
    with os.scandir(outdir) as files:
        return next((f.path for f in files if f.name.endswith(end) and f.stat().st_size), None)


# ---------------------------------------------------------------------------
# What to try, in which order
#
# The address under the pointer is not always the one yt-dlp can read: a
# player's frame may say less than the tab around it, and plenty of sites have
# no extractor or a broken one. Then the streams the browser was seen loading
# are the answer.
# ---------------------------------------------------------------------------

class PreferStream(Exception):
    """yt-dlp only guessed, and the browser knows what is really playing."""

    def __init__(self, title):
        super().__init__(title)
        self.title = title


class Incomplete(RuntimeError):
    def __init__(self, missing, total):
        super().__init__(f"The site refused {missing} of the video's {total} pieces, so it would be "
                         "incomplete. Try another quality, or try again later.")


class SkipCounter:
    """yt-dlp logger. A piece the server refuses is skipped with nothing but a
    message, and the download still counts as finished."""

    def __init__(self, logger):
        self.skipped = 0
        self.logger = logger

    def count(self, level, message):
        if "Skipping fragment" in message:
            self.skipped += 1
        getattr(self.logger, level)(message)

    def debug(self, message):
        self.count("debug", message)

    def info(self, message):
        self.count("info", message)

    def warning(self, message):
        self.count("warning", message)

    def error(self, message):
        self.count("error", message)


def patience(skips, check, tell=lambda seconds: None):
    """Options for asking again after a pause.

    A busy server refuses for a few seconds. yt-dlp's ten attempts are over in
    one, and then the piece is missing. tell: hears how long it will still be,
    because a bar that stands still looks broken.
    """
    def pause(longest):
        def wait(n):
            # Not when pieces are missing all over: that server means it.
            until = time.time() + (min(longest, 0.5 * 2 ** n) if skips.skipped < 5 else 0)
            told = None
            while (left := until - time.time()) > 0:
                check()
                if longest > 1 and math.ceil(left) != told:
                    told = math.ceil(left)
                    tell(told)
                time.sleep(0.1)
            return 0
        return wait
    # file_access: a virus scanner may hold a new file for a second or two.
    return {"fragment_retries": 10,
            "retry_sleep_functions": {"fragment": pause(15), "http": pause(2), "file_access": pause(1)}}


class AlreadyRunning(RuntimeError):
    def __init__(self):
        super().__init__("This video is being downloaded already. Wait for that one to finish.")


class NoPicture(RuntimeError):
    def __init__(self):
        super().__init__("That stream has sound but no picture.")


@functools.lru_cache(maxsize=256)
def has_extractor(url):
    """Does yt-dlp know this address, beyond its generic page scan?"""
    try:
        from yt_dlp.extractor import gen_extractor_classes
        return any(ie.IE_NAME != "generic" and ie.suitable(url) for ie in gen_extractor_classes())
    except Exception:  # noqa: BLE001 - yt-dlp internals; only the order suffers
        return False


def variants(url):
    """The address itself plus rewrites of it that yt-dlp reads better."""
    out = [url]
    m = re.match(r"https?://(?:www\.)?vimeo\.com/(?:[a-z]{2}/)?(\d+)(?:/([0-9a-f]+))?/?(?:[?#]|$)", url)
    if m:   # the page wants a login, its public player does not
        out.append(f"https://player.vimeo.com/video/{m[1]}" + (f"?h={m[2]}" if m[2] else ""))
    # bilibili.com/tr/video/... : a translated page of a known site
    plain = re.sub(r"^(https?://[^/]+)/[a-z]{2}(?:[-_][A-Za-z]{2,4})?(?=/.)", r"\1", url)
    if plain != url and not has_extractor(url) and has_extractor(plain):
        out.append(plain)
    return out


RESOLVED = {}   # (url, page) -> the candidate that worked, so a download follows its probe


def candidates(url, referer=None, page=None, streams=None, stream=None):
    if stream:   # picked from the list of detected streams: exactly this one
        return [{"url": url, "referer": referer, "stream": stream}]
    known, unknown = [], []
    for u in variants(url):
        (known if has_extractor(u) else unknown).append({"url": u, "referer": referer, "stream": None})
    late = []
    if page and page != url:
        for u in variants(page):
            (known if has_extractor(u) else late).append({"url": u, "referer": page, "stream": None})
    seen = [{"url": s["url"], "referer": s.get("referer") or referer, "stream": s["kind"],
             "sure": s.get("sure")} for s in streams or []]
    out = known + unknown + seen + late
    won = RESOLVED.get((url, page))
    if won and any(c["url"] == won["url"] for c in out):
        out = [won] + [c for c in out if c["url"] != won["url"]]
    return out


def with_played(cands, played):
    return [{**c, "played": played or {}} for c in cands]


def guessed(info):
    return info.get("extractor_key") == "HTML5MediaEmbed"


def clean_title(info):
    title = info.get("title")
    # yt-dlp numbers the <video> tags of a page even when there is only one.
    return re.sub(r" \(1\)$", "", title) if title and guessed(info) else title


def check_guess(info, cand):
    """A bare <video> tag may be a teaser or another clip on the page."""
    if guessed(info) and cand.get("defer"):
        raise PreferStream(clean_title(info))


def try_each(cands, attempt, give_up=lambda exc: False):
    """Returns (candidate, result) of the first one that works."""
    queue = [dict(c) for c in cands]
    errors, title = [], None
    while queue:
        cand = queue.pop(0)
        cand["defer"] = not cand.get("final") and any(c["stream"] and c.get("sure") for c in queue)
        if cand["stream"] and title:
            cand["title"] = title
        try:
            return cand, attempt(cand)
        except PreferStream as exc:
            title = exc.title
            queue.append({**cand, "final": True})   # still better than nothing
        except Exception as exc:  # noqa: BLE001
            if give_up(exc):
                raise
            log("no luck with", cand["url"], "-", f"{type(exc).__name__}: {str(exc)[:500]}", level="WARN")
            errors.append(exc)
    telling = [e for e in errors if "Unsupported URL" not in str(e)]
    if telling:
        raise telling[0]
    raise RuntimeError("No video found on this page yet. Press play first, then try again.")


def extract(ydl, cand):
    # A stream's address can look like a page of the site it came from, and
    # that extractor is what failed in the first place.
    found = ydl.extract_info(cand["url"], download=False, force_generic_extractor=bool(cand["stream"]))
    info = first_entry(found)
    check_guess(info, cand)
    add_page_subtitles(info, cand)
    if found is not info and not guessed(info) and found.get("extractor_key") != "Generic":
        info["siblings"] = found.get("playlist_count")
    return info


def probe(url, referer=None, cookies=None, page=None, streams=None, page_title=None, played=None):
    if not HAVE_LIB and not YTDLP_BIN:
        raise RuntimeError("yt-dlp is not installed. Run: pip install yt-dlp")

    def attempt(cand):
        raw = (probe_lib if HAVE_LIB else probe_bin)(cand, cookies)
        formats = raw.get("formats") or []
        if cand["stream"] and formats and all(f.get("vcodec") == "none" for f in formats):
            raise NoPicture()
        out = summarize(raw)
        if (raw.get("siblings") or 0) > 1:
            out["list"] = cand["url"]
        out["title"] = clean_title(raw) or "Untitled"
        if cand["stream"]:
            out["title"] = cand.get("title") or page_title or out["title"]
        # The UI then also lists the streams seen on the page.
        out["guess"] = bool(cand["stream"]) or raw.get("extractor_key") in ("Generic", "HTML5MediaEmbed")
        return out

    streams = [s for s in streams or [] if s["kind"] != "audio"]
    cand, out = try_each(with_played(candidates(url, referer, page, streams), played), attempt)
    RESOLVED[(url, page)] = cand
    out["list"] = next((u for u in (page, referer, url) if u and is_list(u)), out.get("list"))
    return out


def probe_lib(cand, cookies):
    opts = {"noplaylist": True, "quiet": True, "no_warnings": True, "socket_timeout": 20,
            "skip_download": True, "playlist_items": "1", "color": "no_color",
            "format_sort": video_format_sort("best"),
            "writesubtitles": True}   # some sites are only asked for them when wanted
    opts.update(session_opts(cand, cookies))
    with yt_dlp.YoutubeDL(opts) as ydl:
        add_cookies(ydl, cookies)
        return extract(ydl, cand)


def probe_bin(cand, cookies):
    args = [YTDLP_BIN, "-J", "--no-playlist", "--playlist-items", "1", "--no-warnings",
            "-S", ",".join(video_format_sort("best"))]
    if cand["referer"]:
        args += ["--referer", cand["referer"]]
    if cookies == "auto":
        found = detect_browser_profile()
        if found:
            args += ["--cookies-from-browser", f"firefox:{found[1]}"]
    args.append(cand["url"])

    proc = subprocess.run(
        args,
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=180, creationflags=NO_WINDOW,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError(clean_error(proc.stderr) or "yt-dlp could not read that address.")
    info = first_entry(json.loads(proc.stdout))
    check_guess(info, cand)
    return info


def clean_error(text):
    if not text:
        return None
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    message = next((l[6:].strip() for l in reversed(lines) if l.upper().startswith("ERROR:")),
                   lines[-1] if lines else None)
    if message:
        # "[site] <id>: reason; please report this issue on ..." - an id can be
        # hundreds of characters, and the reason is what matters.
        message = re.sub(r"^\[[^\]]+\] (?:[^\s:]+: )?", "", message)
        message = message.split("; please report this issue")[0]
        if "DRM protected" in message:
            message = "This video is copy-protected (DRM), so it cannot be downloaded."
    return message or None


# ---------------------------------------------------------------------------
# Download jobs
# ---------------------------------------------------------------------------

ACTIVE = set()         # jobIds with a running thread
WRITING = {}           # output path, without its ending -> the job that writes it
CANCELED = {}          # jobId -> "cancel" | "pause"
PROCS = {}             # jobId -> Popen (subprocess mode)
JOBS_LOCK = threading.Lock()


class Canceled(Exception):
    pass


def discard(paths):
    """Delete the partial files yt-dlp leaves next to each output path.

    Only names yt-dlp uses for unfinished work are touched, never a finished
    download: "x.mp4" itself is kept, "x [id].f137.mp4" (one half of an
    unmerged pair) is not.
    """
    doomed = []
    for path in paths or []:
        doomed += [path + ".part", path + ".ytdl"]
        doomed += glob.glob(glob.escape(path) + ".part-Frag*")
        if re.search(r"\]\.f[^.\\/]+\.\w+$", path):
            doomed.append(path)
    for path in doomed:
        for _ in range(10):   # a fragment thread may still be letting go of it
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
            except OSError:
                time.sleep(0.2)
                continue
            break


def emit(job_id, event, **kw):
    send({"event": event, "jobId": job_id, **kw})


def _stage_percent(stage, pct):
    """Map a per-stream percentage onto one continuous 0-100 bar.

    A DASH download fetches video then audio then merges; a pre-muxed format
    is a single stream and must not stop short of the end of the bar.
    """
    if stage == "single":
        return pct * 0.98
    if stage == "video":
        return pct * 0.85
    if stage == "audio":
        return 85 + pct * 0.12
    if stage in ("merging", "converting"):
        return 97 + pct * 0.02
    return pct


def _stage_for(info, mode):
    if mode == "mp3":
        return "audio"
    # "none": there is no such track. Nothing or "NA": the site does not say.
    vcodec, acodec = info.get("vcodec"), info.get("acodec")
    unknown = (None, "NA", "")
    if vcodec == "none":
        return "audio"
    if acodec == "none":
        return "video"
    if vcodec in unknown:
        return "single" if acodec in unknown else "audio"
    return "video" if acodec in unknown else "single"


def expected_size(info):
    """Combined size of the streams about to be fetched, 0 if any is unknown."""
    sizes = [f.get("filesize") or f.get("filesize_approx")
             for f in info.get("requested_formats") or [info]]
    return int(sum(sizes)) if all(sizes) else 0


def tracks_in(path):
    """{"video": seconds, "audio": seconds}, or {} when ffprobe cannot tell.
    A track without a length of its own gets that of the file."""
    if not FFPROBE_BIN or not path or not os.path.exists(path):
        return {}
    proc = subprocess.run([FFPROBE_BIN, "-v", "error", "-show_entries", "stream=codec_type,duration:format=duration",
                           "-of", "json", path], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=NO_WINDOW)
    try:
        found = json.loads(proc.stdout)
        seconds = float(found.get("format", {}).get("duration") or 0)
    except ValueError:
        return {}
    return {s.get("codec_type"): float(s.get("duration") or seconds) for s in found.get("streams") or [] if s.get("codec_type") in ("video", "audio")}


def find_sound(path, cand, info, cookies, others, hook):
    """A stream came without sound: get it from where the player got it.

    First the sound tracks in the same playlist, then whatever else the page
    was playing. Only one as long as the video counts, so that an ad's or
    another video's sound does not end up in it. -> was one added?
    """
    length = tracks_in(path).get("video") or 0
    played = cand.get("played") or {}
    own = [f for f in info.get("formats") or [] if f.get("vcodec") == "none" and f.get("acodec") != "none" and f.get("url")]
    own.sort(key=lambda f: f["url"] in (played.get("heard") or []))
    pictures = {f.get("url") for f in info.get("formats") or [] if f.get("height")}
    todo = [{"url": f["url"], "referer": cand["referer"], "stream": "manifest" if "m3u8" in (f.get("protocol") or "") else "audio"}
            for f in own[-1:]]
    todo += [{"url": u, "referer": cand["referer"], "stream": "manifest"} for u in reversed(played.get("heard") or [])]
    todo += [{"url": s["url"], "referer": s.get("referer") or cand["referer"], "stream": s["kind"]} for s in others]
    tried, trouble = pictures | {cand["url"]}, None
    for src in todo:
        if src["url"] in tried or len(tried) - len(pictures) > 6:
            continue
        tried.add(src["url"])
        with tempfile.TemporaryDirectory(prefix="vidgrab-", ignore_cleanup_errors=True) as tmp:
            def fetch(name, **more):
                opts = {**common_opts(tmp), **session_opts(src, cookies), "progress_hooks": [hook],
                        "outtmpl": os.path.join(tmp.replace("%", "%%"), f"{name}.%(ext)s"), "format": "ba/b", **more}
                skips = opts["logger"] = SkipCounter(opts["logger"])
                opts.update(patience(skips, lambda: hook({})))
                with yt_dlp.YoutubeDL(opts) as ydl:
                    add_cookies(ydl, cookies)
                    ydl.extract_info(src["url"], force_generic_extractor=True)
                if skips.skipped:
                    raise RuntimeError(f"The site refused {skips.skipped} pieces of the sound.")
                file = next(iter(glob.glob(os.path.join(glob.escape(tmp), f"{name}.*"))), None)
                return file, tracks_in(file)
            try:
                # The first piece tells what it is; another picture is not worth fetching whole.
                if src["stream"] == "manifest" and "audio" not in fetch("piece", test=True)[1]:
                    continue
                file, kinds = fetch("sound")
                if "audio" not in kinds or (length and abs(kinds["audio"] - length) > max(5, length * 0.03)):
                    continue
                remux(path, "-i", file, "-map", "0:v", "-map", "1:a:0", "-c", "copy")
                log("the sound was a stream of its own; added")
                return True
            except Canceled:
                raise
            except Exception as exc:  # noqa: BLE001 - there may be another
                trouble = exc
                log("no sound from", src["url"], "-", f"{type(exc).__name__}: {str(exc)[:300]}", level="WARN")
    if trouble:
        raise trouble
    return False


def download_lib(job_id, cand, mode, quality, outdir, temps, seen, cookies=None, title_hint=None, extra=None, others=()):
    url = cand["url"]
    extra = {} if extra is None else extra   # the caller reads "note" from it
    wants_subs = extra.get("subs") if mode != "mp3" else None
    subs_as = extra.get("subs_as")
    # base: bytes of the streams already finished, so that video + audio count
    # as one download.
    state = {"file": None, "title": None, "last": 0.0, "stage": "video",
             "base": 0, "expected": 0, "single": False, "pieces": 0, "aside": False,
             "plan": {}, "part": 0.0, "shown": 0.0, "done": None, "total": None}

    def show(stage, part=0.0, **kw):
        """part: how much of this step is done, 0 to 1"""
        plan = state["plan"]   # step -> its share of the bar, in order
        if stage not in plan:   # nobody knew that it would be needed
            steps = list(plan.items())
            at = list(plan).index(state["stage"]) + 1 if state["stage"] in plan else 0
            plan = state["plan"] = dict([*steps[:at], (stage, 3), *steps[at:]])
        steps = list(plan)
        at = steps.index(stage)
        # Never backwards: a stream's size is only guessed until its end.
        state["part"] = max(state["part"], part) if stage == state["stage"] else part
        state["stage"] = stage
        percent = (sum(plan[s] for s in steps[:at]) + plan[stage] * min(1, state["part"])) / sum(plan.values()) * 99
        state["shown"] = max(state["shown"], percent)
        emit(job_id, "progress", percent=round(state["shown"], 1), title=state["title"],
             stage=stage, steps=steps, step=at, part=round(min(1, state["part"]) * 100, 1), **kw)

    def make_plan(info, has_sub):
        """The steps ahead, with about how long each takes"""
        if mode == "mp3":
            return {"audio": 90, "converting": 10}
        pair = info.get("requested_formats") or []
        if len(pair) == 2:
            sizes = [f.get("filesize") or f.get("filesize_approx") or 0 for f in pair]
            sound = min(50, max(5, 97 * sizes[1] / sum(sizes))) if all(sizes) else 12
            plan = {"video": 97 - sound, "audio": sound, "merging": 2}
        else:
            plan = {"single": 97}
        if has_sub and subs_as == "burn":
            plan["burning"] = 65
        elif has_sub:
            plan["subtitles"] = 1
        elif subs_as == "mkv":
            plan["mkv"] = 1
        return plan

    def check_cancel():
        if CANCELED.get(job_id):
            raise Canceled()

    def progress_hook(d):
        if state["aside"]:   # that is the subtitle file
            return
        if d.get("filename") and d["filename"] not in temps:
            temps.append(d["filename"])
        check_cancel()
        state["pieces"] = max(state["pieces"], d.get("fragment_count") or 0)
        seen["bytes"] = max(seen["bytes"], d.get("downloaded_bytes") or 0)
        if d.get("status") == "finished":
            state["base"] += d.get("total_bytes") or d.get("downloaded_bytes") or 0
        if d.get("status") != "downloading":
            return
        info = d.get("info_dict") or {}
        # One file and nothing to merge: a plain link reports no codecs at all.
        stage = "single" if state["single"] and mode != "mp3" else _stage_for(info, mode)
        if stage == "single" and not state["single"]:
            stage = "video"   # of a pair, the first

        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes") or 0
        part = done / total if total else 0.0
        if d.get("fragment_count") and not d.get("total_bytes"):
            part = (d.get("fragment_index") or 0) / d["fragment_count"]
        all_done = state["base"] + done
        all_total = max(state["expected"], state["base"] + total) if total else state["expected"]
        state["done"], state["total"] = all_done, all_total or None
        if stage == state["stage"]:
            state["part"] = max(state["part"], part)

        now = time.time()
        if now - state["last"] < 0.25 and part < 1 and stage == state["stage"]:
            return
        state["last"] = now

        speed = d.get("speed")
        eta = d.get("eta")
        if speed and state["expected"]:
            eta = max(0, all_total - all_done) / speed
        show(stage, part,
             speed=(f"{speed / 1024 / 1024:.1f} MB/s" if speed else None),
             bps=speed, done=all_done, total=all_total or None, eta=eta)

    def pp_hook(d):
        check_cancel()
        name = (d.get("postprocessor") or "").lower()
        if d.get("status") != "started":
            return
        if "extractaudio" in name:
            show("converting")
        elif "merger" in name:
            show("merging")

    def post_hook(path):
        state["file"] = path

    opts = common_opts(outdir, title_hint, extra.get("number"))
    # Fetching an HLS/DASH manifest means hundreds of small temp files. Doing
    # that four at a time is where Windows file-access races actually bite,
    # and the throughput gain is small, so serialise them.
    if is_manifest(cand):
        opts["concurrent_fragment_downloads"] = 1
    opts.update({
        "progress_hooks": [progress_hook],
        "postprocessor_hooks": [pp_hook],
        "post_hooks": [post_hook],
    })
    opts.update(session_opts(cand, cookies))
    skips = opts["logger"] = SkipCounter(opts["logger"])
    opts.update(patience(skips, check_cancel, lambda seconds: show(
        state["stage"], state["part"], wait=seconds, done=state["done"], total=state["total"]) if state["plan"] else None))
    if extra.get("item"):
        opts.update(noplaylist=False, playlist_items=str(extra["item"]))
    if wants_subs:
        opts["writesubtitles"] = True   # for the lookup; see "Subtitles" for the rest

    if mode == "mp3":
        kbps = int(quality) if str(quality).isdigit() else 192
        opts["format"] = "bestaudio/best"
        opts["final_ext"] = "mp3"   # so that a finished one is recognized
        opts["postprocessors"] = [
            {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": str(kbps)},
            {"key": "FFmpegMetadata"},
        ]
    else:
        opts["format"] = video_format_spec()
        opts["format_sort"] = video_format_sort(quality)
        opts["merge_output_format"] = "mp4"
        opts["postprocessors"] = [{"key": "FFmpegMetadata"}]

    with yt_dlp.YoutubeDL(opts) as ydl:
        add_cookies(ydl, cookies)
        choose_like_the_player(ydl, cand.get("played") or {})
        info = extract(ydl, cand)
        check_cancel()
        formats = info.get("formats") or []
        log("tracks:", sum(f.get("vcodec") != "none" for f in formats), "video,",
            sum(f.get("vcodec") == "none" for f in formats), "sound only,", len(info.get("subtitles") or {}), "subtitles,",
            len((cand.get("played") or {}).get("tracks") or []), "from the player; it also loaded",
            (cand.get("played") or {}).get("other") or "nothing unknown", level="DEBUG")
        if cand["stream"]:   # its own id is something like "playlist" or "chunk"
            info["id"] = hashlib.sha1(url.encode("utf-8")).hexdigest()[:8]
        info["id"] = short_id(info.get("id"))
        info["title"] = clean_title(info)
        if mode == "mp3":
            # The file that the sound is taken from is deleted afterwards. It must not
            # have the name of a video that somebody saved from the same page.
            for f in [info, *formats]:
                if f.get("ext") in ("mp4", "mkv"):
                    f["ext"] = "mka"
        state["title"] = title_hint or info.get("title")
        target = f"{os.path.splitext(ydl.prepare_filename(info))[0]}|{mode}".lower()
        with JOBS_LOCK:   # two at once would write over each other's pieces
            if WRITING.setdefault(target, job_id) != job_id:
                raise AlreadyRunning()
        state["expected"] = expected_size(info)
        state["single"] = not info.get("requested_formats")
        emit(job_id, "progress", percent=0.0, stage="starting", title=state["title"],
             total=state["expected"] or None, thumbnail=info.get("thumbnail"), source=url,
             height=resolution(info) if mode != "mp3" else None)

        sub = None
        if wants_subs:   # now, because the links to them do not last
            state["aside"] = True
            try:
                sub = fetch_subtitle(ydl, info, wants_subs)
            except NoSubtitles as exc:
                extra["note"] = f"No subtitles: {exc}"
            except Exception as exc:  # noqa: BLE001 - the video matters more
                extra["note"] = failed("subtitles failed", exc,
                                       f"Saved without subtitles: {clean_error(str(exc)) or type(exc).__name__}")
            state["aside"] = False
            check_cancel()
            ydl.params["writesubtitles"] = False
            for key in ("subtitles", "automatic_captions", "requested_subtitles"):
                info.pop(key, None)

        if mode != "mp3" and subs_as == "mkv":
            ydl.params["final_ext"] = "mkv"   # so that a finished one is recognized
        state["plan"] = make_plan(info, bool(sub))
        state["stage"] = next(iter(state["plan"]))
        result = ydl.process_ie_result(info, download=True)

    path = state["file"]
    try:
        reqs = (result or {}).get("requested_downloads") or []
        if reqs and reqs[0].get("filepath"):
            path = reqs[0]["filepath"]
    except Exception:
        pass
    # One lost piece is a hiccup in the picture; more is a different video. In a
    # separate sound track it is worse: all that follows comes too early.
    tracks = tracks_in(path) if skips.skipped else {}
    if skips.skipped > max(1, state["pieces"] * 0.02) or (
            len(tracks) == 2 and abs(tracks["video"] - tracks["audio"]) > 2):
        if path and os.path.exists(path):
            os.remove(path)
        raise Incomplete(skips.skipped, state["pieces"])
    if skips.skipped:
        extra["note"] = "A few seconds are missing: the site did not send them."
    if mode != "mp3" and (cand["stream"] or guessed(info)) and set(tracks_in(path)) == {"video"}:
        show("sound")
        try:
            if not find_sound(path, cand, info, cookies, others, lambda d: check_cancel()):
                extra["note"] = "No sound was found for this video."
        except Canceled:
            raise
        except Exception as exc:  # noqa: BLE001
            extra["note"] = failed("sound failed", exc, f"Saved without sound: {clean_error(str(exc)) or type(exc).__name__}")
    if sub and path and os.path.exists(path):
        check_cancel()
        if subs_as != "burn":
            show("subtitles")
        try:
            if is_burnt(path):
                extra["note"] = "It was in the folder already, with hardcoded subtitles."
            elif subs_as == "burn":
                try:
                    show("burning")
                    new = burn_subtitle(job_id, path, sub, lambda part, left: show("burning", part, eta=left))
                    if extra.get("srt"):
                        write_subtitle(new, sub)
                    path = new
                except Canceled:
                    if CANCELED.get(job_id) == "cancel" and state["base"]:   # downloaded just now
                        os.remove(path)
                    raise
                except Exception as exc:  # noqa: BLE001 - as a track, then
                    path = add_subtitle(path, sub, extra.get("srt"))
                    extra["note"] = failed("burning failed", exc, "The subtitles could not be hardcoded. "
                                           "Turn them on in your player.")
            else:
                path = add_subtitle(path, sub, extra.get("srt"), subs_as == "mkv", keep=not state["base"])
        except Canceled:
            raise
        except Exception as exc:  # noqa: BLE001
            extra["note"] = failed("subtitles failed", exc, f"Saved without subtitles: {exc}")
    if mode != "mp3" and subs_as == "mkv" and path and os.path.exists(path) and not path.lower().endswith(".mkv"):
        check_cancel()
        show("mkv")
        try:
            path = remux(path, "-map", "0", "-dn", "-ignore_unknown", "-c", "copy", "-c:s", "srt", ext=".mkv", keep=not state["base"])
        except Exception as exc:  # noqa: BLE001 - it plays as it is
            extra["note"] = failed("mkv failed", exc, "It could not be turned into an MKV, so it was saved as it came.")
    return path, state["title"]


PROGRESS_RE = re.compile(
    r"^VGP\|(?P<status>[^|]*)\|(?P<done>[^|]*)\|(?P<total>[^|]*)\|(?P<est>[^|]*)"
    r"\|(?P<speed>[^|]*)\|(?P<eta>[^|]*)\|(?P<vcodec>[^|]*)\|(?P<acodec>[^|]*)$"
)

_NA = ("NA", "None", "", "none")


def _num(text):
    if text in _NA:
        return 0.0
    try:
        return float(text)
    except ValueError:
        return 0.0


def download_bin(job_id, cand, mode, quality, outdir, cookies=None, title_hint=None):
    url, referer = cand["url"], cand["referer"]
    if not YTDLP_BIN:
        raise RuntimeError("yt-dlp is not installed. Run: pip install yt-dlp")

    template = ("VGP|%(progress.status)s|%(progress.downloaded_bytes)s|"
                "%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|"
                "%(progress.speed)s|%(progress.eta)s|"
                "%(info.vcodec)s|%(info.acodec)s")

    args = [
        YTDLP_BIN, "--no-playlist", "--playlist-items", "1", "--newline", "--no-warnings",
        "--progress", "--progress-template", template,
        "--print", "after_move:VGF|%(filepath)s",
        "--print", "before_dl:VGT|%(title)s",
        "-o", common_opts(outdir, title_hint)["outtmpl"].replace("%(id)s", "%(id).60s"),
        "--retries", "5", "--fragment-retries", "10", "--file-access-retries", "10",
        "--concurrent-fragments", "1" if is_manifest(cand) else "4",
    ]
    if sys.platform == "win32":
        args.append("--windows-filenames")
    if referer:
        args += ["--referer", referer]
    if cookies == "auto":
        found = detect_browser_profile()
        if found:
            args += ["--cookies-from-browser", f"firefox:{found[1]}"]

    if mode == "mp3":
        kbps = int(quality) if str(quality).isdigit() else 192
        args += ["-f", "bestaudio/best", "-x", "--audio-format", "mp3",
                 "--audio-quality", f"{kbps}K", "--embed-metadata"]
    else:
        args += ["-f", video_format_spec(), "-S", ",".join(video_format_sort(quality)), "--merge-output-format", "mp4",
                 "--embed-metadata"]
    args.append(url)

    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace",
                            bufsize=1, creationflags=NO_WINDOW)
    with JOBS_LOCK:
        PROCS[job_id] = proc

    title = None
    final = None
    last = 0.0
    stderr_tail = []

    def drain_stderr():
        for line in proc.stderr:
            stderr_tail.append(line)
            del stderr_tail[:-25]

    t = threading.Thread(target=drain_stderr, daemon=True)
    t.start()

    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        if line.startswith("VGT|"):
            title = line[4:] or title
            emit(job_id, "progress", percent=0.0, stage="starting", title=title)
            continue
        if line.startswith("VGF|"):
            final = line[4:] or final
            continue
        m = PROGRESS_RE.match(line)
        if not m:
            if "Merging formats" in line:
                emit(job_id, "progress", percent=97.0, stage="merging", title=title)
            elif "Destination:" in line and line.endswith(".mp3"):
                emit(job_id, "progress", percent=97.0, stage="converting", title=title)
            continue

        g = m.groupdict()
        done_b = _num(g["done"])
        total_b = _num(g["total"]) or _num(g["est"])
        pct = (done_b / total_b * 100) if total_b else 0.0
        stage = _stage_for({"vcodec": g["vcodec"], "acodec": g["acodec"]}, mode)
        overall = pct * 0.9 if mode == "mp3" else _stage_percent(stage, pct)

        now = time.time()
        if now - last < 0.25 and pct < 100:
            continue
        last = now
        speed = _num(g["speed"]) or None
        emit(job_id, "progress", percent=round(overall, 1), stage=stage, title=title,
             speed=(f"{speed / 1024 / 1024:.1f} MB/s" if speed else None),
             bps=speed, done=done_b, total=total_b or None)

    code = proc.wait()
    with JOBS_LOCK:
        PROCS.pop(job_id, None)

    if CANCELED.get(job_id):
        raise Canceled()
    if code != 0:
        raise RuntimeError(clean_error("".join(stderr_tail)) or f"yt-dlp exited with code {code}.")
    return final, title


def run_download(job_id, url, mode, quality, outdir, referer=None, cookies=None, title_hint=None,
                 page=None, streams=None, stream=None, page_title=None, private=False, extra=None, played=None):
    CONTEXT.ref, CONTEXT.private = job_id, private
    extra = extra or {}
    log("download", mode, quality, url, "on", page)
    seen_streams = streams or []
    temps = []   # output paths touched so far, to clean up or resume later
    seen = {"bytes": 0}

    def attempt(cand):
        discard(temps)   # what a failed attempt left behind
        temps.clear()
        seen["bytes"] = 0
        hint = title_hint or ((cand.get("title") or page_title) if cand["stream"] else None)
        if HAVE_LIB:
            path, title = download_lib(job_id, cand, mode, quality, outdir, temps, seen, cookies, hint, extra, seen_streams)
        else:
            path, title = download_bin(job_id, cand, mode, quality, outdir, cookies, hint)
        if mode != "mp3" and cand["stream"] in ("manifest", "video") and set(tracks_in(path)) == {"audio"}:
            os.remove(path)
            raise NoPicture()
        return path, title

    def give_up(exc):
        # A transfer that broke off halfway is worth resuming, not replacing.
        if isinstance(exc, AlreadyRunning):
            return True
        broken_off = seen["bytes"] and not isinstance(exc, NoPicture) and "Postprocessing" not in str(exc)
        return bool(CANCELED.get(job_id) or broken_off)

    try:
        if mode != "mp3":
            streams = [s for s in streams or [] if s["kind"] != "audio"]
        path = already_there(outdir, extra.get("known"), mode)
        if path:
            title, extra["note"] = None, "It was in the folder already."
        else:
            # Not all at once: a site that is asked for a whole list in one go
            # soon refuses.
            until = time.time() + (extra.get("wait") or 0)
            while time.time() < until:
                if CANCELED.get(job_id):
                    raise Canceled()
                time.sleep(0.2)
            tries = with_played(candidates(url, referer, page, streams, stream), played)
            cand, (path, title) = try_each(tries[:1] if extra.get("item") else tries, attempt, give_up)
            if not stream and not extra.get("item"):
                RESOLVED[(url, page)] = cand
        size = os.path.getsize(path) if path and os.path.exists(path) else None
        event, details = "done", {"file": path, "title": title, "total": size, "note": extra.get("note")}
    except Exception as exc:  # noqa: BLE001 - anything here belongs in the UI
        event = "error"
        stopped = CANCELED.get(job_id)
        if stopped == "pause":
            details = {"canceled": True, "error": "Paused.", "temps": temps}
        elif stopped:
            discard(temps)
            details = {"canceled": True, "error": "Canceled.", "temps": []}
        else:
            message = str(exc)
            if HAVE_LIB and yt_dlp and isinstance(exc, yt_dlp.utils.DownloadError):
                message = clean_error(message) or message
            details = {"error": failed("download failed", exc, message), "temps": temps}

    # Forget the job before announcing it: the extension may resume it, under
    # the same id, the moment it hears.
    with JOBS_LOCK:
        CANCELED.pop(job_id, None)
        ACTIVE.discard(job_id)
        for target in [t for t, owner in WRITING.items() if owner == job_id]:
            del WRITING[target]
        PROCS.pop(job_id, None)
    if event == "done":
        log("saved,", details["total"], "bytes")
    elif details.get("canceled"):
        log(details["error"])
    emit(job_id, event, **details)


# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------

def reveal(path):
    if not path or not os.path.exists(path):
        raise RuntimeError("File no longer exists.")
    if sys.platform == "win32":
        subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", path])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(path)])


MEDIA_EXTS = {".mp4", ".mp3", ".mkv", ".webm", ".m4a", ".mov", ".opus", ".ogg", ".aac", ".flac"}


def open_file(path):
    if not path or not os.path.exists(path):
        raise RuntimeError("File no longer exists.")
    if os.path.splitext(path)[1].lower() not in MEDIA_EXTS:
        raise RuntimeError("Not a media file.")
    if sys.platform == "win32":
        os.startfile(path)
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", path])


# Runs in its own process: Tk wants the main thread, and the host's is busy
# reading the pipe. The hidden topmost parent keeps the dialog above the browser.
PICKER = """
import json, sys
try:
    import ctypes
    ctypes.windll.shcore.SetProcessDpiAwareness(1)
except Exception:
    pass
import tkinter
from tkinter import filedialog
root = tkinter.Tk()
root.withdraw()
root.attributes("-topmost", True)
root.update()
path = filedialog.askdirectory(parent=root, initialdir=sys.argv[1] or None,
                               title="VidGrab - save this download to")
print(json.dumps(path or None))
"""


def pick_folder(initial):
    start = os.path.expanduser(initial or default_dir())
    while start and not os.path.isdir(start) and os.path.dirname(start) != start:
        start = os.path.dirname(start)
    proc = subprocess.run([sys.executable, "-c", PICKER, start], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, creationflags=NO_WINDOW)
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError(clean_error(proc.stderr) or "Could not open the folder dialog.")
    path = json.loads(proc.stdout)
    return os.path.normpath(path) if path else None


def update_loop():
    """Daily look for a new yt-dlp and VidGrab. Installing is up to the user."""
    time.sleep(10)   # let the request that started us go first
    while True:
        if updates.due():
            log("update check:", updates.look().get("error") or "ok")
            send({"event": "updates-checked"})
        time.sleep(1800)


def about():
    return {
        "hostVersion": HOST_VERSION,
        "python": sys.version.split()[0],
        "ytdlp": ytdlp_version(),
        "ffmpeg": bool(FFMPEG_BIN),
        "extension": self_update.extension_version(),   # the Chrome one, on disk
        "extensionDir": os.path.join(self_update.HOME, self_update.EXTENSION),
        "defaultDir": default_dir(),
    }


def connected():
    """Tell the setup, which is waiting for it, that the extension is there."""
    kind = "chrome" if any(a.startswith("chrome-extension://") for a in sys.argv[1:]) else "firefox"
    try:
        with open(os.path.join(self_update.HERE, f"connected-{kind}"), "w", encoding="ascii") as fh:
            fh.write(HOST_VERSION)
    except OSError:
        pass


def summary():
    return (f"VidGrab helper {HOST_VERSION}, yt-dlp {ytdlp_version()}, ffmpeg {'yes' if FFMPEG_BIN else 'NO'}, "
            f"Python {sys.version.split()[0]}, {platform.platform()}")


def web(address):
    """yt-dlp also takes search terms and file names. Pages may only name web addresses."""
    return address if isinstance(address, str) and re.match(r"https?://[^\s/]", address, re.I) else None


def request_of(msg):
    """The parts that a lookup and a download have in common, checked."""
    url = web(msg.get("url"))
    if not url:
        raise RuntimeError("This is not a web address, so there is nothing to download.")
    streams = [s for s in msg.get("streams") or [] if isinstance(s, dict) and web(s.get("url"))]
    return {"url": url, "referer": web(msg.get("referer")), "page": web(msg.get("page")),
            "cookies": msg.get("cookies"), "streams": streams, "page_title": msg.get("pageTitle"),
            "played": played_of(msg.get("played"))}


def played_of(played):
    """What the player on the page was loading besides the picture, checked."""
    played = played if isinstance(played, dict) else {}
    tracks = []
    for t in (played.get("tracks") or [])[:40]:
        if not isinstance(t, dict):
            continue
        text = t.get("text") if isinstance(t.get("text"), str) else None
        if not web(t.get("url")) and not text:
            continue
        lang = t.get("lang") if re.fullmatch(r"[A-Za-z][\w-]{1,20}", str(t.get("lang") or "")) else "und"
        tracks.append({"url": web(t.get("url")), "text": None if web(t.get("url")) else text[:2_000_000],
                       "ext": t.get("ext") if t.get("ext") in SUBTITLE_TYPES else "vtt",
                       "kind": "manifest" if t.get("kind") == "manifest" else None, "lang": lang,
                       "name": str(t.get("name") or "")[:80] or None, "referer": web(t.get("referer")), "loaded": bool(t.get("loaded"))})
    other = re.sub(r"[^\w/ .:,+-]", "", str(played.get("other") or ""))[:200]
    return {"other": other, "heard": [u for u in (played.get("heard") or [])[:40] if web(u)], "tracks": tracks}


def handle(msg):
    rpc = msg.get("rpc")
    command = msg.get("command")
    CONTEXT.ref = msg.get("jobId") or (f"p{rpc}-{os.getpid()}" if command in ("probe", "list") else None)
    CONTEXT.private = bool(msg.get("private"))

    try:
        if command == "hello":
            send({"rpc": rpc, "ok": True, **about()})
            connected()

        elif command == "probe":
            send({"rpc": rpc, "ok": True, "info": probe(**request_of(msg))})

        elif command == "isList":
            send({"rpc": rpc, "ok": True, "list": is_list(msg.get("url"))})

        elif command == "list":
            req = request_of(msg)
            send({"rpc": rpc, "ok": True, **list_videos(req["url"], req["referer"], req["cookies"])})

        elif command == "download":
            job_id = msg["jobId"]
            req = request_of(msg)
            quality = msg.get("quality") or "best"
            quality = quality if quality == "best" else int(quality)
            outdir = resolve_outdir(msg.get("outdir"))
            if folder_name(msg.get("folder")):
                outdir = os.path.join(outdir, folder_name(msg["folder"]))
                os.makedirs(outdir, exist_ok=True)
            extra = {
                "subs": msg["subs"] if re.fullmatch(r"(auto:)?[\w-]{1,30}", str(msg.get("subs") or "")) else None,
                "srt": bool(msg.get("srt")),
                "subs_as": msg["subsAs"] if msg.get("subsAs") in ("mkv", "burn") else "track",
                "number": msg["number"] if re.fullmatch(r"\d{1,5}", str(msg.get("number") or "")) else None,
                "item": int(msg["item"]) if msg.get("item") else None,
                "known": msg.get("known") if isinstance(msg.get("known"), str) else None,
                "wait": min(30, max(0, float(msg.get("wait") or 0))),
            }
            if msg.get("mode") == "mp3" and not FFMPEG_BIN:
                raise RuntimeError("ffmpeg is required for MP3 output but was not found on PATH.")
            with JOBS_LOCK:
                ACTIVE.add(job_id)
            send({"rpc": rpc, "ok": True})
            threading.Thread(
                target=run_download,
                args=(job_id, req["url"], msg.get("mode", "mp4"), quality,
                      outdir, req["referer"], req["cookies"], msg.get("titleHint"),
                      req["page"], req["streams"], msg.get("stream"), req["page_title"], CONTEXT.private, extra, req["played"]),
                daemon=True,
            ).start()

        elif command == "cancel":
            job_id = msg.get("jobId")
            with JOBS_LOCK:
                active = job_id in ACTIVE
                if active:
                    CANCELED[job_id] = "pause" if msg.get("keep") else "cancel"
                proc = PROCS.get(job_id)
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            # active: an "error" event with canceled=true follows once it stops
            send({"rpc": rpc, "ok": True, "active": active})

        elif command == "discard":
            discard(msg.get("paths"))
            send({"rpc": rpc, "ok": True})

        elif command == "open":
            open_file(msg.get("path"))
            send({"rpc": rpc, "ok": True})

        elif command == "pickFolder":
            send({"rpc": rpc, "ok": True, "path": pick_folder(msg.get("initial"))})

        elif command == "updates":
            # On demand, after a failure, or just whatever the last check found.
            if msg.get("force") or (msg.get("onFailure") and updates.due(on_failure=True)):
                updates.look()
            send({"rpc": rpc, "ok": True,
                  "updates": updates.offers(msg.get("browser"), msg.get("extension"), HOST_VERSION, ytdlp_version())})

        elif command == "install":
            log("the user agreed to install: yt-dlp", msg.get("ytdlp"), "VidGrab", msg.get("app"))
            done = updates.install(msg.get("browser"), msg.get("extension"), HOST_VERSION,
                                   msg.get("ytdlp"), msg.get("app"))
            log("installed:", done)
            send({"rpc": rpc, "ok": True, **done})

        elif command == "update":   # asked by extensions older than 1.6
            if msg.get("onFailure"):
                send({"rpc": rpc, "ok": True, "updated": False})
            else:   # its button is the only one it has, so let it bring the new add-on
                release = self_update.latest_release()
                self_update.open_addon(release)
                send({"rpc": rpc, "ok": True, "updated": True,
                      "version": f"VidGrab {release['version']} once you press Add in the window that asks"})

        elif command == "log":
            vlog.write("ERROR" if msg.get("error") else "INFO", "extension: " + str(msg.get("text"))[:4000],
                       msg.get("jobId"))
            send({"rpc": rpc, "ok": True})

        elif command == "report":
            about_text = f"{summary()}\nExtension {msg.get('extension')}, {msg.get('userAgent')}"
            send({"rpc": rpc, "ok": True, "text": vlog.report(about_text, msg.get("jobId"), msg.get("code"))})

        elif command == "openLog":
            reveal(vlog.FILE)
            send({"rpc": rpc, "ok": True})

        elif command == "reveal":
            reveal(msg.get("path"))
            send({"rpc": rpc, "ok": True})

        else:
            send({"rpc": rpc, "ok": False, "error": f"Unknown command: {command}"})

    except Exception as exc:  # noqa: BLE001
        message = clean_error(str(exc)) or str(exc) or type(exc).__name__
        send({"rpc": rpc, "ok": False, "error": failed(f"{command} failed", exc, message)})


def main():
    vlog.start(summary())
    threading.Thread(target=update_loop, daemon=True).start()
    while True:
        try:
            msg = read_message()
        except Exception as exc:
            log("bad frame:", exc, level="ERROR")
            break
        if msg is None:
            break
        threading.Thread(target=handle, args=(msg,), daemon=True).start()


if __name__ == "__main__":
    if "--selftest" in sys.argv:   # self_update.py asks a new version this before using it
        send(about())
        sys.exit(0)
    try:
        main()
    except KeyboardInterrupt:
        pass
