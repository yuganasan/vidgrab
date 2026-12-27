/* VidGrab - in-page overlay
 *
 * Draws a single glass pill near the top-right corner of whichever video the
 * pointer is over, clear of the page's own buttons. Left half = one-click
 * "best quality MP4". Right half opens a menu with every available MP4
 * resolution plus MP3 bitrates. Press and hold to drag it somewhere else.
 *
 * Everything lives inside a shadow root so YouTube / X / Instagram CSS cannot
 * reach it and ours cannot leak out.
 */

(() => {
  if (window.__vidgrabOverlayLoaded) return;
  window.__vidgrabOverlayLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;

  const MIN_W = 200;         // ignore avatars, tiny autoplay thumbs, ad slots
  const MIN_H = 120;

  /* ---------------------------------------------------------------- *
   * Stay out of bot-check frames
   *
   * Cloudflare Turnstile - and hCaptcha / reCAPTCHA the same way - treats its
   * own frame as tamper-evident. An injected node, a shadow root, or a
   * capture-phase pointer listener in that document reads as automation, and
   * the check then fails or loops forever. all_frames is on because YouTube
   * embeds need it, so the script has to opt out of those frames itself.
   * They can never hold a downloadable video, so nothing is lost.
   * ---------------------------------------------------------------- */
  function inChallengeFrame() {
    const { hostname: h, pathname: path } = new URL(pageUrl());
    if (/\/cdn-cgi\/challenge-platform\//i.test(path)) return true;
    if (/(^|\.)challenges\.cloudflare\.com$/i.test(h)) return true;
    if (/(^|\.)(hcaptcha\.com|recaptcha\.net|arkoselabs\.com|funcaptcha\.com)$/i.test(h)) return true;
    if (/(^|\.)google\.com$/i.test(h) && /\/recaptcha\//i.test(path)) return true;
    return false;
  }

  // A frame without an address of its own (some players write straight into
  // one) belongs to the page that made it.
  function pageUrl() {
    let w = window;
    try {
      while (/^(about|blob|data):/.test(w.location.href) && w.parent !== w) w = w.parent;
      return w.location.href;
    } catch {
      return document.referrer || document.baseURI;
    }
  }

  if (inChallengeFrame()) return;
  const EDGE = 12;           // inset from the video's top edge
  const EDGE_RIGHT = 56;     // leaves the corner itself free: close buttons live there
  const PAD = 8;             // never closer than this to the video or window edge
  const PILL_H = 34;
  const HOLD_MS = 300;       // press this long, or move DRAG_PX, to start dragging
  const DRAG_PX = 6;
  const MOVE_THROTTLE = 60;

  let settings = {
    overlayEnabled: true,
    overlayOpacity: 0.45,
    defaultVideoQuality: "best",
    defaultAudioBitrate: 192,
    downloadDir: "",
    pillPos: null,
  };

  /* ---------------------------------------------------------------- *
   * Site adapters - turn a <video> element into a downloadable page URL
   * ---------------------------------------------------------------- */

  // Known sites get a hand-written rule for finding the permalink of the
  // specific post under the pointer. Everywhere else the page URL is handed
  // to yt-dlp, which has extractors for ~1800 sites and a generic fallback.
  const site = (() => {
    const h = location.hostname;
    if (/(^|\.)youtube(-nocookie)?\.com$|(^|\.)youtu\.be$/.test(h)) return "youtube";
    if (/(^|\.)twitter\.com$|(^|\.)x\.com$/.test(h)) return "twitter";
    if (/(^|\.)instagram\.com$/.test(h)) return "instagram";
    if (/(^|\.)reddit\.com$/.test(h)) return "reddit";
    if (/(^|\.)tiktok\.com$/.test(h)) return "tiktok";
    return "generic";
  })();

  function resolveReddit(video) {
    const post = video.closest("shreddit-post, [data-testid='post-container'], article");
    if (post) {
      const link = post.querySelector('a[href*="/comments/"]');
      if (link) return abs(link.getAttribute("href"));
      const permalink = post.getAttribute("permalink") || post.getAttribute("content-href");
      if (permalink) return abs(permalink);
    }
    return location.href;
  }

  function resolveTikTok(video) {
    const item = video.closest('[data-e2e="recommend-list-item-container"], article, div[id^="column-item-video"]');
    if (item) {
      const link = item.querySelector('a[href*="/video/"]');
      if (link) return abs(link.getAttribute("href"));
    }
    const m = location.pathname.match(/^(\/@[^/]+\/video\/\d+)/);
    if (m) return abs(m[1]);
    return location.href;
  }

  // A plain file in the <video> tag is worth knowing about: on unknown sites
  // it is often the whole answer. blob: and MSE sources are not fetchable.
  function directSrc(video) {
    const candidates = [video.currentSrc, video.src];
    for (const el of video.querySelectorAll("source")) candidates.push(el.src);
    for (const c of candidates) {
      if (c && /^https?:\/\//i.test(c)) return c;
    }
    return null;
  }

  // The subtitles the <video> itself knows of. Of the one that is on, also the
  // text: some players make it up from a file of their own format.
  function videoTracks(video) {
    const out = [...video.querySelectorAll("track")]
      .filter((t) => /^(subtitles|captions)$/.test(t.kind) && /^https?:/.test(t.src))
      .map((t) => ({ url: t.src, lang: t.srclang, name: t.label, on: t.track.mode === "showing" }));
    // "hidden": the player draws them itself.
    const live = [...video.textTracks].filter((t) => t.mode !== "disabled" && /^(subtitles|captions)$/.test(t.kind));
    const drawn = live.filter((t) => t.cues && t.cues.length);
    const shown = live.find((t) => t.mode === "showing") || (drawn.length === 1 ? drawn[0] : null);
    if (shown && !out.some((t) => t.on)) out.push({ lang: shown.language, name: shown.label, on: true, text: cueText(video, shown) });
    return out.slice(0, 40);
  }

  function cueText(video, track) {
    const cues = [...(track.cues || [])].filter((c) => c.text && isFinite(c.endTime));
    // Loaded bit by bit, it would end where the viewer is.
    if (!cues.length || !(cues[cues.length - 1].endTime > video.duration * 0.7)) return null;
    const time = (s) => new Date(Math.max(0, s) * 1000).toISOString().slice(11, 23);
    const text = cues.map((c) => `${time(c.startTime)} --> ${time(c.endTime)}\n${c.text.replace(/\n\s*\n/g, "\n")}\n`).join("\n");
    return text.length < 600000 ? `WEBVTT\n\n${text}` : null;
  }

  function abs(href) {
    try { return new URL(href, location.href).href; } catch { return null; }
  }

  function resolveYouTube(video) {
    // Embedded player in an iframe: /embed/VIDEOID
    const embed = location.pathname.match(/^\/embed\/([\w-]{6,})/);
    if (embed) return `https://www.youtube.com/watch?v=${embed[1]}`;

    const short = location.pathname.match(/^\/shorts\/([\w-]{6,})/);
    if (short) return `https://www.youtube.com/shorts/${short[1]}`;

    // A video card previewing inline on the home / search / channel page.
    const card = video.closest("ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer");
    if (card) {
      const link = card.querySelector('a#thumbnail[href*="/watch?v="], a[href*="/watch?v="], a[href*="/shorts/"]');
      if (link) return abs(link.getAttribute("href"));
    }

    const v = new URLSearchParams(location.search).get("v");
    if (v) return `https://www.youtube.com/watch?v=${v}`;
    return location.href;
  }

  function resolveTwitter(video) {
    const article = video.closest("article");
    if (article) {
      const links = [...article.querySelectorAll('a[href*="/status/"]')]
        .map((a) => a.getAttribute("href"))
        .filter((href) => /\/status\/\d+/.test(href));
      if (links.length) {
        const m = links[0].match(/^(.*\/status\/\d+)/);
        return abs(m ? m[1] : links[0]);
      }
    }
    const m = location.pathname.match(/^(\/[^/]+\/status\/\d+)/);
    if (m) return abs(m[1]);
    return location.href;
  }

  function resolveInstagram(video) {
    const article = video.closest("article, div[role='dialog']");
    if (article) {
      const link = article.querySelector('a[href^="/p/"], a[href^="/reel/"], a[href^="/tv/"]');
      if (link) return abs(link.getAttribute("href"));
    }
    const m = location.pathname.match(/^(\/(?:p|reel|reels|tv)\/[^/]+)/);
    if (m) return abs(m[1] + "/");
    return location.href;
  }

  function resolveUrl(video) {
    try {
      video = outermost(video);
      if (site === "youtube") return resolveYouTube(video);
      if (site === "twitter") return resolveTwitter(video);
      if (site === "instagram") return resolveInstagram(video);
      if (site === "reddit") return resolveReddit(video);
      if (site === "tiktok") return resolveTikTok(video);
    } catch { /* fall through to the page URL */ }
    return pageUrl();
  }

  /* ---------------------------------------------------------------- *
   * Markup
   * ---------------------------------------------------------------- */

  const ICONS = {
    download: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5.5 5.5L20 7"/></svg>',
    warn: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5"/><path d="M12 16.5v.01"/><circle cx="12" cy="12" r="9"/></svg>',
    stop: '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    folder: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    film: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 10h18M8 5v14M16 5v14"/></svg>',
    note: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="2.8"/><circle cx="16.5" cy="16" r="2.8"/></svg>',
  };

  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; margin: 0; padding: 0; }

.root {
  position: fixed;
  z-index: 2147483000;
  font: 500 12px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: #f4f5f8;
  opacity: 0;
  visibility: hidden;
  transform: translateY(-4px);
  transition: opacity .16s ease, transform .16s ease, visibility .16s;
}
.root.visible { opacity: var(--vg-idle-opacity, .45); visibility: visible; transform: none; }
.root.visible:hover, .root.visible.open, .root.visible.busy { opacity: 1; }

/* ---- the pill ---- */
.pill {
  display: flex;
  align-items: stretch;
  height: 32px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(18, 19, 24, .5);
  border: 1px solid rgba(255, 255, 255, .16);
  box-shadow: 0 6px 22px rgba(0, 0, 0, .38), inset 0 1px 0 rgba(255, 255, 255, .08);
  backdrop-filter: blur(14px) saturate(1.5);
  -webkit-backdrop-filter: blur(14px) saturate(1.5);
  transition: background .18s ease, border-color .18s ease, transform .12s ease;
  touch-action: none;
  user-select: none;
}
.root.dragging .pill { transform: scale(1.07); border-color: #7aa2ff; }
.root.dragging, .root.dragging .seg { cursor: grabbing; }
.root.visible:hover .pill { background: rgba(18, 19, 24, .72); border-color: rgba(255, 255, 255, .26); }

.seg {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  padding: 0 12px;
  -webkit-tap-highlight-color: transparent;
}
.seg:hover { background: rgba(255, 255, 255, .11); }
.seg:active { background: rgba(255, 255, 255, .17); }
.seg:focus-visible { outline: 2px solid #7aa2ff; outline-offset: -3px; }

/* the primary action stays deliberately compact - it is the resting footprint */
.seg.main { padding: 0 9px; gap: 6px; }
.seg.more { padding: 0 9px; border-left: 1px solid rgba(255, 255, 255, .18); }
.root.open .seg.more svg { transform: rotate(180deg); }
.seg.more svg { transition: transform .18s ease; }

/* label reveals on hover, keeps the resting pill small */
.label {
  max-width: 0;
  overflow: hidden;
  white-space: nowrap;
  opacity: 0;
  letter-spacing: .01em;
  transition: max-width .22s ease, opacity .16s ease;
}
.root.visible:hover .label, .root.busy .label { max-width: 170px; opacity: .95; }
.root.dragging:not(.busy) .label { max-width: 0 !important; }
.label { font-variant-numeric: tabular-nums; }

/* progress fills the main segment from the left */
.fill {
  position: absolute;
  inset: 0 auto 0 0;
  width: 0%;
  background: rgba(82, 134, 246, .62);
  transition: width .25s ease;
  pointer-events: none;
}
.seg.main > .ico, .seg.main > .label { position: relative; z-index: 1; }

.ico { display: flex; align-items: center; }
.root.state-done .ico { color: #6ee7a8; }
.root.state-error .ico { color: #ff8a8a; }
.root.state-busy .seg.main:hover .ico-normal { display: none; }
.root.state-busy .seg.main:hover .ico-stop { display: flex; }
.ico-stop { display: none; }

/* ---- the menu ---- */
.panel {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: 256px;
  padding: 6px;
  border-radius: 12px;
  background: #1f2024;
  border: 1px solid rgba(255, 255, 255, .14);
  box-shadow: 0 14px 40px rgba(0, 0, 0, .5);
  display: none;
  max-height: 62vh;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.panel.up { top: auto; bottom: calc(100% + 8px); }
.panel.left { right: auto; left: 0; }
.root.open .panel { display: block; }
.panel::-webkit-scrollbar { width: 8px; }
.panel::-webkit-scrollbar-thumb { background: rgba(255,255,255,.16); border-radius: 4px; }

.head { padding: 7px 10px 8px; }
.head .t {
  font-size: 13px; font-weight: 600; line-height: 1.35;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  overflow: hidden;
}
.head .s { margin-top: 2px; font-size: 12px; color: #a5a7b0; font-weight: 400; }

.group { padding: 8px 10px 3px; font-size: 12px; font-weight: 600; color: #a5a7b0; display: flex; align-items: center; gap: 6px; }
.group svg { display: none; }

.item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 10px; border: 0; border-radius: 8px;
  background: transparent; color: inherit; font: inherit; text-align: left;
  cursor: pointer;
}
.item:hover { background: rgba(255, 255, 255, .1); }
.item:focus-visible { outline: 2px solid #7aa2ff; outline-offset: -2px; }
.item .name { flex: 1; font-size: 13px; }
.item .meta { font-size: 12px; font-weight: 400; color: #a5a7b0; font-variant-numeric: tabular-nums; }
.item .dot { display: none; }
.item.default { background: rgba(111, 157, 255, .15); }
.item.default:hover { background: rgba(111, 157, 255, .24); }

.msg { padding: 10px; font-size: 12.5px; color: #c3c5cc; line-height: 1.45; }
.msg.err { color: #f7a29e; }
.msg a { color: #9fbcff; }

.dest {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 10px; border: 0; border-radius: 8px;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.dest:hover { background: rgba(255, 255, 255, .08); }
.dest:focus-visible { outline: 2px solid #7aa2ff; outline-offset: -2px; }
.dest.once { background: rgba(111, 157, 255, .15); }
.dest svg { flex: none; }
.dest .where { flex: 1; min-width: 0; }
.dest .k { display: block; font-size: 12px; color: #a5a7b0; font-weight: 400; }
.dest .p { display: block; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: left; }
.dest .c { font-size: 12px; color: #9dbcff; }

.sep { height: 1px; background: rgba(255, 255, 255, .09); margin: 5px 0; }

.spin {
  width: 13px; height: 13px; border-radius: 50%;
  border: 2px solid rgba(255,255,255,.22); border-top-color: rgba(255,255,255,.8);
  animation: vgspin .7s linear infinite;
}
@keyframes vgspin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation-duration: 2s; } .root, .fill, .label { transition: none; } }
`;

  /* ---------------------------------------------------------------- *
   * Build the overlay once
   * ---------------------------------------------------------------- */

  /* Built on first sight of an eligible <video>, not on page load. Until then
   * VidGrab adds nothing to the document: no element, no shadow root, no
   * capture-phase listeners. That keeps it off pages that hold no video at
   * all - Cloudflare's "Verifying you are human" interstitial among them,
   * which is served on the site's own origin and so cannot be excluded by URL
   * the way the Turnstile frame can. */

  let hostEl = null, shadow = null, root = null;
  let mainBtn = null, moreBtn = null, panel = null;
  let fill = null, labelEl = null, icoNormal = null;
  let built = false;

  // After an update Chrome leaves the old script in open tabs, cut off from the
  // extension. The new one takes over, so this one has to get out of the way.
  const inChrome = !!(globalThis.chrome && chrome.dom);
  let retired = false;
  function isRetired() {
    if (!retired && inChrome && !(chrome.runtime && chrome.runtime.id)) {
      retired = true;
      if (hostEl) hostEl.remove();
    }
    return retired;
  }

  function buildOverlay() {
    if (built) return;
    built = true;

    hostEl = document.createElement("div");
    hostEl.id = "vidgrab-overlay-host";
    hostEl.lang = "en";   // or a Turkish page turns "Video" into "VİDEO"
    hostEl.style.cssText = "all:initial;position:static";
    shadow = hostEl.attachShadow({ mode: "closed" });   // the menu shows the download folder
    shadow.innerHTML = `
    <style>${CSS}</style>
    <div class="root" part="root">
      <div class="pill">
        <button class="seg main" type="button" title="Download best quality MP4">
          <span class="ico ico-normal">${ICONS.download}</span>
          <span class="ico ico-stop">${ICONS.stop}</span>
          <span class="label">Download</span>
          <span class="fill"></span>
        </button>
        <button class="seg more" type="button" aria-haspopup="menu" aria-expanded="false" title="Choose format and quality">
          ${ICONS.chevron}
        </button>
      </div>
      <div class="panel" role="menu"></div>
    </div>`;

    root = shadow.querySelector(".root");
    mainBtn = shadow.querySelector(".seg.main");
    moreBtn = shadow.querySelector(".seg.more");
    panel = shadow.querySelector(".panel");
    fill = shadow.querySelector(".fill");
    labelEl = shadow.querySelector(".label");
    icoNormal = shadow.querySelector(".ico-normal");

    setState("idle");
    root.style.setProperty("--vg-idle-opacity", String(settings.overlayOpacity));
    mount();

    // Every listener the overlay needs is registered here, so a page that
    // never shows a video never sees one of them.
    document.addEventListener("fullscreenchange", () => { mount(); position(); }, true);
    document.addEventListener("pointerdown", onDocPointerDown, true);
    addEventListener("keydown", onKeyDown, true);
    addEventListener("scroll", position, { passive: true, capture: true });
    addEventListener("resize", position, { passive: true });
    root.addEventListener("pointerenter", () => { hovered = true; keepAlive(); });
    root.addEventListener("pointerleave", () => { hovered = false; hide(); });
    shadow.querySelector(".pill").addEventListener("pointerdown", onPillDown);
    // After a drag the browser still reports a click on whatever is under the
    // pointer; it must not start a download.
    // Neither must a click that the page made up.
    root.addEventListener("click", (e) => {
      if (e.isTrusted && !suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    // The page has no business reacting to presses on the pill.
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "dblclick"]) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }
    moreBtn.addEventListener("click", onMoreClick);
    mainBtn.addEventListener("click", onMainClick);
  }

  function mount() {
    if (!hostEl) return;
    let full = document.fullscreenElement;
    // Only the outermost host is reported; the player itself is further in.
    for (let s = full && shadowOf(full); s && s.fullscreenElement; s = shadowOf(full)) full = s.fullscreenElement;
    const parent = full || document.body || document.documentElement;
    if (hostEl.parentNode !== parent) parent.appendChild(hostEl);
  }

  /* ---------------------------------------------------------------- *
   * State
   * ---------------------------------------------------------------- */

  let target = null;        // current <video>
  let targetUrl = null;
  let open = false;
  let activeJob = null;     // jobId we started from this pill
  let resetTimer = null;
  let lastMove = 0;
  let rafId = 0;
  let hovered = false;
  let press = null;         // pointer held down on the pill, not yet a drag
  let drag = null;          // {dx, dy, x, y} while the pill follows the pointer
  let suppressClick = false;
  let dodge = { right: 0, down: 0, at: 0, video: null };
  let onceDir = null;       // folder for the next download only
  let fileType;             // of the next download; undefined: as usual
  let subs;                 // subtitles for the next download; undefined: as usual
  let menu = null;          // last renderPanel() arguments, to redraw in place

  function setState(name) {
    if (!root) return;
    root.classList.remove("state-idle", "state-busy", "state-done", "state-error");
    root.classList.add(`state-${name}`);
    root.classList.toggle("busy", name === "busy");
  }
  function resetPill(delay = 0) {
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      if (!root) return;
      activeJob = null;
      setState("idle");
      fill.style.width = "0%";
      labelEl.textContent = "Download";
      icoNormal.innerHTML = ICONS.download;
      mainBtn.title = "Download best quality MP4";
    }, delay);
  }

  /* ---------------------------------------------------------------- *
   * Positioning
   * ---------------------------------------------------------------- */

  // Reddit, BBC and many players keep their <video> in a shadow root, where
  // neither querySelectorAll() nor closest() on the page can see it.
  const chromeDom = globalThis.chrome && chrome.dom;
  const shadowOf = (el) => el.openOrClosedShadowRoot || el.shadowRoot ||
    (chromeDom && el instanceof HTMLElement ? chromeDom.openOrClosedShadowRoot(el) : null);

  function outermost(el) {
    for (let r = el.getRootNode(); r.host; r = el.getRootNode()) el = r.host;
    return el;
  }

  function holdsTarget(el) {
    for (let n = target; n; n = n.getRootNode().host) if (el.contains(n)) return true;
    return false;
  }

  let roots = [], rootsAt = -1e9;
  function shadowVideos() {
    const now = performance.now();
    if (now - rootsAt > 1000) {   // walking the whole page is not free
      rootsAt = now;
      roots = [document];
      for (let i = 0; i < roots.length; i++) {
        for (const el of roots[i].querySelectorAll("*")) {
          const s = el !== hostEl && shadowOf(el);
          if (s) roots.push(s);
        }
      }
    }
    return roots.slice(1).flatMap((r) => [...r.querySelectorAll("video")]);
  }

  // Where the video is on screen. YouTube parks a video that has not started
  // one screen above its player; then the player around it counts.
  function box(v) {
    const seen = (q) => q.width >= MIN_W && q.height >= MIN_H &&
      q.bottom > 0 && q.top < innerHeight && q.right > 0 && q.left < innerWidth;
    const r = v.getBoundingClientRect();
    if (r.bottom > 0 || r.width < MIN_W) return r;
    for (let p = v.parentElement, i = 0; p && p !== document.body && i < 4; p = p.parentElement, i++) {
      const q = p.getBoundingClientRect();
      if (seen(q) && (site === "youtube" || getComputedStyle(p).overflow === "hidden")) return q;
    }
    return r;
  }

  function eligible(v) {
    if (!v || !v.isConnected) return false;
    const r = box(v);
    return r.width >= MIN_W && r.height >= MIN_H &&
           r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  }

  function position() {
    if (!root || !target) return;
    if (!eligible(target)) { hide(); return; }
    const w = root.offsetWidth || 120;
    const a = pillArea(w);
    let left, top;
    if (drag) {
      left = drag.x - drag.dx;
      top = drag.y - drag.dy;
    } else if (settings.pillPos) {
      left = a.x0 + settings.pillPos.fx * (a.x1 - a.x0);
      top = a.y0 + settings.pillPos.fy * (a.y1 - a.y0);
    } else {
      const r = box(target);
      const right = Math.min(r.right, innerWidth) - EDGE_RIGHT;
      const y = Math.max(r.top + EDGE, PAD);
      avoidPageControls(right, y, w, a);
      left = right - dodge.right - w;
      top = y + dodge.down;
    }
    left = Math.max(a.x0, Math.min(left, a.x1));
    top = Math.max(a.y0, Math.min(top, a.y1));
    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(top)}px`;

    // Open the menu towards whichever side has the room.
    const below = innerHeight - top - PILL_H - 16;
    const above = top - 16;
    const up = below < 300 && above > below;
    panel.classList.toggle("up", up);
    panel.classList.toggle("left", left + w < 240);
    panel.style.maxHeight = `${Math.max(120, Math.min(up ? above : below, innerHeight * 0.62))}px`;
  }

  // Where the pill's top-left corner may be: the visible part of the video.
  function pillArea(w) {
    const r = box(target);
    const x0 = Math.max(r.left, 0) + PAD;
    const y0 = Math.max(r.top, 0) + PAD;
    return {
      x0, y0,
      x1: Math.max(x0, Math.min(r.right, innerWidth) - PAD - w),
      y1: Math.max(y0, Math.min(r.bottom, innerHeight) - PAD - PILL_H),
    };
  }

  /* Sites put their own close / mute / expand buttons over the video. Look for
   * one under the pill and step left past it, or down a row when the row is
   * full. Not while the pointer is on the pill: it must not run away. */
  function avoidPageControls(right, y, w, area) {
    const now = performance.now();
    if (dodge.video === target && (hovered || open || now - dodge.at < 400)) return;
    dodge = { right: 0, down: 0, at: now, video: target };
    let shift = 0, down = 0;
    for (let i = 0; i < 12; i++) {
      const left = right - shift - w;
      if (left < area.x0) {
        if (down) return;     // two full rows: stay in the default place
        shift = 0;
        down = PILL_H + PAD;
        continue;
      }
      const hit = pageControlIn(left, y + down, w, PILL_H);
      if (!hit) {
        dodge.right = shift;
        dodge.down = down;
        return;
      }
      shift = right - (hit.left - PAD);
    }
  }

  function pageControlIn(left, top, w, h) {
    for (let x = left; x <= left + w; x += Math.min(12, w)) {
      for (const y of [top + 2, top + h / 2, top + h - 2]) {
        const inner = target.getRootNode();
        for (const el of [...(inner === document ? [] : inner.elementsFromPoint(x, y)), ...document.elementsFromPoint(x, y)]) {
          if (el === hostEl) continue;
          if (holdsTarget(el)) break;   // below this is only the player
          const control = el.closest("button, a, input, select, [role='button'], [onclick]") ||
            (getComputedStyle(el).cursor === "pointer" ? el : null);
          if (!control || holdsTarget(control)) continue;
          const b = control.getBoundingClientRect();
          // Bigger than this is a click-anywhere layer, not a button.
          if (b.width && b.width <= 96 && b.height <= 96) return b;
        }
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Dragging
   * ---------------------------------------------------------------- */

  function onPillDown(e) {
    if (e.button !== 0 || !e.isTrusted) return;
    suppressClick = false;
    const box = root.getBoundingClientRect();
    press = {
      id: e.pointerId, pill: e.currentTarget,
      x: e.clientX, y: e.clientY, dx: e.clientX - box.left, dy: e.clientY - box.top,
      timer: setTimeout(beginDrag, HOLD_MS),
    };
    addEventListener("pointermove", onDragMove, true);
    addEventListener("pointerup", endPress, true);
    addEventListener("pointercancel", endPress, true);
  }

  function beginDrag() {
    if (!press || drag) return;
    clearTimeout(press.timer);
    closePanel();
    drag = { dx: press.dx, dy: press.dy, x: press.x, y: press.y };
    suppressClick = true;
    root.classList.add("dragging");
    // Keeps the drag alive over iframes. Only now, because capturing at press
    // time would take the click away from the buttons.
    try { press.pill.setPointerCapture(press.id); } catch { /* pointer already gone */ }
  }

  function onDragMove(e) {
    if (!press || e.pointerId !== press.id) return;
    if (!drag && Math.hypot(e.clientX - press.x, e.clientY - press.y) >= DRAG_PX) beginDrag();
    if (!drag) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    position();
  }

  function endPress(e) {
    if (!press || e.pointerId !== press.id) return;
    clearTimeout(press.timer);
    removeEventListener("pointermove", onDragMove, true);
    removeEventListener("pointerup", endPress, true);
    removeEventListener("pointercancel", endPress, true);
    if (drag && target) {
      const box = { left: parseFloat(root.style.left), top: parseFloat(root.style.top) };
      const a = pillArea(root.offsetWidth || 120);
      const frac = (v, lo, hi) => (hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0);
      settings.pillPos = { fx: frac(box.left, a.x0, a.x1), fy: frac(box.top, a.y0, a.y1) };
      send({ type: "vg:settings.set", patch: { pillPos: settings.pillPos } });
    }
    drag = press = null;
    root.classList.remove("dragging");
  }

  function track() {
    position();
    rafId = requestAnimationFrame(track);
  }

  function show(video) {
    if (!settings.overlayEnabled) return;
    buildOverlay();
    if (target === video && root.classList.contains("visible")) return;
    if (target !== video) {
      closePanel();
      resetPill(0);
      clearTimeout(resetTimer);
      activeJob = null;
      setState("idle");
      fill.style.width = "0%";
      labelEl.textContent = "Download";
    }
    target = video;
    targetUrl = resolveUrl(video);
    root.style.setProperty("--vg-idle-opacity", String(settings.overlayOpacity));
    root.classList.add("visible");
    position();
    if (!rafId) track();
  }

  let hideTimer = null;
  function hide(immediate = false) {
    if (!root) return;
    if (open || press || (activeJob && root.classList.contains("state-busy"))) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      root.classList.remove("visible");
      target = null;
      cancelAnimationFrame(rafId);
      rafId = 0;
    }, immediate ? 0 : 220);
  }
  function keepAlive() { clearTimeout(hideTimer); }

  function videoUnder(x, y) {
    const smallest = (videos) => {
      let best = null;
      for (const v of videos) {
        if (!eligible(v)) continue;
        const r = box(v);
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          if (!best || r.width * r.height < best.area) best = { el: v, area: r.width * r.height };
        }
      }
      return best && best.el;
    };
    return smallest(document.querySelectorAll("video")) || smallest(shadowVideos());
  }

  document.addEventListener("pointermove", (e) => {
    if (!settings.overlayEnabled || press || isRetired()) return;
    const now = performance.now();
    if (now - lastMove < MOVE_THROTTLE) return;
    lastMove = now;
    const v = videoUnder(e.clientX, e.clientY);
    if (v) { keepAlive(); show(v); }
    else if (root && root.classList.contains("visible")) hide();
  }, { passive: true, capture: true });

  /* ---------------------------------------------------------------- *
   * Menu
   * ---------------------------------------------------------------- */

  function closePanel() {
    if (!root) return;
    open = false;
    onceDir = null;
    subs = fileType = undefined;
    root.classList.remove("open");
    moreBtn.setAttribute("aria-expanded", "false");
  }

  function onDocPointerDown(e) {
    if (!open) return;
    if (e.composedPath().includes(hostEl)) return;
    closePanel();
  }

  function onKeyDown(e) {
    if (e.key === "Escape" && open) { closePanel(); e.stopPropagation(); }
  }

  function row({ name, meta, mode, quality, isDefault, url }) {
    const b = document.createElement("button");
    b.className = "item" + (isDefault ? " default" : "");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.innerHTML = `<span class="dot"></span><span class="name"></span><span class="meta"></span>`;
    b.querySelector(".name").textContent = name;
    b.querySelector(".meta").textContent = meta || "";
    b.addEventListener("click", () => {
      const dir = onceDir, picked = mode === "mp4" ? { subs, type: fileType } : {};
      closePanel();
      startDownload(mode, quality, url, dir, picked);
    });
    return b;
  }

  // "Save to" row: picks a folder for the next download only. The default
  // folder is changed in the popup's settings, not here.
  function destRow(caps) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dest" + (onceDir ? " once" : "");
    b.innerHTML = `${ICONS.folder}<span class="where"><span class="k"></span><span class="p"><bdi></bdi></span></span><span class="c"></span>`;
    const dir = onceDir || settings.downloadDir || (caps && caps.defaultDir) || "Downloads\\VidGrab";
    b.querySelector(".k").textContent = onceDir ? "Save to (this time only)" : "Save to";
    b.querySelector("bdi").textContent = dir;
    b.querySelector(".c").textContent = "Change";
    b.title = `${dir}\nClick to choose another folder for this download only`;
    b.addEventListener("click", async () => {
      b.disabled = true;
      b.querySelector(".c").textContent = "Choosing…";
      const res = await send({ type: "vg:pickFolder" });
      if (!open || !menu) return;
      if (res && res.path) onceDir = res.path;
      renderPanel(...menu);
      if (!res || res.ok === false) {
        panel.querySelector(".dest .k").textContent = (res && res.error) || "Could not open the folder dialog";
      }
    });
    return b;
  }

  function langName(track) {
    if (/^und(-|$)/.test(track.lang)) return track.name || "As in the player";
    const code = track.lang.replace("auto:", "");
    let name = track.name;
    try { name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) || name; } catch { /* a code of the site's own */ }
    return `${name || code}${track.auto ? " (automatic)" : ""}`;
  }

  // The track that a remembered choice comes down to on this video.
  function subTrack(tracks) {
    const want = subs === undefined ? settings.subtitles : subs;
    if (want === "off") return null;
    if (!want || want === "page") {
      return tracks.filter((t) => t.page != null).sort((a, b) => a.page - b.page)[0] || null;
    }
    const base = (l) => l.replace("auto:", "").split(/[-_]/)[0].toLowerCase();
    return tracks.find((t) => t.lang === want) ||
      tracks.find((t) => base(t.lang) === base(want) && (!t.auto || want.startsWith("auto:"))) || null;
  }

  // A row that leads to a menu of its own.
  function choiceRow(name, value, go) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item";
    b.innerHTML = `<span class="dot"></span><span class="name"></span><span class="meta"></span>`;
    b.querySelector(".name").textContent = name;
    b.querySelector(".meta").textContent = `${value} ›`;
    b.addEventListener("click", go);
    return b;
  }

  function line(text, on, click) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item" + (on ? " default" : "");
    b.innerHTML = `<span class="dot"></span><span class="name"></span>`;
    b.querySelector(".name").textContent = text;
    b.addEventListener("click", click);
    panel.appendChild(b);
  }

  const TYPES = { track: "MP4", mkv: "MKV", burn: "MP4, hardcoded subtitles" };
  // Nothing to hardcode in a video without subtitles. (A bare stream may have some.)
  const canBurn = (state, data) => state !== "ready" || !!subTrack(data.info.subtitles || []);
  function typeNow(state, data) {
    const type = fileType || (TYPES[settings.subtitlesAs] ? settings.subtitlesAs : "track");
    return type === "burn" && !canBurn(state, data) ? "track" : type;
  }
  const typeRow = (state, data) => choiceRow("File type", TYPES[typeNow(state, data)], () => typeMenu(state, data));

  function typeMenu(state, data) {
    panel.replaceChildren();
    line("‹ Back", false, () => renderPanel(state, data));
    for (const [type, name] of Object.entries(TYPES)) {
      if (type === "burn" && !canBurn(state, data)) continue;
      line(name, type === typeNow(state, data), () => { fileType = type; renderPanel(state, data); });
    }
    panel.scrollTop = 0;
  }

  function subsRow(data) {
    const now = subTrack(data.info.subtitles);
    return choiceRow("Subtitles", now ? langName(now) : "Off", () => subsMenu(data));
  }

  function subsMenu(data) {
    panel.replaceChildren();
    const now = subTrack(data.info.subtitles);
    line("‹ Back", false, () => renderPanel("ready", data));
    const pick = (value) => () => { subs = value; renderPanel("ready", data); };
    line("Off", !now, pick("off"));
    // Languages the reader knows come first; TED has fifty.
    const mine = navigator.languages.map((l) => l.split("-")[0]);
    const rank = (t) => { const i = mine.indexOf(t.lang.replace("auto:", "").split("-")[0]); return i < 0 ? 99 : i; };
    for (const t of [...data.info.subtitles].sort((a, b) => rank(a) - rank(b) || langName(a).localeCompare(langName(b)))) {
      line(langName(t), t === now, pick(/^und(-|$)/.test(t.lang) ? "page" : t.lang));
    }
    panel.scrollTop = 0;
  }

  function listRow(url) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item";
    b.innerHTML = `<span class="dot"></span><span class="name">Choose from the whole list…</span>`;
    b.addEventListener("click", () => { closePanel(); send({ type: "vg:openList", url }); });
    return b;
  }

  function managerRow() {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item";
    b.innerHTML = `<span class="dot"></span><span class="name">Show all downloads</span>`;
    b.addEventListener("click", () => { closePanel(); send({ type: "vg:openManager" }); });
    return b;
  }

  function renderPanel(state, data) {
    menu = [state, data];
    panel.replaceChildren();

    if (state === "loading") {
      const d = document.createElement("div");
      d.className = "msg";
      d.innerHTML = `<span style="display:inline-flex;align-items:center;gap:8px"><span class="spin"></span> Reading available formats…</span>`;
      panel.appendChild(d);
      return;
    }

    if (state === "nohost") {
      const d = document.createElement("div");
      d.className = "msg err";
      d.textContent = "Helper app not reachable. Open the VidGrab toolbar popup for setup instructions.";
      panel.appendChild(d);
      return;
    }

    if (state === "error") {
      const d = document.createElement("div");
      d.className = "msg err";
      d.textContent = data || "Could not read this video.";
      panel.appendChild(d);
      return;
    }

    if (state === "fallback") {
      const note = document.createElement("div");
      note.className = "msg";
      note.textContent = `${data.error || "Could not read this page."} These are the streams it loaded:`;
      panel.appendChild(note);
      panel.appendChild(destRow(data.caps));
      panel.appendChild(typeRow(state, data));
      streamRows("Detected streams", data.media);

      const sep = document.createElement("div");
      sep.className = "sep";
      panel.appendChild(sep);
      const ag = document.createElement("div");
      ag.className = "group";
      ag.innerHTML = `${ICONS.note}<span>Sound only, MP3</span>`;
      panel.appendChild(ag);
      panel.appendChild(row({
        name: "Extract MP3",
        meta: `${settings.defaultAudioBitrate} kbps`,
        mode: "mp3", quality: settings.defaultAudioBitrate,
        url: data.media[0].url,
      }));
      panel.appendChild(Object.assign(document.createElement("div"), { className: "sep" }));
      panel.appendChild(managerRow());
      return;
    }

    const info = data.info || {};
    const head = document.createElement("div");
    head.className = "head";
    head.innerHTML = `<div class="t"></div><div class="s"></div>`;
    head.querySelector(".t").textContent = info.title || "Untitled";
    head.querySelector(".s").textContent = [
      info.uploader,
      info.duration ? fmtDuration(info.duration) : null,
    ].filter(Boolean).join("  ·  ");
    panel.appendChild(head);
    panel.appendChild(destRow(data.caps));
    if (info.list) panel.appendChild(listRow(info.list));

    const vg = document.createElement("div");
    vg.className = "group";
    vg.innerHTML = `${ICONS.film}<span>Video</span>`;
    panel.appendChild(vg);
    panel.appendChild(typeRow(state, data));
    if ((info.subtitles || []).length) panel.appendChild(subsRow(data));

    panel.appendChild(row({
      name: "Best available",
      meta: info.bestHeight ? `${info.bestHeight}p` : "",
      mode: "mp4", quality: "best",
      isDefault: settings.defaultVideoQuality === "best",
    }));

    for (const f of info.videoFormats || []) {
      panel.appendChild(row({
        name: `${f.height}p${f.fps && f.fps >= 50 ? ` ${Math.round(f.fps)}` : ""}`,
        meta: f.filesize ? `${f.approx ? "~" : ""}${fmtBytes(f.filesize)}` : "",
        mode: "mp4", quality: f.height,
        isDefault: settings.defaultVideoQuality === f.height,
      }));
    }

    panel.appendChild(Object.assign(document.createElement("div"), { className: "sep" }));

    const ag = document.createElement("div");
    ag.className = "group";
    ag.innerHTML = `${ICONS.note}<span>Sound only, MP3</span>`;
    panel.appendChild(ag);

    for (const kbps of [320, 192, 128]) {
      panel.appendChild(row({
        name: `${kbps} kbps`,
        meta: info.duration ? fmtBytes((kbps * 1000 / 8) * info.duration) : "",
        mode: "mp3", quality: kbps,
        isDefault: settings.defaultAudioBitrate === kbps,
      }));
    }

    if (data.media && data.media.length > 1) {
      panel.appendChild(Object.assign(document.createElement("div"), { className: "sep" }));
      streamRows("Not the right one? Also seen", data.media);
    }

    if (data.caps && data.caps.ffmpeg === false) {
      const w = document.createElement("div");
      w.className = "msg err";
      w.textContent = "ffmpeg not found - MP3 and high-resolution video need it. See the popup for setup.";
      panel.appendChild(w);
    }

    panel.appendChild(Object.assign(document.createElement("div"), { className: "sep" }));
    panel.appendChild(managerRow());
  }

  function streamRows(title, media) {
    const g = document.createElement("div");
    g.className = "group";
    g.innerHTML = `${ICONS.film}<span></span>`;
    g.querySelector("span").textContent = title;
    panel.appendChild(g);
    for (const m of media.slice(0, 8)) {
      let name = m.kind === "manifest" ? "Adaptive stream" : m.kind === "audio" ? "Audio track" : "Direct file";
      if (m.ad) name = "Probably an ad";
      else if (m.silent) name = "File, maybe without sound";
      panel.appendChild(row({
        name,
        meta: [hostOf(m.url), fmtBytes(m.size)].filter(Boolean).join(" · "),
        mode: "mp4", quality: "best", url: m.url,
      }));
    }
  }

  const hostOf = (url) => { try { return new URL(url).hostname.split(".").slice(-2).join("."); } catch { return ""; } };

  // What only the page knows about the video under the pill.
  function videoFacts() {
    return {
      referer: pageUrl(),
      direct: target ? directSrc(target) : null,
      duration: target && isFinite(target.duration) ? target.duration : null,
      tracks: target ? videoTracks(target) : [],
    };
  }

  const PROTECTED = "This video is copy-protected (DRM), so it cannot be downloaded.";

  async function togglePanel() {
    if (open) { closePanel(); return; }
    open = true;
    root.classList.add("open");
    moreBtn.setAttribute("aria-expanded", "true");
    position();
    renderPanel("loading");

    const status = await send({ type: "vg:status" });
    if (!status || !status.ok) { renderPanel("nohost"); return; }

    const facts = videoFacts();
    const encrypted = !!(target && target.mediaKeys);
    const res = await send({ type: "vg:probe", url: targetUrl, ...facts });
    if (!open) return;
    const known = res && res.ok;
    let media = [];
    // A page with several videos may have answered for another one.
    const other = known && res.info.duration && facts.duration &&
      Math.abs(res.info.duration - facts.duration) > Math.max(3, facts.duration * 0.05);
    if (!known || res.info.guess || other) {
      // Also list what the page was seen loading.
      const sniff = await send({ type: "vg:sniffed", ...facts });
      if (!open) return;
      media = ((sniff && sniff.media) || []).filter((m) => !m.drm);
    }
    if (known) renderPanel("ready", { info: res.info, caps: status.caps, media });
    else if (encrypted) renderPanel("error", PROTECTED);
    else if (media.length) renderPanel("fallback", { media, caps: status.caps, error: res && res.error });
    else renderPanel("error", res && res.error);
  }

  function onMoreClick(e) { e.preventDefault(); e.stopPropagation(); togglePanel(); }

  /* ---------------------------------------------------------------- *
   * Downloading
   * ---------------------------------------------------------------- */

  function onMainClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (activeJob && root.classList.contains("state-busy")) {
      send({ type: "vg:cancel", jobId: activeJob });
      return;
    }
    startDownload("mp4", settings.defaultVideoQuality ?? "best");
  }

  // outdir: a folder for this download only.
  async function startDownload(mode, quality, urlOverride, outdir, picked = {}) {
    clearTimeout(resetTimer);
    setState("busy");
    fill.style.width = "2%";
    labelEl.textContent = mode === "mp3" ? "MP3…" : "Starting…";
    icoNormal.innerHTML = ICONS.download;
    mainBtn.title = "Click to cancel";

    const res = await send({
      type: "vg:download",
      url: urlOverride || targetUrl,
      ...videoFacts(),
      mode, quality, outdir,
      ...(picked.subs !== undefined && { subs: picked.subs, keepSubs: true }),
      ...(picked.type && { subsAs: picked.type }),
    });
    if (!res || !res.ok) {
      activeJob = null;
      setState("error");
      icoNormal.innerHTML = ICONS.warn;
      labelEl.textContent = "Failed";
      mainBtn.title = (res && res.error) || "Download failed";
      resetPill(4000);
      return;
    }
    activeJob = res.jobId;
  }

  // The popup wants to know which video to offer. Every frame reports its
  // biggest one, and the background page compares them.
  function reportTarget(nonce) {
    const area = (v) => { const r = box(v); return r.width * r.height; };
    const v = [...document.querySelectorAll("video"), ...shadowVideos()]
      .filter(eligible).sort((a, b) => area(b) - area(a))[0];
    if (!v) return;
    send({
      type: "vg:frameReport", nonce, area: area(v), url: resolveUrl(v), referer: pageUrl(),
      direct: directSrc(v), duration: isFinite(v.duration) ? v.duration : null, drm: !!v.mediaKeys,
      tracks: videoTracks(v),
    });
  }

  // A playlist or subtitle file that the server only gives to this page.
  // Firefox: content.fetch is the page's own, with its Referer.
  async function readForPlayer(url, peek) {
    try {
      const get = typeof content !== "undefined" && content.fetch ? content.fetch.bind(content) : fetch;
      const res = await get(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok || Number(res.headers.get("content-length")) > 5e6) return { text: null };
      const text = await res.text();
      if (peek && !/^\uFEFF?\s*WEBVTT|^\uFEFF?\s*\[Script Info\]|^\s*\d\d:\d\d:\d\d[,.]\d{3} --> /m.test(text.slice(0, 2000))) return { text: null };
      return { text: text.length < 5e6 ? text : null };
    } catch { return { text: null }; }
  }

  // Room for about 25 letters.
  function busyLabel(j) {
    const percent = `${Math.round(j.percent || 0)}%`;
    if (j.stage === "updating") return "Updating…";
    if (j.wait) return `${percent} · Site busy, ${j.wait} s`;
    const name = {
      video: "Picture", audio: "Sound", merging: "Joining", converting: "Converting", sound: "Sound",
      subtitles: "Subtitles", mkv: "MKV", burning: "Subtitles",
    }[j.stage];
    if (name && j.steps && j.steps.length > 1) return `${percent} · ${name} (${j.step + 1}/${j.steps.length})`;
    return [percent, j.speed].filter(Boolean).join(" · ");
  }

  api.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === "vg:read") return readForPlayer(msg.url, msg.peek);
    if (msg.type === "vg:frameTarget") { reportTarget(msg.nonce); return; }
    if (msg.type === "vg:settings" && msg.settings) {
      settings = { ...settings, ...msg.settings };
      if (!settings.pillPos) dodge.video = null;
      if (root) root.style.setProperty("--vg-idle-opacity", String(settings.overlayOpacity));
      if (!settings.overlayEnabled) hide(true);
      return;
    }
    if (msg.type !== "vg:job" || !msg.job || msg.job.id !== activeJob || !root) return;

    const j = msg.job;
    if (j.stage === "canceling" || j.status === "paused") {
      // The rest of its life is in the downloads window.
      resetPill(0);
    } else if (j.status === "running" || j.status === "queued") {
      setState("busy");
      fill.style.width = `${Math.max(2, Math.min(100, j.percent || 0))}%`;
      labelEl.textContent = busyLabel(j);
    } else if (j.status === "done") {
      setState("done");
      fill.style.width = "100%";
      icoNormal.innerHTML = ICONS.check;
      labelEl.textContent = "Saved";
      mainBtn.title = j.file || "Saved";
      resetPill(3000);
    } else if (j.status === "canceled") {
      resetPill(0);
    } else if (j.status === "error") {
      setState("error");
      fill.style.width = "0%";
      icoNormal.innerHTML = ICONS.warn;
      labelEl.textContent = "Failed";
      mainBtn.title = target && target.mediaKeys ? PROTECTED : j.error || "Download failed";
      resetPill(5000);
    }
  });

  /* ---------------------------------------------------------------- *
   * Helpers
   * ---------------------------------------------------------------- */

  function send(msg) {
    return api.runtime.sendMessage(msg).catch(() => null);
  }

  function fmtDuration(sec) {
    sec = Math.round(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
             : `${m}:${String(s).padStart(2, "0")}`;
  }

  function fmtBytes(n) {
    if (!n || !isFinite(n)) return "";
    const u = ["B", "KB", "MB", "GB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
  }

  send({ type: "vg:settings.get" }).then((r) => {
    if (r && r.ok) {
      settings = { ...settings, ...r.settings };
      if (root) root.style.setProperty("--vg-idle-opacity", String(settings.overlayOpacity));
    }
  });
})();
