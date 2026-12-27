# VidGrab

An extension for Firefox/Zen and Chrome/Edge/Brave that downloads video from **almost any site** as **MP4** or
**MP3**, at a quality you choose.

Coverage comes in three layers, tried in order:

1. **Hand-written rules** for YouTube, X/Twitter, Instagram, Reddit and TikTok, so
   that on a feed it grabs the specific post under your pointer rather than the page.
2. **yt-dlp's extractors** — roughly 1800 sites — for everything else.
3. **A media sniffer.** If yt-dlp has no extractor, the extension offers the streams
   the page was actually observed loading (HLS/DASH manifests preferred, then direct
   files). This is what makes "nearly every video" true rather than aspirational.

**What will never work: DRM-protected video** — Netflix, Disney+, Prime Video, Max,
Spotify. Those are encrypted with Widevine and decrypted inside a black box the
browser will not expose. No downloader gets these without breaking the DRM itself,
which is a different thing entirely and not what this tool does.

Two ways to use it:

- **The overlay pill** — hover any video and a semi-transparent pill appears near its
  top-right corner, stepping aside for the page's own buttons there. The left half downloads the best-quality MP4 in one click. The
  right half opens a menu with every resolution the source actually offers, plus
  MP3 bitrates.
- **The toolbar popup** — same choices, plus the downloads that are running.

Every download can be followed, paused and resumed in the **downloads window**.

Open [`design-preview.html`](design-preview.html) in a browser to see every overlay
state rendered from the shipping CSS.

---

## How it is put together

```
vidgrab/
  extension/            the Firefox add-on (MV2), and most of the Chrome one
    manifest.json
    background.js       owns the helper connection, job state, progress fan-out
    content/overlay.js  the in-page pill + quality menu (shadow DOM)
    popup/              toolbar UI and settings
    manager/            the downloads window
  chrome/               what Chrome needs on top: MV3 manifest, compat.js, PNG icons
  windows/              Setup.bat, the setup in VidGrab-Chrome.zip
  setup/                VidGrab-Setup.exe: the window (C#) and what it runs
  native/
    vidgrab_host.py     the helper: native messaging <-> yt-dlp + ffmpeg
    install_host.py     registers the helper with the browsers
    updates.py          finds updates, installs the ones you agreed to
    ytdlp_update.py       ... of yt-dlp
    self_update.py        ... of VidGrab: checks the signature, tries it out, replaces files
    vlog.py             the log
  release.py            makes a signed release
  build_setup.py        makes dist/VidGrab-Setup.exe from it, for the GitHub release
```

The extension itself never touches the video streams. It talks over Firefox's
native-messaging channel to a small local Python helper that drives **yt-dlp**
(for extraction) and **ffmpeg** (for merging and MP3 conversion).

### Why the browser does not do the downloading

A reasonable question, and the answer is that it would cost far more than it gains:

- **DASH/HLS needs muxing.** YouTube serves video and audio as separate streams.
  Joining them requires ffmpeg. In-browser that means ffmpeg.wasm — a ~30 MB
  payload, several times slower than native, and prone to running out of memory on
  the exact large files you most want.
- **MP3 needs transcoding.** Same problem, worse: it is pure CPU work, and wasm
  gives up a large multiple of native speed.
- **YouTube needs signature deciphering**, which changes constantly. yt-dlp tracks
  it with weekly releases; a hand-rolled in-extension version breaks continually.
- **It shrinks site coverage** from ~1800 extractors to whatever is reimplemented.

The part genuinely worth taking from the browser is its **session**, not its
downloader — see below.

### Use browser session

Off by default. When enabled, the helper reads this browser's cookie store
(Zen profiles are auto-detected, then Firefox) and hands the cookies to yt-dlp, so
logged-in, private and age-gated videos work. Chrome encrypts its store, so there the
extension passes on the cookies of the page and the video's site instead, never those
of a private window. Every request also carries the page
URL as `Referer`, which many CDNs require.

Nothing is read unless you turn the toggle on, and cookies go only to the site
being downloaded from.

---

## Install on Windows

