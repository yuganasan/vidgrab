/* VidGrab - toolbar popup */

const api = globalThis.browser ?? globalThis.chrome;

const $ = (id) => document.getElementById(id);
const els = {
  setup: $("setup"), setupMsg: $("setup-msg"), recheck: $("recheck"),
  main: $("main"), settings: $("settings"),
  tabSettings: $("tab-settings"), back: $("back"),
  thumb: $("thumb"), title: $("title"), sub: $("sub"),
  mp4: $("mode-mp4"), mp3: $("mode-mp3"),
  list: $("quality-list"), go: $("go"), goLabel: $("go-label"),
  jobs: $("jobs"), caps: $("caps"),
  sOverlay: $("s-overlay"), sOpacity: $("s-opacity"), sOpacityVal: $("s-opacity-val"),
  sQuality: $("s-quality"), sBitrate: $("s-bitrate"), sDir: $("s-dir"), sNotify: $("s-notify"),
  sSession: $("s-session"), sManager: $("s-manager"),
  posField: $("pos-field"), posReset: $("pos-reset"), openManager: $("open-manager"),
  update: $("update"), updateMsg: $("update-msg"),
};

let settings = null;
let caps = null;
let targetUrl = null;
let target = {};           // which video on the page: see "vg:pageTarget"
let info = null;
let sniffedMedia = null;   // set when the site has no yt-dlp extractor
let mode = "mp4";
let choice = "best";

/* ------------------------------------------------------------------ */

const send = (msg) => api.runtime.sendMessage(msg).catch(() => null);

function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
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

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

async function boot() {
  const s = await send({ type: "vg:settings.get" });
  settings = (s && s.settings) || {};
  choice = settings.defaultVideoQuality ?? "best";
  fillSettingsForm();

  const status = await send({ type: "vg:status", force: true });
  if (!status || !status.ok) {
    els.setup.hidden = false;
    els.main.hidden = true;
    if (status && status.error) els.setupMsg.textContent = status.error;
    return;
  }
  caps = status.caps;
  els.setup.hidden = true;
  els.main.hidden = false;
  renderCaps();

  await loadTarget();
  renderJobs();
}

async function loadTarget() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) { fail("No active tab."); return; }

  // On feed pages the tab URL is not the post URL, and the video may sit in a
  // frame with an address of its own - ask the page.
  const page = await send({ type: "vg:pageTarget", tabId: tab.id });
  target = { tabId: tab.id, referer: tab.url, ...(page && page.target) };
  targetUrl = target.url || tab.url || null;

  if (!targetUrl || !/^https?:/.test(targetUrl)) { fail("Nothing to download on this page."); return; }

  els.title.textContent = "Reading available formats…";
  els.sub.textContent = new URL(targetUrl).hostname.replace(/^www\./, "");

  const res = await send({ ...target, type: "vg:probe", url: targetUrl });
  if (!res || !res.ok) {
    const error = (res && res.error) || "Could not read this page.";
    if (target.drm) { fail("This video is copy-protected (DRM), so it cannot be downloaded."); return; }
    // Offer whatever streams the page loaded.
    const sniff = await send({ ...target, type: "vg:sniffed" });
    const media = ((sniff && sniff.media) || []).filter((m) => !m.drm);
    if (media.length) { showSniffed(media, error); return; }
    fail(error);
    return;
  }

  info = res.info;
  els.title.textContent = info.title || "Untitled";
  els.sub.textContent = [info.uploader, info.duration ? fmtDuration(info.duration) : null]
    .filter(Boolean).join("  ·  ");
  if (info.thumbnail && /^https?:\/\//.test(info.thumbnail)) {
    els.thumb.style.backgroundImage = `url(${JSON.stringify(info.thumbnail)})`;
  }

  renderList();
  els.go.disabled = false;
}

