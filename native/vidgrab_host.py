#!/usr/bin/env python3
"""VidGrab native messaging host.

Speaks Firefox's native messaging protocol (4-byte little-endian length
prefix + UTF-8 JSON) over stdin/stdout and drives yt-dlp + ffmpeg.

Commands (request has an "rpc" id, reply echoes it):
    hello                             -> capability report
    probe    {url, page, streams}     -> title / duration / available heights
    download {jobId,url,mode,quality,outdir, page, streams}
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
the host when idle so the new version is loaded.

IMPORTANT: stdout is the wire. The real stdout fd is duped away at import
time and sys.stdout is repointed at stderr so that a stray print() from any
library can never corrupt a message.
"""

import functools
import glob
import hashlib
import json
import os
import platform
import re
import struct
import subprocess
import sys
import threading
import time

import self_update
import updates
import vlog
import ytdlp_update

HOST_VERSION = "1.6.0"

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
    text = text.replace("%", "%%")                      # literal in an outtmpl
    return text[:120] or None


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


def common_opts(outdir, title_hint=None):
    # A sniffed stream carries no real metadata - yt-dlp names it after the
    # manifest ("pl.m3u8" -> "pl [pl].mp4"). The page title is far better.
    name = sanitize_title(title_hint)
    template = f"{name} [%(id)s].%(ext)s" if name else "%(title).120s [%(id)s].%(ext)s"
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
        score = f.get("tbr") or f.get("vbr") or 0
        prev = by_height.get(h)
        if prev is None or score > (prev.get("tbr") or prev.get("vbr") or 0):
            by_height[h] = f

    video_formats = []
    for h in sorted(by_height, reverse=True):
        f = by_height[h]
        size = f.get("filesize") or f.get("filesize_approx")
        # Video-only streams under-report; add a rough audio track allowance.
        if size and f.get("acodec") in (None, "none") and raw.get("duration"):
            size += int(raw["duration"] * 128 * 1000 / 8)
        video_formats.append({
            "height": h,
            "fps": f.get("fps"),
            "vcodec": (f.get("vcodec") or "").split(".")[0] or None,
            "filesize": size,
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
        "videoFormats": video_formats,
        "webpage_url": raw.get("webpage_url"),
    }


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

    def __init__(self):
        self.skipped = 0

    def debug(self, message):
        if "Skipping fragment" in message:
            self.skipped += 1

    info = warning = error = debug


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
    info = first_entry(ydl.extract_info(cand["url"], download=False,
                                        force_generic_extractor=bool(cand["stream"])))
    check_guess(info, cand)
    return info


def probe(url, referer=None, cookies=None, page=None, streams=None, page_title=None):
    if not HAVE_LIB and not YTDLP_BIN:
        raise RuntimeError("yt-dlp is not installed. Run: pip install yt-dlp")

    def attempt(cand):
        raw = (probe_lib if HAVE_LIB else probe_bin)(cand, cookies)
        formats = raw.get("formats") or []
        if cand["stream"] and formats and all(f.get("vcodec") == "none" for f in formats):
            raise NoPicture()
        out = summarize(raw)
        out["title"] = clean_title(raw) or "Untitled"
        if cand["stream"]:
            out["title"] = cand.get("title") or page_title or out["title"]
        # The UI then also lists the streams seen on the page.
        out["guess"] = bool(cand["stream"]) or raw.get("extractor_key") in ("Generic", "HTML5MediaEmbed")
        return out

    streams = [s for s in streams or [] if s["kind"] != "audio"]
    cand, out = try_each(candidates(url, referer, page, streams), attempt)
    RESOLVED[(url, page)] = cand
    return out


def probe_lib(cand, cookies):
    opts = {"noplaylist": True, "quiet": True, "no_warnings": True, "socket_timeout": 20,
            "skip_download": True, "playlist_items": "1", "color": "no_color"}
    opts.update(session_opts(cand, cookies))
    with yt_dlp.YoutubeDL(opts) as ydl:
        add_cookies(ydl, cookies)
        return extract(ydl, cand)


def probe_bin(cand, cookies):
    args = [YTDLP_BIN, "-J", "--no-playlist", "--playlist-items", "1", "--no-warnings"]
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
    vcodec = info.get("vcodec")
    acodec = info.get("acodec")
    if vcodec in (None, "none", "NA", ""):
        return "audio"
    if acodec not in (None, "none", "NA", ""):
        return "single"
    return "video"


def expected_size(info):
    """Combined size of the streams about to be fetched, 0 if any is unknown."""
    sizes = [f.get("filesize") or f.get("filesize_approx")
             for f in info.get("requested_formats") or [info]]
    return int(sum(sizes)) if all(sizes) else 0


def sound_only(path):
    """True only when ffprobe is sure there is no picture in the file."""
    if not FFPROBE_BIN or not path or not os.path.exists(path):
        return False
    proc = subprocess.run([FFPROBE_BIN, "-v", "error", "-show_entries", "stream=codec_type",
                           "-of", "csv=p=0", path], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, creationflags=NO_WINDOW)
    kinds = [line.strip(" ,") for line in proc.stdout.splitlines()]
    return "audio" in kinds and "video" not in kinds


def download_lib(job_id, cand, mode, quality, outdir, temps, seen, cookies=None, title_hint=None):
    url = cand["url"]
    # base: bytes of the streams already finished, so that video + audio count
    # as one download.
    state = {"file": None, "title": None, "last": 0.0, "stage": "video",
             "base": 0, "expected": 0, "single": False, "pieces": 0}
    skips = SkipCounter()

    def check_cancel():
        if CANCELED.get(job_id):
            raise Canceled()

    def progress_hook(d):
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
        state["stage"] = stage

        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes") or 0
        pct = (done / total * 100) if total else 0.0
        all_done = state["base"] + done
        all_total = max(state["expected"], state["base"] + total) if total else state["expected"]
        if state["expected"]:
            overall = min(1, all_done / all_total) * (90 if mode == "mp3" else 97)
        else:
            overall = pct * 0.9 if mode == "mp3" else _stage_percent(stage, pct)

        now = time.time()
        if now - state["last"] < 0.25 and pct < 100:
            return
        state["last"] = now

        speed = d.get("speed")
        eta = d.get("eta")
        if speed and state["expected"]:
            eta = max(0, all_total - all_done) / speed
        emit(job_id, "progress",
             percent=round(overall, 1),
             stage=stage,
             title=state["title"],
             speed=(f"{speed / 1024 / 1024:.1f} MB/s" if speed else None),
             bps=speed, done=all_done, total=all_total or None, eta=eta)

    def pp_hook(d):
        check_cancel()
        name = (d.get("postprocessor") or "").lower()
        if d.get("status") != "started":
            return
        if "extractaudio" in name:
            state["stage"] = "converting"
        elif "merger" in name or "remux" in name or "videoconvert" in name:
            state["stage"] = "merging"
        else:
            return
        emit(job_id, "progress", percent=97.0, stage=state["stage"], title=state["title"])

    def post_hook(path):
        state["file"] = path

    opts = common_opts(outdir, title_hint)
    # Fetching an HLS/DASH manifest means hundreds of small temp files. Doing
    # that four at a time is where Windows file-access races actually bite,
    # and the throughput gain is small, so serialise them.
    if is_manifest(cand):
        opts["concurrent_fragment_downloads"] = 1
    opts.update({
        "progress_hooks": [progress_hook],
        "postprocessor_hooks": [pp_hook],
        "post_hooks": [post_hook],
        "logger": skips,
    })
    opts.update(session_opts(cand, cookies))

    if mode == "mp3":
        kbps = int(quality) if str(quality).isdigit() else 192
        opts["format"] = "bestaudio/best"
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
        info = extract(ydl, cand)
        check_cancel()
        if cand["stream"]:   # its own id is something like "playlist" or "chunk"
            info["id"] = hashlib.sha1(url.encode("utf-8")).hexdigest()[:8]
        info["id"] = short_id(info.get("id"))
        info["title"] = clean_title(info)
        state["title"] = title_hint or info.get("title")
        state["expected"] = expected_size(info)
        state["single"] = not info.get("requested_formats")
        emit(job_id, "progress", percent=0.0, stage="starting", title=state["title"],
             total=state["expected"] or None, thumbnail=info.get("thumbnail"), source=url,
             height=resolution(info) if mode != "mp3" else None)

        result = ydl.process_ie_result(info, download=True)

    path = state["file"]
    try:
        reqs = (result or {}).get("requested_downloads") or []
        if reqs and reqs[0].get("filepath"):
            path = reqs[0]["filepath"]
    except Exception:
        pass
    # One lost piece is a hiccup in the picture; more is a different video.
    if skips.skipped > max(1, state["pieces"] * 0.02):
        if path and os.path.exists(path):
            os.remove(path)
        raise Incomplete(skips.skipped, state["pieces"])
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
                 page=None, streams=None, stream=None, page_title=None, private=False):
    CONTEXT.ref, CONTEXT.private = job_id, private
    log("download", mode, quality, url, "on", page)
    temps = []   # output paths touched so far, to clean up or resume later
    seen = {"bytes": 0}

    def attempt(cand):
        discard(temps)   # what a failed attempt left behind
        temps.clear()
        seen["bytes"] = 0
        hint = title_hint or ((cand.get("title") or page_title) if cand["stream"] else None)
        if HAVE_LIB:
            path, title = download_lib(job_id, cand, mode, quality, outdir, temps, seen, cookies, hint)
        else:
            path, title = download_bin(job_id, cand, mode, quality, outdir, cookies, hint)
        if mode != "mp3" and cand["stream"] in ("manifest", "video") and sound_only(path):
            os.remove(path)
            raise NoPicture()
        return path, title

    def give_up(exc):
        # A transfer that broke off halfway is worth resuming, not replacing.
        broken_off = seen["bytes"] and not isinstance(exc, NoPicture) and "Postprocessing" not in str(exc)
        return bool(CANCELED.get(job_id) or broken_off)

    try:
        if mode != "mp3":
            streams = [s for s in streams or [] if s["kind"] != "audio"]
        cand, (path, title) = try_each(candidates(url, referer, page, streams, stream), attempt, give_up)
        if not stream:
            RESOLVED[(url, page)] = cand
        size = os.path.getsize(path) if path and os.path.exists(path) else None
        event, details = "done", {"file": path, "title": title, "total": size}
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
            "cookies": msg.get("cookies"), "streams": streams, "page_title": msg.get("pageTitle")}


