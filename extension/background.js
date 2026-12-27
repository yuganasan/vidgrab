/* VidGrab - background page
 *
 * Owns the single long-lived connection to the native helper, turns UI
 * requests into host commands, and fans progress events back out to the
 * popup and to any content-script overlay that started a job.
 */

const api = globalThis.browser ?? globalThis.chrome;

const HOST_NAME = "vidgrab";
const PROBE_TTL_MS = 5 * 60 * 1000;

// Not told by "browser": Chrome has that name as well by now.
const IN_CHROME = !!globalThis.ServiceWorkerGlobalScope;

// Chrome cannot draw an SVG in a notification.
const NOTIFY_ICON = IN_CHROME ? "icons/icon-128.png" : "icons/icon.svg";

const DEFAULT_SETTINGS = {
  overlayEnabled: true,
  overlayOpacity: 0.45,
  defaultVideoQuality: "best", // "best" | 2160 | 1440 | 1080 | 720 | 480 | 360
  defaultAudioBitrate: 192,    // 320 | 192 | 128
  downloadDir: "",             // empty -> host default (~/Downloads/VidGrab)
  notifyOnFinish: true,
  useBrowserSession: false,    // opt-in: hand the browser's cookies to the helper
  pillPos: null,               // {fx, fy} within the video, once dragged somewhere
  openManagerOnStart: false,
  subtitles: null,             // null or "page": those the player shows. "off", or a language:
                               // "tr", "auto:tr" (automatic ones will do)
  subtitlesAs: "track",        // the video file. "track": MP4, "mkv": MKV, "burn": MP4 with the
                               // subtitles in the picture
  subtitleFiles: false,        // also save them as .srt next to the video
  autoUpdate: false,           // false: ask before installing anything
  lastPickedDir: "",           // where the one-off folder dialog starts
};

/* ------------------------------------------------------------------ *
 * Native host plumbing
 * ------------------------------------------------------------------ */

let port = null;
let hostState = { connected: false, error: null, caps: null };
let hostAnswered = false;      // tells a crashed helper from one that never started
let nextRpcId = 1;
const pending = new Map();     // rpcId -> {resolve, reject, timer}
const jobs = new Map();        // jobId -> job record
const probeCache = new Map();  // url -> {at, data}

function connectHost() {
  if (port) return port;
  try {
    port = api.runtime.connectNative(HOST_NAME);
  } catch (e) {
    hostState = { connected: false, error: String((e && e.message) || e), caps: null };
    port = null;
    return null;
  }

  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const err = api.runtime.lastError;
    const crashed = hostAnswered;
    hostAnswered = false;
    port = null;
    hostState = {
      connected: false,
      error: err ? (err.message || String(err)) : "Helper disconnected.",
      caps: null,
    };
    // Fail everything still in flight so the UI never hangs.
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(hostState.error), { crashed }));
    }
    pending.clear();
    for (const job of jobs.values()) {
      if (!isActive(job) || job.waiting) continue;
      if (crashed && !job.revived && !job.stopping) {   // once, from the partial files
        job.revived = true;
        startJob(job);
        continue;
      }
      job.status = "error";
      job.stage = "error";
      job.error = hostState.error;
      broadcastJob(job);
    }
  });

  hostState = { connected: true, error: null, caps: null };
  return port;
}

/* A new yt-dlp is only loaded by a fresh helper process. Restarting kills
 * whatever is in flight, so it waits until nothing is. */

let restartPending = false;

function hostBusy(exceptJobId) {
  if (pending.size) return true;
  for (const j of jobs.values()) {
    if (j.id !== exceptJobId && isActive(j)) return true;
  }
  return false;
}

function restartIfIdle(exceptJobId) {
  if (!restartPending || hostBusy(exceptJobId)) return false;
  restartPending = false;
  if (port) port.disconnect();   // the next rpc() starts a new one
  port = null;
  hostState = { connected: false, error: null, caps: null };
  probeCache.clear();
  return true;
}

/* Updates. The helper looks for them once a day and after a failure; what it
 * finds is only offered. Unless the setting says otherwise, nothing is installed
 * before the user has pressed Update. */

let updates = null;            // {ytdlp, app} from the helper, each with "to"
let snoozed = null;            // updateKey() of what got "Not now"
let reloadPending = false;     // Chrome: this extension's files were replaced

const updateKey = () => (updates && (updates.app || updates.ytdlp)
  ? [updates.app && updates.app.to, updates.ytdlp && updates.ytdlp.to].join("|") : null);

const whoAmI = () => ({ browser: IN_CHROME ? "chrome" : "firefox", extension: api.runtime.getManifest().version });

async function checkUpdates(how = {}) {
  updates = (await rpc("updates", { ...how, ...whoAmI() }, 90000)).updates;
  snoozed = (await api.storage.local.get("snoozed")).snoozed || null;
  updateBadge();
  return updates;
}

async function announceUpdates() {
  await checkUpdates();
  const key = updateKey();
  if (!key) return;
  // In Zen the add-on is always confirmed by hand, so there is no quiet way.
  if ((await getSettings()).autoUpdate && !(updates.app && updates.app.how.includes("addon"))) {
    await installUpdates();
    return;
  }
  const { announced } = await api.storage.local.get("announced");
  if (announced === key) return;
  await api.storage.local.set({ announced: key });
  api.notifications.create("vidgrab-update", {
    type: "basic", iconUrl: api.runtime.getURL(NOTIFY_ICON), title: "VidGrab: update available",
    message: "Click the VidGrab button in the toolbar to see what is new and install it.",
  });
}

async function installUpdates() {
  if (!updateKey()) return { ok: false, error: "There is nothing to install." };
  const { app, ytdlp } = updates;
  const res = await rpc("install", { ...whoAmI(), app: app && app.to, ytdlp: ytdlp && ytdlp.to }, 420000);
  updates = null;
  updateBadge();
  if (res.restart) restartPending = true;
  if (res.files && IN_CHROME) await noticeNewFiles(app.to);
  // After the reply below has reached the popup.
  setTimeout(() => { restartIfIdle(); reloadIfIdle(); }, 1500);
  return { ok: true, addon: res.addon, busy: hostBusy(), to: app && app.to };
}

// Reloading cuts off downloads, so it waits for them. Chrome also starts the new
// files by itself the next time it is opened.
async function reloadIfIdle() {
  if (!reloadPending || hostBusy()) return;
  const { reloading } = await api.storage.local.get("reloading");
  reloadPending = false;
  await api.storage.local.set({ reloadedFor: reloading });
  await jobsReady;
  await saveJobsNow();
  api.runtime.reload();
}

// Once per version: Chrome may be running a copy in some other folder, which no
// number of reloads would change.
async function noticeNewFiles(onDisk) {
  if (!IN_CHROME || !onDisk || onDisk === api.runtime.getManifest().version) return;
  if ((await api.storage.local.get("reloadedFor")).reloadedFor === onDisk) return;
  await api.storage.local.set({ reloading: onDisk });
  reloadPending = true;
}

// Sites break old yt-dlp versions all the time. After a failure, true means a
// newer one was just loaded and the same request is worth repeating.
let ytdlpIsOld = false;
async function updatedAfterFailure(exceptJobId) {
  try {
    const { ytdlp } = await checkUpdates({ onFailure: true });
    ytdlpIsOld = !!ytdlp;
    if (!ytdlp || !(await getSettings()).autoUpdate) return false;
    await rpc("install", { ...whoAmI(), ytdlp: ytdlp.to }, 420000);
    ytdlpIsOld = false;
    restartPending = true;
    return restartIfIdle(exceptJobId);
  } catch { return false; }
}