function showSniffed(media, error) {
  sniffedMedia = media;
  info = null;
  els.title.textContent = error;
  els.sub.textContent = `${media.length} stream${media.length > 1 ? "s" : ""} detected on the page`;
  choice = mode === "mp4" ? media[0].url : (settings.defaultAudioBitrate ?? 192);
  renderList();
  els.go.disabled = false;
}

function fail(message) {
  sniffedMedia = null;
  els.title.textContent = message;
  els.sub.textContent = "";
  els.list.replaceChildren(Object.assign(document.createElement("div"), {
    className: "empty", textContent: "No formats available.",
  }));
  els.go.disabled = true;
}

/* ------------------------------------------------------------------ *
 * Quality list
 * ------------------------------------------------------------------ */

function option({ value, name, meta }) {
  const b = document.createElement("button");
  b.className = "opt";
  b.type = "button";
  b.setAttribute("role", "option");
  b.setAttribute("aria-selected", String(choice === value));
  b.innerHTML = `<span class="dot"></span><span class="n"></span><span class="m"></span>`;
  b.querySelector(".n").textContent = name;
  b.querySelector(".m").textContent = meta || "";
  b.addEventListener("click", () => {
    choice = value;
    renderList();
    updateGoLabel();
  });
  return b;
}

function renderList() {
  els.list.replaceChildren();

  if (sniffedMedia) {
    if (mode === "mp4") {
      sniffedMedia.slice(0, 10).forEach((m) => {
        let name = m.kind === "manifest" ? "Adaptive stream" : m.kind === "audio" ? "Audio track" : "Direct file";
        if (m.ad) name = "Probably an ad";
        else if (m.silent) name = "File, maybe without sound";
        els.list.appendChild(option({
          value: m.url, name,
          meta: m.size ? fmtBytes(m.size) : (m.type || ""),
        }));
      });
    } else {
      for (const kbps of [320, 192, 128]) {
        els.list.appendChild(option({ value: kbps, name: `${kbps} kbps`, meta: "" }));
      }
    }
    updateGoLabel();
    return;
  }

  if (!info) return;

  if (mode === "mp4") {
    els.list.appendChild(option({
      value: "best", name: "Best available",
      meta: info.bestHeight ? `${info.bestHeight}p` : "",
    }));
    for (const f of info.videoFormats || []) {
      els.list.appendChild(option({
        value: f.height,
        name: `${f.height}p${f.fps && f.fps >= 50 ? ` ${Math.round(f.fps)}fps` : ""}`,
        meta: f.filesize ? fmtBytes(f.filesize) : (f.vcodec || ""),
      }));
    }
  } else {
    for (const kbps of [320, 192, 128]) {
      els.list.appendChild(option({
        value: kbps, name: `${kbps} kbps`,
        meta: info.duration ? fmtBytes((kbps * 1000 / 8) * info.duration) : "",
      }));
    }
  }
  updateGoLabel();
}

function updateGoLabel() {
  let q;
  if (mode === "mp3") q = `${choice} kbps`;
  else if (sniffedMedia) q = "detected stream";
  else q = choice === "best" ? "best quality" : `${choice}p`;
  els.goLabel.textContent = `Download ${mode.toUpperCase()} · ${q}`;
}

function setMode(next) {
  mode = next;
  els.mp4.classList.toggle("active", mode === "mp4");
  els.mp3.classList.toggle("active", mode === "mp3");
  els.mp4.setAttribute("aria-selected", String(mode === "mp4"));
  els.mp3.setAttribute("aria-selected", String(mode === "mp3"));
  if (sniffedMedia) {
    choice = mode === "mp4" ? sniffedMedia[0].url : (settings.defaultAudioBitrate ?? 192);
  } else {
    choice = mode === "mp4"
      ? (settings.defaultVideoQuality ?? "best")
      : (settings.defaultAudioBitrate ?? 192);
  }
  renderList();
}

els.mp4.addEventListener("click", () => setMode("mp4"));
els.mp3.addEventListener("click", () => setMode("mp3"));