def handle(msg):
    rpc = msg.get("rpc")
    command = msg.get("command")
    CONTEXT.ref = msg.get("jobId") or (f"p{rpc}-{os.getpid()}" if command == "probe" else None)
    CONTEXT.private = bool(msg.get("private"))

    try:
        if command == "hello":
            send({"rpc": rpc, "ok": True, **about()})

        elif command == "probe":
            send({"rpc": rpc, "ok": True, "info": probe(**request_of(msg))})

        elif command == "download":
            job_id = msg["jobId"]
            req = request_of(msg)
            quality = msg.get("quality") or "best"
            quality = quality if quality == "best" else int(quality)
            outdir = resolve_outdir(msg.get("outdir"))
            if msg.get("mode") == "mp3" and not FFMPEG_BIN:
                raise RuntimeError("ffmpeg is required for MP3 output but was not found on PATH.")
            with JOBS_LOCK:
                ACTIVE.add(job_id)
            send({"rpc": rpc, "ok": True})
            threading.Thread(
                target=run_download,
                args=(job_id, req["url"], msg.get("mode", "mp4"), quality,
                      outdir, req["referer"], req["cookies"], msg.get("titleHint"),
                      req["page"], req["streams"], msg.get("stream"), req["page_title"], CONTEXT.private),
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
            if not msg.get("onFailure"):
                raise RuntimeError("Install the new version of the VidGrab add-on first.")
            send({"rpc": rpc, "ok": True, "updated": False})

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