const withUpdateHint = (error) => (ytdlpIsOld && error && !/DRM/.test(error)
  ? `${error} A newer yt-dlp is out, which often fixes this: open VidGrab in the toolbar, update, and try again.`
  : error);

/* Errors of the extension itself go to the helper's log, next to its own. */

function logError(text, jobId) {
  if (port) rpc("log", { text: String(text), error: true, jobId }, 10000).catch(() => {});
}
globalThis.addEventListener("error", (e) => logError((e.error && e.error.stack) || e.message));
globalThis.addEventListener("unhandledrejection", (e) => logError((e.reason && e.reason.stack) || e.reason));

function rpc(command, payload = {}, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const p = connectHost();
    if (!p) {
      reject(new Error(hostState.error || "Helper not reachable."));
      return;
    }
    const id = nextRpcId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Helper did not answer in time."));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      p.postMessage({ rpc: id, command, ...payload });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

function onHostMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  hostAnswered = true;

  // Reply to an rpc() call.
  if (msg.rpc != null && pending.has(msg.rpc)) {
    const { resolve, reject, timer } = pending.get(msg.rpc);
    clearTimeout(timer);
    pending.delete(msg.rpc);
    if (msg.ok === false) reject(new Error(msg.error || "Helper error."));
    else resolve(msg);
    // Later, so whoever awaited this reply can send a follow-up first.
    if (restartPending) setTimeout(restartIfIdle, 1000);
    return;
  }

  if (msg.event === "updates-checked") {
    announceUpdates().catch(() => {});
    return;
  }

  // Unsolicited job event.
  if (msg.event && msg.jobId) {
    const job = jobs.get(msg.jobId);
    if (!job) return;

    if (msg.event === "progress") {
      if (job.stopping) return;   // "Pausing..." must not flip back to a percentage
      job.status = "running";
      job.percent = msg.percent ?? job.percent;
      job.speed = msg.speed ?? null;
      job.bps = msg.bps ?? null;
      job.eta = msg.eta ?? null;
      job.done = msg.done ?? job.done;
      job.total = msg.total ?? job.total;
      job.stage = msg.stage || job.stage;
      job.steps = msg.steps ?? job.steps;
      job.step = msg.step ?? job.step;
      job.part = msg.part ?? job.part;
      job.wait = msg.wait ?? null;
      job.thumbnail = msg.thumbnail ?? job.thumbnail;
      job.height = msg.height ?? job.height;
      job.source = msg.source ?? job.source;
      if (msg.title) job.title = msg.title;
    } else if (msg.event === "done") {
      job.status = "done";
      job.percent = 100;
      job.file = msg.file || null;
      job.stage = "done";
      job.note = msg.note || null;
      job.total = msg.total ?? job.total;
      job.done = job.total;
      job.finishedAt = Date.now();
      job.temps = [];
      if (msg.title) job.title = msg.title;
      notifyDone(job);
    } else if (msg.event === "error") {
      job.temps = msg.temps || job.temps;
      if (!job.stopping && !msg.canceled && !job.retried) {
        retryAfterUpdate(job, msg.error);
        return;
      }
      if (job.stopping) { settleStopped(job); return; }
      job.status = msg.canceled ? "canceled" : "error";
      job.error = msg.error || null;
      job.stage = job.status;
    }
    broadcastJob(job);
    restartIfIdle();
    reloadIfIdle();
  }
}