Download **[VidGrab-Setup.exe](https://github.com/yuganasan/vidgrab/releases/latest/download/VidGrab-Setup.exe)**
and run it. Python, ffmpeg, Node and yt-dlp are inside, so nothing else is needed, and it
does not ask for administrator rights. It then shows how to add the extension to Chrome,
Edge, Brave, Vivaldi or Zen, and says when the extension is connected. In Chrome that is
three small steps, because Chrome does not let a program add an extension that is not in
its store.

Windows may say "Windows protected your PC", because the file is not signed with a paid
certificate: *More info* > *Run anyway*. With Smart App Control on, Windows does not
offer that; use the zip below instead.

VidGrab goes to `%USERPROFILE%\VidGrab`. *VidGrab* in the Start menu shows the browser
steps again, and Windows' list of installed apps removes it.

---

## Install in Chrome, Edge or Brave with the zip (Windows)

1. Unzip `VidGrab-Chrome.zip` and run **`Setup.bat`**. It copies VidGrab to
   `%USERPROFILE%\VidGrab`, installs Python, ffmpeg and Deno with winget if they are
   missing, and registers the helper.
2. Open `chrome://extensions`, turn on **Developer mode**, press **Load unpacked** and
   choose `%USERPROFILE%\VidGrab\chrome-extension`.
3. Close the browser completely and open it again.

VidGrab offers updates itself, see [Updates](#updates). It cannot be in the Chrome Web Store, which does not accept
YouTube downloaders.

On macOS and Linux, install the dependencies below, run `python native/install_host.py`
and load the `chrome-extension` folder from the zip.

---

## Install in Firefox or Zen

### 1. Dependencies

```bash
python -m pip install -U yt-dlp
```

ffmpeg must be on your PATH:

```bash
winget install Gyan.FFmpeg
```

(macOS: `brew install ffmpeg` · Debian/Ubuntu: `sudo apt install ffmpeg`)

### 2. Register the helper

```bash
python native/install_host.py
```

This writes a launcher and the native-messaging manifests, and on Windows adds
`HKCU\Software\Mozilla\NativeMessagingHosts\vidgrab` and the same for Chrome, Edge,
Brave and Chromium. It prints what it found and flags anything missing.

### 3. Load the extension

**Quick (resets when the browser closes)** — go to `about:debugging#/runtime/this-firefox`,
click *Load Temporary Add-on*, and pick `extension/manifest.json`.

**Permanent** — needs a build that does not force add-on signing. Verified working:

| Browser | Keeps it installed? |
| --- | --- |
| **Zen Browser** | **Yes** — `MOZ_REQUIRE_SIGNING=false` (confirmed on 1.21.15b) |
| Firefox Developer Edition / Nightly / ESR | Yes |
| Firefox release / Beta | No — signing is compiled in, the pref is ignored |

On a supported build:

1. `about:config` → set `xpinstall.signatures.required` to **`false`**
2. `about:addons` → gear icon → *Install Add-on From File* → pick **`vidgrab.xpi`**

`vidgrab.xpi` is prebuilt in this folder. To rebuild it after editing:

```bash
python build.py
```

That also builds `VidGrab-Chrome.zip`. It zips the *contents* of `extension/` with `manifest.json` at the zip root, using
forward slashes. Do not use PowerShell's `Compress-Archive`: it writes backslash
separators, which produces an XPI whose files the browser cannot find. Reinstalling
over the old copy in *about:addons* is enough — no need to remove it first.

The add-on is not signed by Mozilla, which is why Firefox release refuses it. Mozilla
also signs add-ons that are not listed on addons.mozilla.org, but that has not been
tried with VidGrab.

### Bot checks

The overlay is built the first time the pointer is actually over a video, and not
before. Until then VidGrab adds nothing to a page — no element, no shadow root, no
listeners.

That matters because Cloudflare Turnstile (and hCaptcha / reCAPTCHA) treat their own
frame as tamper-evident: a node injected into it, or a capture-phase pointer listener
on it, reads as automation and the check fails or loops. `all_frames` is on so
embedded players work, so the content script also refuses outright to run on
`challenges.cloudflare.com`, on any `/cdn-cgi/challenge-platform/` frame, and on the
hCaptcha / reCAPTCHA / Arkose frames.

The full-page "Verifying you are human" interstitial is served on the site's own
origin, so it cannot be excluded by URL — the lazy build is what keeps VidGrab off
it, since that page has no video.

If a site ever starts failing its bot check, check `about:debugging` for a VidGrab
content script in the challenge frame before suspecting the browser.

### Zen and the helper

Zen kept Mozilla's native-messaging lookup path
(`Software\Mozilla\NativeMessagingHosts`), so `install_host.py` needs no changes and
the same registration serves both Firefox and Zen.

### 4. Restart Firefox

Firefox only picks up a newly registered native-messaging host on start.

---

## Using it

**Overlay.** Hover a video. The pill fades in at 45% opacity and goes solid when
you point at it.

- Click the **left half** → best-quality MP4, immediately. The pill fills with a
  progress bar; click again to cancel. It shows `Merging…` / `Converting…` at the
  end, then `Saved`.
- Click the **caret** → the menu: every available resolution with its file size,
  and 320 / 192 / 128 kbps MP3. Your default is highlighted.

- **Press and hold** the pill, then drag, to move it. It stays at that spot on every
  video until you drag it again; *Settings* puts it back.
- **Save to** at the top of the menu picks another folder for that one download. The
  default folder is in *Settings*.

On a feed (a timeline, an Explore grid) it resolves the specific post under the
pointer, not the page you happen to be on.

**Downloads window.** Open it with *Downloads* in the popup or *Show all
downloads* in the pill's menu; a setting opens it with every download. Every entry has
its own buttons: pause, resume, try again, cancel, open, show in folder, remove. The
arrow at its end shows the details, with a graph of the speed. A playlist is one entry
that unfolds. Arrow keys walk through the list, Enter shows details, Delete removes.
Removing can be undone for a few seconds and never deletes a finished file;
canceling deletes the partial one. The list survives restarts, and a download cut off
by closing the browser comes back as paused. Private-window downloads are not
remembered.

**Popup.** Click the toolbar icon for the same picker with a thumbnail, a live
view of current downloads, and the version with *Check for updates* at the bottom.

**Settings.** The last entry on the left of the downloads window; *Settings* in the popup
goes straight there. Show/hide the overlay, its resting opacity, the one-click quality,
default MP3 bitrate, download folder, and finish notifications. Files go to
`~/Downloads/VidGrab` unless you set a folder.

---

### Subtitles

The setting starts out as "As in the player": what the player on the page has loaded
goes into the MP4 without asking, also where it comes from a file of its own that
yt-dlp does not know of. (YouTube's player does not count; choose a language there.)

Where the site has them, the menu and the popup offer subtitles. They are put into
the MP4 (as `mov_text`, which every common player reads), and next to it as an `.srt`
file if you turn that on in the settings. The last choice is remembered for one-click
downloads. "Automatic" ones come from the site's speech recognition and contain
mistakes. "File type" in the menu, the popup
and the settings decides how they are added: soft, as a track in the MP4 that you
turn on in the player (VLC ignores the mark that asks for it to be on), soft in an
MKV, where VLC turns them on by itself, or hardcoded into the picture. The last one
works in every player and on phones, but the video is encoded again (on the graphics
chip where there is one, else with x264), and they cannot be turned off. HDR videos
get the track instead. "MKV" also applies to videos without subtitles. YouTube's machine translations are not offered, because YouTube refuses
them. A site that refuses its subtitles costs you the subtitles, not the video; the
downloads window says so.

### Playlists, channels and posts with several videos

"Choose from the whole list…" appears in the menu and the popup when the page is a
list. Tick what you want (Shift+click for a range), choose one quality for all, and
they are saved in a folder named after the list as `01 - …`, `02 - …`. Two run at a
time with short pauses. One that fails does not stop the others, and what is already
in the folder is skipped. If the site starts refusing requests, the rest is paused;
the downloads window has "Pause list", "Resume list" and "Cancel list". At most 1000
videos are listed. YouTube mixes have no fixed content and cannot be listed.

## How it decides what to download

1. The address of the video under the pointer, or of the frame it sits in, then
   the tab's address. Addresses yt-dlp has an extractor for go first.
2. If that fails, or yt-dlp only guessed from a bare `<video>` tag, the streams
   the page was seen loading: the file in the hovered video first, then master
   playlists of the same frame whose length fits the video. Known ad servers and
   DRM streams are never picked automatically.

Quality is chosen by resolution first and codec second, so 1440p and 4K from
YouTube arrive as VP9 or AV1 inside the MP4 (YouTube has no H.264 above 1080p).

A download that lost pieces, or a video stream that turns out to hold only
sound, is reported as failed instead of saved.

---

## Troubleshooting

**"Helper app not running."** The helper is not registered or Firefox has not been
restarted since. Re-run `python native/install_host.py`, restart Firefox, press
*Recheck*. Note that the helper's manifest points at an absolute path — if you move
the `vidgrab` folder, run the installer again.

**`HTTP Error 403: Forbidden`, or only low resolutions work.** Almost always a
stale yt-dlp. These sites change constantly and yt-dlp ships fixes weekly, so
VidGrab looks for a new one by itself and offers it (see [Updates](#updates)). To look
right now, *Check for updates* at the bottom of the popup.

This was the single failure hit while building this, and updating fixed it
completely. If it persists on YouTube specifically, current yt-dlp may need a PO
token provider — see yt-dlp's wiki on PO tokens.

**Reading an error.** Every error ends in a code such as `VG-4F9A21`. Open the
details of the download in the downloads window and press *Copy error report*, or use
*Show log file* in the settings: `native/logs/vidgrab.log` has the whole story under that code,
with every address that was tried and why it failed. `crash.log` next to it is written
when the helper itself dies. The log stays on your computer. Access tokens in
addresses, cookies and your user name are left out, and for private windows
neither addresses nor messages are written.

**MP3 fails but MP4 works.** ffmpeg is not on PATH. The last line of the
settings says `ffmpeg missing` when that is the case.

**Private or age-restricted posts.** Anything your browser needs a login to see,
the helper also needs a login to see. Turn on *Use my browser session* in the
settings.

**Nothing downloads on Instagram.** Instagram is the most aggressive of the three
about blocking non-logged-in extraction. Same cookies answer as above.

---

## Updates

Once a day, and after a failed download (at most once an hour), the helper looks at
PyPI for a new yt-dlp and in this repository for a new VidGrab. It only looks. The
popup then says what is new, and nothing is installed until you press **Update**.
*Install updates without asking* in the settings changes that.

- **VidGrab** releases are signed with a key that is not in this repository. The helper
  refuses a release whose signature or checksum is wrong, an older version, and one
  that does not start in a trial run. If replacing the files fails, the old ones are put
  back. Firefox and Zen get the checked add-on and ask before installing it.
- **yt-dlp** comes from PyPI into `native/ytdlp/<version>/`, apart from any copy you
  installed with pip. It is test-imported first, and the previous one is kept. It is not
  covered by VidGrab's signature: you are trusting PyPI and the yt-dlp project.
- A git checkout is never changed, use `git pull`.

To publish a release: describe it in `CHANGELOG.md`, run `python release.py 1.7.0`,
commit and push. That needs the private key in `~/.vidgrab/`.

---

## Security

- Web pages cannot see into the button or its menu, or press it.
- The part of the extension that runs inside pages can only look up and download videos.
  Opening files, reading the log and installing updates is refused to it.
- The helper accepts only `http` and `https` addresses, opens only media files, and
  talks to nothing but this one extension.

---

## A note on scope

Many sites forbid downloading in their terms of service, and most material is
copyrighted. This is a personal-use tool: keep it to your own uploads, content
you have rights to, or things licensed for reuse. It does not break DRM. The test video used while
building this is Blender's *Big Buck Bunny*, which is Creative Commons.

---

## Uninstall

Installed with VidGrab-Setup.exe: Windows' *Settings > Apps* removes it. Otherwise:

```bash
python native/install_host.py --uninstall
```

Then remove the add-on from `about:addons`, or VidGrab from `chrome://extensions`.

---

## License

VidGrab's own code is under the [MIT License](LICENSE).

This repository contains no third-party code. These are separate programs that you
install, that the helper downloads from PyPI onto your computer, or that
VidGrab-Setup.exe brings along unchanged, each under its own license (the setup puts
the texts into the `licenses` folder):

| Program | License |
| --- | --- |
| yt-dlp | Unlicense |
| curl_cffi | MIT |
| mutagen | GPL-2.0-or-later |
| ffmpeg | LGPL / GPL, depending on the build (GPL-3.0 in the setup, [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) build) |
| Python | PSF License |
| Node.js | MIT |

VidGrab is not affiliated with these projects or with any site or browser named here.