els.go.addEventListener("click", async () => {
  if (!targetUrl) return;
  els.go.disabled = true;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });

  let url = targetUrl;
  let quality = choice;
  if (sniffedMedia) {
    // In sniff mode the MP4 choice *is* the stream URL; MP3 converts the top one.
    if (mode === "mp4") { url = choice; quality = "best"; }
    else { url = sniffedMedia[0].url; }
  }

  await send({
    ...target,
    type: "vg:download",
    url, mode, quality,
    incognito: tab ? tab.incognito : false,
  });
  els.go.disabled = false;
  renderJobs();
});

/* ------------------------------------------------------------------ *
 * Job list
 * ------------------------------------------------------------------ */

const jobNodes = new Map();
const isActive = (j) => j.status === "running" || j.status === "queued";

function jobCard(j) {
  let node = jobNodes.get(j.id);
  if (!node) {
    node = document.createElement("div");
    node.className = "job";
    node.innerHTML = `<div class="jt"></div><div class="js"><span class="l"></span><span class="r"></span></div>
                      <div class="jb"></div><button class="x" type="button" title="Cancel">×</button>`;
    node.querySelector(".x").addEventListener("click", () => {
      if (isActive(node.job)) send({ type: "vg:cancel", jobId: j.id });
      else send({ type: "vg:remove", ids: [j.id] });
    });
    jobNodes.set(j.id, node);
  }
  node.job = j;

  node.classList.toggle("done", j.status === "done");
  node.classList.toggle("error", j.status === "error" || j.status === "canceled");
  node.querySelector(".jt").textContent = j.title || j.url;

  const left = j.mode.toUpperCase() + " · " +
    (j.quality === "best" ? "best" : (j.mode === "mp3" ? `${j.quality} kbps` : `${j.quality}p`));
  let right;
  if (j.status === "done") right = "Saved";
  else if (j.status === "error") right = j.error ? j.error.slice(0, 42) : "Failed";
  else if (j.status === "canceled") right = "Canceled";
  else if (j.status === "paused") right = `Paused at ${Math.round(j.percent || 0)}%`;
  else if (j.stage === "pausing") right = "Pausing…";
  else if (j.stage === "canceling") right = "Canceling…";
  else if (j.stage === "merging") right = "Merging…";
  else if (j.stage === "converting") right = "Converting…";
  else if (j.stage === "updating") right = "Updating yt-dlp…";
  else right = `${Math.round(j.percent || 0)}%${j.speed ? ` · ${j.speed}` : ""}`;

  node.querySelector(".l").textContent = left;
  node.querySelector(".r").textContent = right;
  // The row is narrow; keep the untruncated reason reachable on hover.
  node.title = j.error ? j.error : (j.file || j.url || "");
  node.querySelector(".jb").style.width = `${Math.min(100, j.percent || 0)}%`;
  node.querySelector(".x").title = isActive(j) ? "Cancel" : "Remove from list";
  return node;
}

async function renderJobs() {
  const res = await send({ type: "vg:jobs" });
  if (!res || !res.ok) return;
  const frag = document.createDocumentFragment();
  // Everything running plus the latest few; the downloads window has the rest.
  const recent = res.jobs.filter((j) => !isActive(j)).slice(0, 3);
  for (const j of res.jobs) if (isActive(j) || recent.includes(j)) frag.appendChild(jobCard(j));
  els.jobs.replaceChildren(frag);
}

api.runtime.onMessage.addListener((msg) => {
  if (msg && (msg.type === "vg:job" || msg.type === "vg:jobsRemoved")) renderJobs();
});

/* ------------------------------------------------------------------ *
 * Settings pane
 * ------------------------------------------------------------------ */