async function retryAfterUpdate(job, error) {
  job.retried = true;
  job.stage = "updating";
  broadcastJob(job);
  const again = await updatedAfterFailure(job.id);
  if (!isActive(job)) return;   // paused or canceled meanwhile
  if (again) {
    job.stage = "starting";
    job.percent = 0;
    await startJob(job);
    return;
  }
  job.status = "error";
  job.stage = "error";
  job.error = withUpdateHint(error) || null;
  broadcastJob(job);
  restartIfIdle();
  reloadIfIdle();
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

async function getSettings() {
  const stored = await api.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

async function setSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await api.storage.local.set({ settings: next });
  // Let open tabs update their overlay immediately.
  const tabs = await api.tabs.query({});
  for (const t of tabs) {
    api.tabs.sendMessage(t.id, { type: "vg:settings", settings: next }).catch(() => {});
  }
  return next;
}

/* ------------------------------------------------------------------ *
 * Media sniffer
 *
 * yt-dlp knows ~1800 sites. For everything else, watch what the page
 * actually loads and offer those streams as a fallback. Manifests (HLS/DASH)
 * matter most - handing yt-dlp an .m3u8 gets every variant and the right
 * audio track, which beats grabbing one progressive file.
 * ------------------------------------------------------------------ */

const MAX_SNIFFED_PER_TAB = 40;
const sniffed = new Map();     // tabId -> Map(key -> entry), see recordMedia()
const lastPage = new Map();    // tabId -> address, without a plain #fragment
const pageSince = new Map();   // tabId -> when a page without reloads last moved on

/* Chrome stops an idle background script after 30 seconds and starts it again
 * for the next event, so there the lists above live in session storage too. */
const sessionStore = IN_CHROME ? api.storage.session : null;
let restored = !sessionStore;
const sniffReady = !sessionStore ? Promise.resolve() : sessionStore.get("sniffer").then(({ sniffer }) => {
  if (!sniffer) return;
  for (const [tabId, entries] of sniffer.sniffed) sniffed.set(tabId, new Map(entries));
  for (const [tabId, page] of sniffer.lastPage) lastPage.set(tabId, page);
  for (const [tabId, at] of sniffer.pageSince) pageSince.set(tabId, at);
}).catch(() => {}).then(() => { restored = true; });

let sniffTimer = null;
function saveSniffer() {
  if (!sessionStore || sniffTimer) return;
  sniffTimer = setTimeout(() => {
    sniffTimer = null;
    sessionStore.set({ sniffer: {
      // "read" is the promise of inspect(); without it the manifest is read again
      sniffed: [...sniffed].map(([id, m]) => [id, [...m].map(([key, { read, ...entry }]) => [key, entry])]),
      lastPage: [...lastPage], pageSince: [...pageSince],
    } }).catch(() => {});
  }, 500);
}

// Events that arrive before the lists are back wait for them, in order.
const sniffing = (fn) => (...args) => {
  const run = () => { fn(...args); saveSniffer(); };
  if (restored) run(); else sniffReady.then(run);
};

const MANIFEST_RE = /\.(m3u8|mpd)(\?|#|$)/i;
const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mov|m4a|mp3|aac|ogg|opus|flac|wav)(\?|#|$)/i;
const SUBS_RE = /\.(vtt|srt|ass|ssa)(\?|#|$)/i;
const MAX_SUBS_PER_TAB = 25;   // a live caption stream is hundreds of little files
const PLAIN_RE = /^\s*(text\/plain|text\/x-\S+|(application|binary)\/(octet-stream|x-subtitle|srt|x-ass))?\s*(;|$)/i;
// HLS/DASH segments are noise - the manifest already describes them.
const SEGMENT_RE = /\.(ts|m4s|cmfv|cmfa)(\?|#|$)|\/seg(ment)?[-_]?\d+|[?&]range=/i;
// Some players fetch one file in pieces and name the piece in the address.
const PIECE_RE = /([?&])(?:bytestart|byteend|bytes)=\d*-?\d*(?=&|#|$)/gi;

const AD_RE = /^https?:\/\/([^/]+\.)?(2mdn\.net|criteo\.(net|com)|adnxs\.com|teads\.tv|innovid\.com|serving-sys\.com|adform\.net|vidban\.com|medyanet-vod\.ercdn\.net)\/|\/gfp_video_ads\//i;
const GOOGLE_VIDEO_RE = /^https?:\/\/[^/]+\.googlevideo\.com\//i;
const GOOGLE_PAGE_RE = /^https?:\/\/([^/]+\.)?(youtube|youtube-nocookie|google|googleapis|blogger)\.com\//i;

// Google serves video ads from the same hosts as YouTube's own videos.
function isAd(url, page) {
  return AD_RE.test(url) || (GOOGLE_VIDEO_RE.test(url) && !GOOGLE_PAGE_RE.test(page || ""));
}

function classify(url, contentType, size, type) {
  if (MANIFEST_RE.test(url)) return "manifest";
  if (/mpegurl|dash\+xml/i.test(contentType)) return "manifest";
  if (SUBS_RE.test(url) || /^(text\/vtt|application\/x-subrip|text\/x-ssa)/i.test(contentType)) return "subs";
  if (SEGMENT_RE.test(url) || /^(text\/html|video\/mp2t)/i.test(contentType)) return null;
  const isMediaType = /^(video|audio)\//i.test(contentType);
  // Subtitles are often sent as "some file": looked into when it matters.
  if (type === "xmlhttprequest" && PLAIN_RE.test(contentType) && !MEDIA_EXT_RE.test(url) &&
      (size == null || (size > 100 && size < 3e6))) return "maybe";
  if (!isMediaType && !MEDIA_EXT_RE.test(url)) return null;
  // Ignore thumbnail-sized junk and tracking pixels dressed as media.
  if (size != null && size > 0 && size < 128 * 1024) return null;
  return /^audio\//i.test(contentType) ? "audio" : "video";
}

// The whole file, when the address names only a piece of it. Edited as text:
// a signed link must keep the rest byte for byte.
function wholeFile(url) {
  PIECE_RE.lastIndex = 0;
  if (!PIECE_RE.test(url)) return url;
  return url.replace(PIECE_RE, "$1").replace(/([?&])&+/g, "$1").replace(/[?&](?=#|$)/, "");
}

// Players add counters to the address of one and the same file.
function mediaKey(url) {
  const path = url.split(/[?#]/)[0];
  return MANIFEST_RE.test(path) || !MEDIA_EXT_RE.test(path) ? url : path;
}

function recordMedia(details) {
  if (details.tabId == null || details.tabId < 0) return;
  if (details.statusCode >= 300 && details.statusCode !== 304) return;
  let contentType = "", size = null, whole = null;
  for (const h of details.responseHeaders || []) {
    const name = h.name.toLowerCase();
    if (name === "content-type") contentType = h.value || "";
    else if (name === "content-length") size = parseInt(h.value, 10);
    else if (name === "content-range") whole = parseInt((h.value || "").split("/")[1], 10);
  }
  if (details.statusCode === 206) size = whole;

  const url = wholeFile(details.url);
  const piece = url !== details.url;
  if (piece || !Number.isFinite(size)) size = null;
  const kind = classify(url, contentType, size, details.type);
  if (!kind) return;
  if ((kind === "subs" || kind === "maybe") &&
      [...(sniffed.get(details.tabId) || new Map()).values()].filter((m) => m.kind === kind).length >= MAX_SUBS_PER_TAB) return;

  let forTab = sniffed.get(details.tabId);
  if (!forTab) sniffed.set(details.tabId, forTab = new Map());
  const page = details.documentUrl || details.originUrl ||
    (/^https?:/.test(details.initiator || "") ? `${details.initiator}/` : null);   // Chrome: origin only
  const add = (entry) => {
    const key = mediaKey(entry.url);
    if (forTab.has(key)) return;   // later sightings are usually range re-requests
    forTab.set(key, { size: null, type: null, at: Date.now(), tabId: details.tabId, frameId: details.frameId, page,
                      ad: isAd(entry.url, page), ...entry });
  };

  // Reddit plays one ready-made file; its playlist next door has every quality.
  const reddit = url.match(/^https:\/\/(?:packaged-media|v)\.redd\.it\/(\w+)\//);
  if (reddit) add({ url: `https://v.redd.it/${reddit[1]}/DASHPlaylist.mpd`, kind: "manifest", same: mediaKey(url) });
  // A piece belongs to a player that fetches the sound separately.
  add({ url, kind, type: contentType.split(";")[0] || null, size, silent: piece });

  const small = [...forTab.values()].filter((m) => m.kind === "subs" || m.kind === "maybe").length;
  while (forTab.size - small > MAX_SNIFFED_PER_TAB) {
    // The oldest file goes. Manifests stay: the first is usually the master.
    const files = [...forTab].filter(([, m]) => m.kind !== "subs" && m.kind !== "maybe");
    const old = files.find(([, m]) => m.kind !== "manifest") || files[MAX_SNIFFED_PER_TAB / 2];
    forTab.delete(old[0]);
  }
}

function forgetTab(tabId) {
  sniffed.delete(tabId);
  pageSince.delete(tabId);
  lastPage.delete(tabId);
}

try {
  api.webRequest.onHeadersReceived.addListener(
    sniffing(recordMedia),
    { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other", "object"] },
    ["responseHeaders"]
  );
  // Loading a page invalidates whatever we saw before.
  api.webRequest.onBeforeRequest.addListener(
    sniffing((details) => forgetTab(details.tabId)),
    { urls: ["<all_urls>"], types: ["main_frame"] }
  );
} catch (e) {
  console.warn("VidGrab: media sniffer unavailable", e);
}

// A page that changes its address without loading keeps its streams, but those
// of the new address come first. Its video may have started just before.
const onPageMoved = sniffing((tabId, changeInfo) => {
  const page = changeInfo.url.replace(/#(?![!/]).*$/, "");
  if (lastPage.has(tabId) && lastPage.get(tabId) !== page) pageSince.set(tabId, Date.now() - 3000);
  lastPage.set(tabId, page);
});
api.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) onPageMoved(tabId, changeInfo);
});
api.tabs.onRemoved.addListener(sniffing((tabId) => forgetTab(tabId)));

/* What a manifest is can only be told from its text. A master lists every
 * quality and the sound; the playlists it names are single pieces of it, and a
 * page requests those too. */

const SUBS_TEXT_RE = /^\uFEFF?\s*WEBVTT|^\uFEFF?\s*\[Script Info\]|^\s*\d\d:\d\d:\d\d[,.]\d{3} --> /m;

// peek: only the beginning, and null unless that looks like subtitles.
async function readBody(res, peek) {
  if (!peek) return res.text();
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) text += decoder.decode(value, { stream: true });
    if (text.length > 60 || done) {
      if (!SUBS_TEXT_RE.test(text.slice(0, 2000))) { reader.cancel().catch(() => {}); return null; }
      if (done) return text;
    }
  }
}

async function readText(url, m) {
  const peek = !!m && m.kind === "maybe";
  try {
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(String(res.status));
    return await readBody(res, peek);
  } catch (e) {
    // Many servers only answer the page the player is on. So ask from there.
    if (!m || m.tabId == null || m.frameId == null) throw e;
    const res = await api.tabs.sendMessage(m.tabId, { type: "vg:read", url, peek }, { frameId: m.frameId });
    if (peek && res && res.text === null) return null;
    if (!res || typeof res.text !== "string") throw e;
    return res.text;
  }
}

const hlsDuration = (text) => (/#EXT-X-ENDLIST/.test(text)
  ? [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0) || null
  : null);

async function readManifest(m) {
  const text = await readText(m.url, m);
  if (m.kind === "maybe" && text) m.kind = "subs";
  if (m.kind === "maybe") return;
  if (m.kind === "subs") {
    // The pictures above a seek bar come as such a file too.
    m.cues = (text.match(/-->|^Dialogue:/gm) || []).length;
    m.thumbs = /#xywh=|^\S+\.(jpe?g|png|webp)(\?\S*)?\s*$/im.test(text);
    m.ext = /^\uFEFF?WEBVTT/.test(text) ? "vtt" : /^\[Script Info\]/m.test(text) ? "ass" : /-->/.test(text) ? "srt" : null;
    return;
  }
  const abs = (u) => { try { return new URL(u, m.url).href; } catch { return u; } };
  if (/<MPD[\s>]/.test(text)) {
    m.master = true;
    m.drm = /<ContentProtection[^>]+urn:uuid:/i.test(text);
    const d = text.match(/mediaPresentationDuration="PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?"/);
    if (d) m.duration = (d[1] || 0) * 3600 + (d[2] || 0) * 60 + Number(d[3] || 0);
    return;
  }
  m.drm = /#EXT-X-(SESSION-)?KEY:[^\n]*(com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery|urn:uuid:)/i.test(text);
  if (!/#EXT-X-STREAM-INF/.test(text)) {
    m.duration = hlsDuration(text);
    m.captions = /^[^#\s].*\.(web)?vtt(\?|\s*$)/im.test(text);
    if (m.captions) m.parts = [...text.matchAll(/^[^#\s].*$/gm)].map((x) => abs(x[0].trim()));
    return;
  }
  m.master = true;
  const variants = [...text.matchAll(/#EXT-X-STREAM-INF[^\n]*\n(?:#[^\n]*\n|\s*\n)*([^#\s][^\r\n]*)/g)].map((x) => abs(x[1].trim()));
  m.parts = [...variants, ...[...text.matchAll(/URI="([^"]+)"/g)].map((x) => abs(x[1]))];
  // What the captions in it are called.
  const named = (line, key) => (line.match(new RegExp(`[:,]${key}="([^"]*)"`)) || [])[1] || null;
  m.names = [...text.matchAll(/#EXT-X-MEDIA:[^\r\n]*TYPE=SUBTITLES[^\r\n]*/g)].map(([line]) => (
    { url: abs(named(line, "URI") || ""), lang: named(line, "LANGUAGE"), name: named(line, "NAME") }));
  if (variants[0]) m.duration = hlsDuration(await readText(variants[0], m));
}

const inspect = (m) => m.read || (m.read = readManifest(m).catch(() => {}));

/* Everything the tab was seen loading, most likely the wanted video first.
 * at: what the page knows about the video in question - frameId, direct (the
 * file in its <video> tag) and duration, each optional. */
async function sniffedFor(tabId, at = {}) {
  await sniffReady;
  let list = [...(sniffed.get(tabId) || new Map()).values()];
  await Promise.all(list.filter((m) => m.kind === "manifest" && !m.ad).map(inspect));
  list = list.filter((m) => m.kind !== "subs" && m.kind !== "maybe");

  const parts = new Set(list.flatMap((m) => m.parts || []));
  list = list.filter((m) => !m.captions && !(parts.has(m.url) && !m.master));

  const directKey = at.direct && mediaKey(wholeFile(at.direct));
  if (directKey && !list.some((m) => mediaKey(m.url) === directKey)) {
    list.push({
      url: at.direct, kind: MANIFEST_RE.test(at.direct) ? "manifest" : "video", type: null, size: null,
      at: Date.now(), frameId: at.frameId, page: at.page, ad: isAd(at.direct, at.page),
    });
  }

  const isDirect = (m) => !!directKey && (mediaKey(m.url) === directKey || m.same === directKey);
  const since = pageSince.get(tabId) || 0;
  const rank = (m) => {
    const known = m.duration && Number.isFinite(at.duration) && at.duration > 0;
    const fits = known && Math.abs(m.duration - at.duration) <= Math.max(2, at.duration * 0.03);
    return [
      m.ad, m.drm, !isDirect(m),
      at.frameId != null && m.frameId !== at.frameId,
      known ? (fits ? 0 : 2) : 1,
      m.at < since, m.silent,
      ["manifest", "video", "audio"].indexOf(m.kind), m.kind === "manifest" && !m.master,
      m.kind === "manifest" ? m.at : -(m.size || 0),
    ].map(Number);
  };
  const ranked = list.map((m) => ({ m, r: rank({ ad: false, drm: false, silent: false, ...m }) }));
  ranked.sort((a, b) => {
    const i = a.r.findIndex((v, n) => v !== b.r[n]);
    return i < 0 ? 0 : a.r[i] - b.r[i];
  });
  return ranked.map(({ m }) => ({
    url: m.url, kind: m.kind, type: m.type, page: m.page, ad: !!m.ad, drm: !!m.drm, silent: !!m.silent,
    size: m.kind === "manifest" ? null : m.size,   // that of a playlist says nothing
    direct: isDirect(m),
  }));
}

/* What the player loads besides the picture. A playlist does not say which of
 * its sound tracks is the one playing, and many players fetch the subtitles
 * from somewhere else altogether.
 * at.tracks: what the page's <video> says it has, see videoTracks(). */
async function playedBy(tabId, at = {}) {
  await sniffReady;
  const all = [...(sniffed.get(tabId) || new Map()).values()].filter((m) => !m.ad && m.at >= (pageSince.get(tabId) || 0));
  await Promise.all(all.filter((m) => ["manifest", "subs", "maybe"].includes(m.kind)).map(inspect));
  const parts = new Set(all.flatMap((m) => m.parts || []));
  const names = new Map(all.flatMap((m) => m.names || []).map((n) => [n.url, n]));
  const heard = all.filter((m) => m.kind === "manifest" && !m.master && !m.captions).map((m) => m.url);

  let loaded = all.filter((m) => m.captions || (m.kind === "subs" && !parts.has(m.url) && !m.thumbs && m.cues !== 0 &&
    !/thumb|sprite|storyboard/i.test(m.url)));
  const near = loaded.filter((m) => m.frameId === at.frameId);
  if (near.length) loaded = near;

  const listed = (Array.isArray(at.tracks) ? at.tracks : []).filter((t) => t && typeof t === "object").slice(0, 40);
  const said = new Map(listed.filter((t) => t.url).map((t) => [t.url, t]));
  const shown = listed.find((t) => t.on);
  const tracks = loaded.map((m) => {
    const known = said.get(m.url) || names.get(m.url) || {};
    return { url: m.url, kind: m.kind, ext: m.ext || (m.url.match(SUBS_RE) || [])[1]?.toLowerCase() || "vtt", referer: m.page,
             lang: languageIn(known.lang) || languageIn(known.name) || languageIn(fileName(m.url)), name: known.name || null,
             loaded: true, cues: m.cues || 0, on: !!known.on, at: m.at };
  });
  // One file, and the player says what it shows.
  if (tracks.length === 1 && !tracks[0].lang && shown) {
    tracks[0].lang = languageIn(shown.lang) || languageIn(shown.name);
    tracks[0].name = shown.name || null;
  }
  const mine = navigator.languages.map((l) => l.split("-")[0]);
  const showing = shown && (languageIn(shown.lang) || languageIn(shown.name));
  const rank = (t) => [!t.on, !(showing && t.lang === showing), mine.includes(t.lang) ? mine.indexOf(t.lang) : 99,
                       t.lang !== "en", -t.cues, -t.at].map(Number);
  tracks.sort((a, b) => {
    const x = rank(a), y = rank(b), i = x.findIndex((v, n) => v !== y[n]);
    return i < 0 ? 0 : x[i] - y[i];
  });
  // No file was seen, but the player holds the text itself.
  if (!tracks.length && shown && shown.text) {
    tracks.push({ text: String(shown.text), lang: languageIn(shown.lang) || languageIn(shown.name), name: shown.name || null, loaded: true });
  }
  for (const t of listed) {   // there, but not switched on
    if (/^https?:/.test(t.url || "") && !tracks.some((x) => x.url === t.url)) {
      tracks.push({ url: t.url, ext: (t.url.match(SUBS_RE) || [])[1]?.toLowerCase() || "vtt", referer: at.page || null,
                    lang: languageIn(t.lang) || languageIn(t.name), name: t.name || null, loaded: !!t.on });
    }
  }
  // For the log only, should subtitles be missing again.
  const other = [...new Set(all.filter((m) => m.kind === "maybe").map((m) => m.type || "no type"))].join(", ");
  return { heard, other, tracks: tracks.map(({ cues, on, at: _, ...t }) => t) };
}

const fileName = (url) => { try { return decodeURIComponent(new URL(url).pathname.split("/").pop()).replace(/\.\w+$/, ""); } catch { return ""; } };

/* "tr" for "tr-TR", "tur-2", "Turkish", "Türkçe (CC)". Two letters only count
 * at the end or alone: "it" and "no" are words. */
let languageNames = null;
function languageIn(text) {
  if (!text) return null;
  if (!languageNames) {
    languageNames = new Map(Object.entries({ eng: "en", tur: "tr", ger: "de", deu: "de", fre: "fr", fra: "fr", spa: "es", ita: "it",
      por: "pt", rus: "ru", ara: "ar", jpn: "ja", kor: "ko", chi: "zh", zho: "zh", dut: "nl", nld: "nl", pol: "pl", ukr: "uk", vie: "vi",
      ind: "id", tha: "th", hin: "hi", swe: "sv", nor: "no", dan: "da", fin: "fi", gre: "el", ell: "el", heb: "he", rum: "ro", ron: "ro",
      hun: "hu", cze: "cs", ces: "cs", bul: "bg", per: "fa", fas: "fa", may: "ms", msa: "ms", srp: "sr", hrv: "hr", slk: "sk", cat: "ca",
      aze: "az" }));
    const plain = (s) => s.toLowerCase().normalize("NFC");
    for (const code of new Set(languageNames.values())) {
      for (const reader of ["en", code]) {
        try { languageNames.set(plain(new Intl.DisplayNames([reader], { type: "language" }).of(code)), code); } catch { /* unknown here */ }
      }
    }
  }
  const words = String(text).toLowerCase().normalize("NFC").split(/[^\p{L}\p{M}]+/u).filter(Boolean);
  for (const w of words) if (w.length > 2 && languageNames.has(w)) return languageNames.get(w);
  const codes = new Set(languageNames.values());
  if (codes.has(words[0]) && /^[a-z]{2}([-_][a-z0-9]+)*$/i.test(text)) return words[0];
  return codes.has(words[words.length - 1]) ? words[words.length - 1] : null;
}

/* Which video a message is about. The pill sends from the video's own frame;
 * the popup passes on what "vg:pageTarget" told it. */
async function videoContext(msg, sender) {
  const tabId = msg.tabId ?? (sender.tab ? sender.tab.id : null);
  const frameId = msg.frameId ?? (msg.tabId == null ? sender.frameId : null);
  const tab = tabId == null ? null : await api.tabs.get(tabId).catch(() => null);
  const media = tabId == null ? [] : await sniffedFor(tabId, {
    frameId, direct: msg.direct, duration: msg.duration, page: msg.referer,
  });
  const usable = media.filter((m) => !m.ad && !m.drm && (!m.silent || m.direct));
  return {
    tabId, media,
    page: frameId && tab ? tab.url : null,
    pageTitle: tab ? tab.title : null,
    incognito: !!(tab && tab.incognito),
    played: tabId == null ? null : await playedBy(tabId, { frameId, tracks: msg.tracks, page: msg.referer }).catch(() => null),
    // For the helper: what to try when the address itself gets it nowhere.
    streams: [...usable.filter((m) => m.kind !== "audio").slice(0, 3), ...usable.filter((m) => m.kind === "audio").slice(0, 1)]
      .map((m) => ({ url: m.url, kind: m.kind, referer: m.page || msg.referer || null, sure: m.direct || m.kind === "manifest" })),
    picked: media.find((m) => m.url === msg.url) || null,
  };
}

/* The popup knows only the tab. Ask every frame for its biggest video. */
async function pageTarget(tabId) {
  const tab = await api.tabs.get(tabId);
  const reports = [];
  const nonce = Math.random().toString(36).slice(2);
  const collect = (msg, sender) => {
    if (msg && msg.type === "vg:frameReport" && msg.nonce === nonce) reports.push({ ...msg, frameId: sender.frameId });
  };
  api.runtime.onMessage.addListener(collect);
  await api.tabs.sendMessage(tabId, { type: "vg:frameTarget", nonce }).catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
  api.runtime.onMessage.removeListener(collect);
  const best = reports.filter((r) => r.area && !(r.direct && isAd(r.direct, r.referer)))
    .sort((a, b) => b.area - a.area)[0];
  if (!best) return { url: tab.url, referer: tab.url, frameId: 0 };
  const { url, referer, direct, duration, drm, frameId, tracks } = best;
  return { url, referer, direct, duration, drm, frameId, tracks };
}

/* ------------------------------------------------------------------ *
 * Fan-out
 * ------------------------------------------------------------------ */

const isActive = (job) => job.status === "running" || job.status === "queued";

function jobView(job) {
  return {
    id: job.id, url: job.url, mode: job.mode, quality: job.quality,
    title: job.title, status: job.status, percent: job.percent,
    speed: job.speed, bps: job.bps, eta: job.eta, stage: job.stage,
    done: job.done, total: job.total, height: job.height, subsAs: job.subsAs,
    steps: job.steps, step: job.step, part: job.part, wait: job.wait,
    waiting: !!job.waiting, note: job.note, list: job.list,
    thumbnail: job.thumbnail, referer: job.referer, outdir: job.outdir,
    file: job.file, error: job.error, source: job.source,
    startedAt: job.startedAt, finishedAt: job.finishedAt,
  };
}

/* The list outlives the browser session, so finished downloads can be found
 * again and interrupted ones resumed. Private-window downloads are not kept. */

const MAX_HISTORY = 500;
let saveTimer = null;
const lastSaved = new Map();   // jobId -> status, so progress alone never writes

function saveJobs() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveJobsNow, 300);
}

function saveJobsNow() {
  clearTimeout(saveTimer);
  return api.storage.local.set({ jobs: recentJobs().filter((j) => !j.incognito)
    .map((j) => (j.status === "done" ? { ...j, played: null } : j)) }).catch(() => {});
}

// Newest first. Unfinished ones are never dropped, however long the list.
function recentJobs() {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
    .filter((j, i) => i < MAX_HISTORY || isActive(j) || j.status === "paused");
}

const jobsReady = api.storage.local.get("jobs").then(({ jobs: stored }) => {
  for (const job of Array.isArray(stored) ? stored : []) {
    if (jobs.has(job.id)) continue;
    if (isActive(job)) {   // the browser closed, or the helper went with it
      job.status = "paused";
      job.stage = "paused";
      job.stopping = null;
      job.waiting = false;
    }
    job.speed = job.bps = job.eta = job.wait = null;
    jobs.set(job.id, job);
  }
  updateBadge();
}).catch(() => {});

function updateBadge() {
  const n = [...jobs.values()].filter(isActive).length;
  const offer = updateKey() && updateKey() !== snoozed;
  api.browserAction.setBadgeText({ text: n ? String(n) : offer ? "↑" : "" });
  api.browserAction.setBadgeBackgroundColor({ color: "#5b8cff" });
}

function broadcastJob(job) {
  if (!isActive(job)) job.speed = job.bps = job.eta = null;
  if (lastSaved.get(job.id) !== job.status) {
    lastSaved.set(job.id, job.status);
    saveJobs();
    updateBadge();
    if (job.list && !isActive(job)) listMoved(job);
  }
  const message = { type: "vg:job", job: jobView(job) };
  api.runtime.sendMessage(message).catch(() => {});   // popup and downloads window, if open
  if (job.tabId != null) {
    api.tabs.sendMessage(job.tabId, message).catch(() => {});
  }
}

async function notifyDone(job) {
  const s = await getSettings();
  if (!s.notifyOnFinish || job.list) return;   // a list is reported once, at its end
  try {
    await api.notifications.create(`vg-${job.id}`, {
      type: "basic",
      iconUrl: api.runtime.getURL(NOTIFY_ICON),
      title: "VidGrab - download finished",
      message: `${job.title || job.url}\n${job.file || ""}`,
    });
  } catch { /* notifications are a nicety, never fatal */ }
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

async function cmdStatus(force) {
  if (hostState.caps && !force) {
    return { ok: true, connected: true, caps: hostState.caps };
  }
  try {
    const res = await rpc("hello", {}, 15000);
    hostState.caps = {
      hostVersion: res.hostVersion,
      ytdlp: res.ytdlp || null,
      ffmpeg: !!res.ffmpeg,
      python: res.python || null,
      defaultDir: res.defaultDir || null,
      extension: res.extension || null,
      extensionDir: res.extensionDir || null,
    };
    await noticeNewFiles(res.extension);
    reloadIfIdle();
    return { ok: true, connected: true, caps: hostState.caps };
  } catch (e) {
    return { ok: false, connected: false, error: String(e.message || e) };
  }
}

// Cookies and Referer are what turn "403 / login required" into a real
// download, so every probe and download carries the page context.
async function sessionOpts(referer, urls, incognito) {
  const s = await getSettings();
  let cookies = s.useBrowserSession ? "auto" : null;
  // The helper can read Firefox's cookie file itself. Chrome encrypts its own,
  // so there the extension hands over the ones of the sites involved.
  if (cookies && api.cookies) cookies = incognito ? null : await cookiesFor(urls);
  return { referer: referer || null, cookies };
}

async function cookiesFor(urls) {
  const found = new Map();
  for (const url of new Set(urls.filter((u) => /^https?:/.test(u || "")))) {
    for (const c of await api.cookies.getAll({ url }).catch(() => [])) {
      found.set(`${c.domain}|${c.path}|${c.name}`, {
        domain: c.domain, path: c.path, name: c.name, value: c.value,
        secure: c.secure, expires: c.expirationDate ? Math.round(c.expirationDate) : null,
      });
    }
  }
  return [...found.values()];
}

async function cmdProbe({ url, force, referer }, { page, pageTitle, streams, played, incognito }) {
  const key = `${url}|${(await getSettings()).useBrowserSession ? "s" : "-"}`;
  const hit = probeCache.get(key);
  if (hit && !force && Date.now() - hit.at < PROBE_TTL_MS) {
    return { ok: true, info: hit.data, cached: true };
  }
  const ask = async () => rpc("probe", { private: !!incognito, url, page, pageTitle, streams, played, ...(await sessionOpts(referer, [url, page], incognito)) }, 180000);
  let res;
  try {
    res = await ask();
  } catch (e) {
    if (!e.crashed && !(await updatedAfterFailure())) throw new Error(withUpdateHint(e.message));
    res = await ask();
  }
  // A guess depends on what the page happened to have loaded by now.
  if (!res.info.guess) probeCache.set(key, { at: Date.now(), data: res.info });
  return { ok: true, info: res.info };
}

async function cmdDownload({ url, mode, quality, tabId, referer, titleHint, outdir, incognito, page, pageTitle, streams, played, stream, subs, subsAs }) {
  const s = await getSettings();
  const jobId = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const job = {
    id: jobId, url, mode, quality, tabId: tabId ?? null,
    title: titleHint || null, status: "queued", percent: 0, speed: null, eta: null,
    stage: "starting", file: null, error: null, startedAt: Date.now(),
    // Fixed now, so a resumed download goes back to the same folder.
    outdir: outdir || s.downloadDir || null,
    subs: mode === "mp3" ? null : wantedSubs(subs === undefined ? s.subtitles : subs), subsAs: validType(subsAs) || s.subtitlesAs, srt: s.subtitleFiles === true,
    referer, titleHint, page, pageTitle, streams, played, stream, retried: false, stopping: null, temps: [], incognito: !!incognito,
  };
  // Pressed twice: the one that is running is the answer.
  const same = [...jobs.values()].find((j) => isActive(j) && !j.stopping && !j.list &&
    ["url", "page", "mode", "quality", "outdir", "titleHint"].every((k) => (j[k] ?? null) === (job[k] ?? null)));
  if (same) return { ok: true, jobId: same.id };
  jobs.set(jobId, job);
  broadcastJob(job);
  if (s.openManagerOnStart) openManager();
  return startJob(job);
}

async function startJob(job) {
  const { id: jobId, url, mode, quality } = job;
  try {
    await rpc("download", {
      jobId, url, mode, quality, private: job.incognito,
      outdir: job.outdir,
      titleHint: job.titleHint || null, subs: job.subs || null, subsAs: job.subsAs || "track", srt: !!job.srt,
      ...(job.list && {
        folder: job.list.folder, number: job.list.number, item: job.item, known: job.known,
        wait: job.list.pause ? 2 + Math.random() * 4 : 0,
      }),
      page: job.page, pageTitle: job.pageTitle, streams: job.streams, played: job.played, stream: job.stream,
      ...(await sessionOpts(job.referer, [url, job.page], job.incognito)),
    }, 30000);
  } catch (e) {
    job.status = "error";
    job.stage = "error";
    job.error = String(e.message || e);
    // The helper is not there: the others would only fail one after the other.
    if (job.list) holdList(job.list.id);
    broadcastJob(job);
    return { ok: false, jobId, error: job.error };
  }
  return { ok: true, jobId };
}

function settleStopped(job) {
  job.status = job.stage = job.stopping === "pause" ? "paused" : "canceled";
  job.stopping = null;
  job.waiting = false;
  job.error = null;
  if (job.status === "canceled") discardTemps(job);
  broadcastJob(job);
  restartIfIdle();
}

function discardTemps(job) {
  const paths = job.temps || [];
  job.temps = [];
  if (paths.length) rpc("discard", { paths }, 15000).catch(() => {});
}

// how: "pause" keeps the partial files, "cancel" deletes them.
async function cmdStop(jobId, how) {
  const job = jobs.get(jobId);
  if (!job) return { ok: false };
  if (!isActive(job)) {
    if (how === "cancel" && (job.status === "paused" || job.status === "error")) {
      job.stopping = how;
      settleStopped(job);
    }
    return { ok: true };
  }
  job.stopping = how;
  if (job.waiting) { settleStopped(job); return { ok: true }; }
  job.stage = how === "pause" ? "pausing" : "canceling";
  broadcastJob(job);
  let running = false;
  try {
    running = (await rpc("cancel", { jobId, keep: how === "pause" }, 10000)).active;
  } catch { /* helper gone: nothing is running */ }
  // Otherwise the helper says when it has really let go of the files.
  if (!running && job.stopping) settleStopped(job);
  return { ok: true };
}

// Resume and retry are the same thing: yt-dlp continues from the partial files.
async function cmdResume(jobId) {
  const job = jobs.get(jobId);
  if (!job || isActive(job) || job.status === "done") return { ok: false };
  Object.assign(job, { status: "queued", stage: "starting", error: null, note: null, retried: false, revived: false });
  if (job.list) {
    job.waiting = true;
    job.stage = "waiting";
    broadcastJob(job);
    pumpLists();
    return { ok: true, jobId };
  }
  broadcastJob(job);
  return startJob(job);
}

/* ------------------------------------------------------------------ *
 * Lists
 *
 * Every video picked from a playlist is a job of its own, so each can fail,
 * pause and resume alone. Only a couple run at a time; the others wait here.
 * ------------------------------------------------------------------ */

const LIST_PARALLEL = 2;
const listPages = new Map();   // id in the window's address -> what it is to show

const validType = (value) => (["track", "mkv", "burn"].includes(value) ? value : null);
const validSubs = (value) => (/^(auto:)?[\w-]{1,30}$/.test(value || "") ? value : null);
const wantedSubs = (value) => { const v = validSubs(value) || "page"; return v === "off" ? null : v; };
const inList = (id) => [...jobs.values()].filter((j) => j.list && j.list.id === id);

function pumpLists() {
  const mine = [...jobs.values()].filter((j) => j.list && isActive(j));
  let free = LIST_PARALLEL - mine.filter((j) => !j.waiting).length;
  const next = mine.filter((j) => j.waiting).sort((a, b) => a.list.at - b.list.at || a.list.index - b.list.index);
  for (const job of next) {
    if (free-- <= 0) break;
    job.waiting = false;
    job.stage = "starting";
    broadcastJob(job);
    startJob(job);
  }
}

// One of its videos is finished with, one way or another.
function listMoved(job) {
  const refused = /rate.?limit|not a bot|HTTP Error 429|too many requests/i;
  if (job.status === "error" && refused.test(job.error || "")) {
    const held = holdList(job.list.id);
    if (held) job.note = `The site is limiting downloads for now, so the other ${held} are paused. Resume the list later.`;
  }
  pumpLists();
  const all = inList(job.list.id);
  if (job.status !== "done" && job.status !== "error") return;
  if (all.some((j) => isActive(j) || j.status === "paused")) return;
  notifyList(all).catch(() => {});
}

async function notifyList(all) {
  if (!(await getSettings()).notifyOnFinish) return;
  const count = (status) => all.filter((j) => j.status === status).length;
  await api.notifications.create(`vg-${all[0].list.id}`, {
    type: "basic",
    iconUrl: api.runtime.getURL(NOTIFY_ICON),
    title: "VidGrab - list finished",
    message: `${all[0].list.title}\n${count("done")} saved${count("error") ? `, ${count("error")} failed` : ""}`,
  });
}

// Pauses what has not started yet. Returns how many that were.
function holdList(id, status = "paused") {
  const held = inList(id).filter((j) => j.waiting);
  for (const j of held) {
    Object.assign(j, { waiting: false, status, stage: status });
    lastSaved.set(j.id, status);
  }
  if (held.length) jobsChanged();
  return held.length;
}

// Many at once: whoever shows the list asks for all of it again.
function jobsChanged() {
  saveJobs();
  updateBadge();
  api.runtime.sendMessage({ type: "vg:jobsChanged" }).catch(() => {});
}

async function cmdListAction(id, how) {
  if (how === "resume") {
    for (const j of inList(id)) {
      if (j.status !== "paused" && j.status !== "error") continue;
      Object.assign(j, { status: "queued", stage: "waiting", waiting: true, error: null, note: null, retried: false, revived: false });
      lastSaved.set(j.id, "queued");
    }
    jobsChanged();
    pumpLists();
    return { ok: true };
  }
  holdList(id, how === "pause" ? "paused" : "canceled");
  const rest = inList(id).filter((j) => isActive(j) || (how === "cancel" && j.status === "paused"));
  await Promise.all(rest.map((j) => cmdStop(j.id, how)));
  return { ok: true };
}

async function openList(url, incognito) {
  if (!/^https?:\/\//.test(url || "")) return { ok: false };
  const id = `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  listPages.set(id, { url, incognito: !!incognito });
  const page = api.runtime.getURL(`list/list.html#${id}`);
  try { await api.windows.create({ url: page, type: "popup", width: 760, height: 720 }); }
  catch { await api.tabs.create({ url: page }); }
  return { ok: true };
}

async function cmdList(id) {
  const page = listPages.get(id);
  if (!page) return { ok: false, error: "Open this window again from the video or the VidGrab button." };
  const res = await rpc("list", {
    url: page.url, private: page.incognito, ...(await sessionOpts(null, [page.url], page.incognito)),
  }, 180000);
  return { ok: true, ...page, title: res.title, entries: res.entries, more: res.more };
}

async function cmdDownloadList({ title, entries, total, mode, quality, subs, outdir, incognito, subsAs }) {
  const s = await getSettings();
  const at = Date.now();
  const id = `l${at.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const digits = Math.max(2, String(total).length);
  entries.forEach((e, i) => {
    const jobId = `${id}-${i}`;
    jobs.set(jobId, {
      id: jobId, url: e.url, item: e.item || null, known: e.id || null, mode, quality, tabId: null,
      title: e.title, thumbnail: e.thumbnail || null, status: "queued", stage: "waiting", waiting: true,
      percent: 0, speed: null, eta: null, file: null, error: null,
      startedAt: at - i,   // newest first, so the first of the list ends up on top
      outdir: outdir || s.downloadDir || null, subs: mode === "mp3" ? null : wantedSubs(subs || "off"), subsAs: validType(subsAs) || s.subtitlesAs, srt: s.subtitleFiles === true,
      list: { id, title, at, folder: title, index: e.index, number: String(e.index).padStart(digits, "0"), size: entries.length, pause: i >= LIST_PARALLEL },
      retried: false, stopping: null, temps: [], incognito: !!incognito,
    });
    lastSaved.set(jobId, "queued");
  });
  jobsChanged();
  pumpLists();
  openManager();
  return { ok: true };
}

// Drops entries from the list. Finished files stay on disk, and for a while the
// partial ones too, so that it can be taken back.
let removed = [];
let removedTimer = null;

function forgetRemoved() {
  clearTimeout(removedTimer);
  for (const job of removed) discardTemps(job);
  removed = [];
}

async function cmdRemove(ids) {
  clearTimeout(removedTimer);   // one after the other: all of them can come back
  for (const id of ids) {
    const job = jobs.get(id);
    if (!job) continue;
    if (isActive(job)) await cmdStop(id, "cancel");
    else removed.push(job);
    jobs.delete(id);
    lastSaved.delete(id);
  }
  saveJobs();
  updateBadge();
  pumpLists();
  removedTimer = setTimeout(forgetRemoved, 12000);
  api.runtime.sendMessage({ type: "vg:jobsRemoved", ids }).catch(() => {});
  return { ok: true };
}

function cmdUndoRemove() {
  clearTimeout(removedTimer);
  for (const job of removed) {
    jobs.set(job.id, job);
    lastSaved.set(job.id, job.status);
  }
  removed = [];
  jobsChanged();
  return { ok: true };
}

async function cmdAll(how) {
  const all = [...jobs.values()];
  if (how === "pause") {
    // Those that wait first, or they would take the place of the paused ones.
    for (const id of new Set(all.filter((j) => j.waiting).map((j) => j.list.id))) holdList(id);
    await Promise.all(all.filter(isActive).map((j) => cmdStop(j.id, "pause")));
  } else {
    for (const j of all.filter((x) => x.status === "paused").sort((a, b) => b.startedAt - a.startedAt)) cmdResume(j.id);
  }
  return { ok: true };
}

async function openManager(section) {
  const page = api.runtime.getURL("manager/manager.html");
  const url = section === "settings" ? `${page}#settings` : page;
  const tab = (await api.tabs.query({})).find((t) => (t.url || "").split("#")[0] === page);
  if (tab) {
    // Another address of the same page only moves it to that section.
    const move = section && tab.url !== url ? { url: section === "settings" ? url : `${page}#all` } : {};
    await api.tabs.update(tab.id, { active: true, ...move });
    await api.windows.update(tab.windowId, { focused: true });
  } else {
    try { await api.windows.create({ url, type: "popup", width: 1020, height: 700 }); }
    catch { await api.tabs.create({ url }); }
  }
  return { ok: true };
}

async function pickFolder() {
  const s = await getSettings();
  const res = await rpc("pickFolder", { initial: s.lastPickedDir || s.downloadDir || null }, 3600000);
  if (res.path) await setSettings({ lastPickedDir: res.path });
  return { ok: true, path: res.path };
}

/* ------------------------------------------------------------------ *
 * Message router
 * ------------------------------------------------------------------ */

const FROM_PAGES = new Set(["vg:status", "vg:probe", "vg:download", "vg:sniffed", "vg:cancel",
  "vg:openManager", "vg:openList", "vg:pickFolder", "vg:settings.get", "vg:settings.set"]);

api.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string" || sender.id !== api.runtime.id) return;

  // The overlay runs inside web pages, so it may ask for no more than it needs:
  // a page that manages to take it over gets nothing to open, run or read.
  if (!(sender.url || "").startsWith(api.runtime.getURL(""))) {
    if (!FROM_PAGES.has(msg.type)) return;
    if (msg.type === "vg:settings.set") msg = { type: msg.type, patch: { pillPos: (msg.patch || {}).pillPos ?? null } };
    if (msg.outdir) {
      return getSettings().then((s) => route(msg.outdir === s.lastPickedDir ? msg : { ...msg, outdir: null }, sender));
    }
  }
  return route(msg, sender);
});

function route(msg, sender) {
  switch (msg.type) {
    case "vg:status":
      return cmdStatus(msg.force);

    case "vg:pageTarget":
      return pageTarget(msg.tabId).then((target) => ({ ok: true, target }))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:probe":
      return videoContext(msg, sender).then((ctx) => cmdProbe(msg, ctx))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:openList":
      return openList(msg.url, sender.tab && !msg.fromPopup ? sender.tab.incognito : msg.incognito);

    case "vg:isList":
      return rpc("isList", { url: msg.url }, 30000).then((r) => ({ ok: true, list: r.list }))
        .catch(() => ({ ok: false }));

    case "vg:list":
      return cmdList(msg.id).catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:downloadList":
      return jobsReady.then(() => cmdDownloadList(msg));

    case "vg:listAction":
      return jobsReady.then(() => cmdListAction(msg.id, msg.how));

    case "vg:download":
      // What was picked in a menu is also what one click gives from then on.
      if ((msg.subs !== undefined && msg.keepSubs) || validType(msg.subsAs)) {
        setSettings({
          ...(msg.subs !== undefined && msg.keepSubs && { subtitles: validSubs(msg.subs) }),
          ...(validType(msg.subsAs) && { subtitlesAs: msg.subsAs }),
        });
      }
      return videoContext(msg, sender).then((ctx) => cmdDownload({
        url: msg.url,
        mode: msg.mode === "mp3" ? "mp3" : "mp4",
        quality: msg.quality,
        // The page a stream was loaded by, which is not always this one.
        referer: (ctx.picked && ctx.picked.page) || msg.referer,
        titleHint: ctx.picked ? ctx.pageTitle : null,
        stream: ctx.picked ? ctx.picked.kind : null,
        page: ctx.page, pageTitle: ctx.pageTitle, streams: ctx.streams, played: ctx.played,
        outdir: msg.outdir, subs: msg.subs, subsAs: msg.subsAs,
        incognito: sender.tab ? sender.tab.incognito : msg.incognito,
        tabId: ctx.tabId,
      }));

    case "vg:sniffed":
      return videoContext(msg, sender).then((ctx) => ({ ok: true, media: ctx.media }));

    case "vg:cancel":
      return jobsReady.then(() => cmdStop(msg.jobId, "cancel"));

    case "vg:pause":
      return jobsReady.then(() => cmdStop(msg.jobId, "pause"));

    case "vg:resume":
      return jobsReady.then(() => cmdResume(msg.jobId));

    case "vg:remove":
      return jobsReady.then(() => cmdRemove(msg.ids));

    case "vg:undoRemove":
      return jobsReady.then(cmdUndoRemove);

    case "vg:all":
      return jobsReady.then(() => cmdAll(msg.how));

    case "vg:jobs":
      return jobsReady.then(() => ({
        ok: true,
        jobs: recentJobs().map(jobView),
      }));

    case "vg:openManager":
      return openManager(msg.section);

    case "vg:pickFolder":
      return pickFolder().catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:open":
      return rpc("open", { path: msg.path }, 10000)
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:updates":
      return checkUpdates({ force: !!msg.force }).then((found) => ({ ok: true, updates: found, snoozed: updateKey() === snoozed }))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:snooze":
      snoozed = updateKey();
      updateBadge();
      return api.storage.local.set({ snoozed }).then(() => ({ ok: true }));

    case "vg:install":
      return installUpdates().catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:report":
      return rpc("report", { jobId: msg.jobId, code: msg.code, userAgent: navigator.userAgent, ...whoAmI() }, 15000)
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:openLog":
      return rpc("openLog", {}, 10000).then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:logError":
      logError(msg.text);
      return;

    case "vg:reveal":
      return rpc("reveal", { path: msg.path }, 10000)
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e.message || e) }));

    case "vg:settings.get":
      return getSettings().then((settings) => ({ ok: true, settings }));

    case "vg:settings.set":
      return setSettings(msg.patch || {}).then((settings) => ({ ok: true, settings }));

    default:
      return;
  }
}

api.runtime.onInstalled.addListener(() => { cmdStatus(true); });