function fillSettingsForm() {
  els.sOverlay.checked = settings.overlayEnabled !== false;
  const op = Math.round((settings.overlayOpacity ?? 0.45) * 100);
  els.sOpacity.value = String(op);
  els.sOpacityVal.textContent = `${op}%`;
  els.sQuality.value = String(settings.defaultVideoQuality ?? "best");
  els.sBitrate.value = String(settings.defaultAudioBitrate ?? 192);
  els.sDir.value = settings.downloadDir || "";
  els.sManager.checked = settings.openManagerOnStart === true;
  els.posField.hidden = !settings.pillPos;
  els.sNotify.checked = settings.notifyOnFinish !== false;
  els.sSession.checked = settings.useBrowserSession === true;
}

function renderCaps() {
  if (!caps) return;
  els.caps.textContent =
    `Helper ${caps.hostVersion || "?"} · yt-dlp ${caps.ytdlp || "missing"} · ` +
    `ffmpeg ${caps.ffmpeg ? "ok" : "missing"}` +
    (caps.defaultDir ? `\nDefault folder: ${caps.defaultDir}` : "");
  els.caps.style.whiteSpace = "pre-line";

  const check = caps.ytdlpCheck;
  if (check && check.checkedAt) {
    els.updateMsg.textContent = check.error
      ? `Last update check failed: ${check.error}`
      : `Updates itself daily. Last checked ${new Date(check.checkedAt * 1000).toLocaleString()}.`;
  }
}

els.update.addEventListener("click", async () => {
  els.update.disabled = true;
  els.updateMsg.textContent = "Checking…";
  const res = await send({ type: "vg:update" });
  let text;
  if (!res || !res.ok || res.error) text = `Update failed: ${(res && res.error) || "helper not reachable"}`;
  else if (!res.updated) text = `Already up to date (${res.version}).`;
  else if (res.restarted) text = `Updated to ${res.version}.`;
  else text = `Updated to ${res.version}. It is used once current downloads finish.`;
  if (res && res.restarted) {
    const status = await send({ type: "vg:status", force: true });
    if (status && status.ok) { caps = status.caps; renderCaps(); }
  }
  els.updateMsg.textContent = text;
  els.update.disabled = false;
});

async function patch(p) {
  const res = await send({ type: "vg:settings.set", patch: p });
  if (res && res.ok) settings = res.settings;
}

els.sOverlay.addEventListener("change", () => patch({ overlayEnabled: els.sOverlay.checked }));
els.sOpacity.addEventListener("input", () => {
  els.sOpacityVal.textContent = `${els.sOpacity.value}%`;
});
els.sOpacity.addEventListener("change", () => patch({ overlayOpacity: Number(els.sOpacity.value) / 100 }));
els.sQuality.addEventListener("change", () => {
  const v = els.sQuality.value;
  patch({ defaultVideoQuality: v === "best" ? "best" : Number(v) });
});
els.sBitrate.addEventListener("change", () => patch({ defaultAudioBitrate: Number(els.sBitrate.value) }));
els.sDir.addEventListener("change", () => patch({ downloadDir: els.sDir.value.trim() }));
els.sManager.addEventListener("change", () => patch({ openManagerOnStart: els.sManager.checked }));
els.posReset.addEventListener("click", async () => {
  await patch({ pillPos: null });
  els.posField.hidden = true;
});
els.openManager.addEventListener("click", async () => {
  await send({ type: "vg:openManager" });
  window.close();
});
els.sNotify.addEventListener("change", () => patch({ notifyOnFinish: els.sNotify.checked }));
els.sSession.addEventListener("change", async () => {
  await patch({ useBrowserSession: els.sSession.checked });
  if (targetUrl) { await loadTarget(); }   // re-probe: auth often changes what is available
});

els.tabSettings.addEventListener("click", () => {
  const showing = !els.settings.hidden;
  els.settings.hidden = showing;
  els.main.hidden = !showing || !caps;
  els.setup.hidden = !!caps || showing;
});
els.back.addEventListener("click", () => {
  els.settings.hidden = true;
  els.main.hidden = !caps;
  els.setup.hidden = !!caps;
});
els.recheck.addEventListener("click", boot);

boot();
