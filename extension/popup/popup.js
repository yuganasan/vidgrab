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
  update: $("update"), updateMsg: $("update-msg"), sAuto: $("s-auto"),
  offer: $("offer"), offerList: $("offer-list"), offerNote: $("offer-note"),
  subsField: $("subs-field"), subs: $("subs"), goList: $("go-list"), sSubs: $("s-subs"), sSrt: $("s-srt"),
  offerYes: $("offer-yes"), offerNo: $("offer-no"),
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
  lookForUpdates(false).then((text) => { els.updateMsg.textContent = text; renderCaps(); });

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

  offerList(tab);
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

  fillSubs(els.subs, info.subtitles || [], settings.subtitles);
  if (info.list) showListButton(info.list, tab);
  renderList();
  els.go.disabled = false;
}

// Known from the address alone, so it also works where no video is found.
async function offerList(tab) {
  if (!/^https?:/.test(tab.url || "")) return;
  const res = await send({ type: "vg:isList", url: tab.url });
  if (res && res.list) showListButton(tab.url, tab);
}

function showListButton(url, tab) {
  els.goList.hidden = false;
  els.goList.onclick = async () => {
    await send({ type: "vg:openList", url, incognito: tab.incognito, fromPopup: true });
    window.close();
  };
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
  els.subsField.hidden = mode !== "mp4" || !info || !(info.subtitles || []).length;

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
    ...(!els.subsField.hidden && { subs: els.subs.value || null }),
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
  for (const j of res.jobs) if ((isActive(j) && !j.waiting) || recent.includes(j)) frag.appendChild(jobCard(j));
  const waiting = res.jobs.filter((j) => j.waiting).length;
  if (waiting) {
    frag.appendChild(Object.assign(document.createElement("p"), { className: "hint", textContent: `${waiting} more waiting` }));
  }
  els.jobs.replaceChildren(frag);
}

api.runtime.onMessage.addListener((msg) => {
  if (msg && (msg.type === "vg:job" || msg.type === "vg:jobsRemoved" || msg.type === "vg:jobsChanged")) renderJobs();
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
  fillSubs(els.sSubs, preferredSubs(settings.subtitles), settings.subtitles);
  els.sSrt.checked = settings.subtitleFiles === true;
  els.sAuto.checked = settings.autoUpdate === true;
}

function renderCaps() {
  if (!caps) return;
  const own = api.runtime.getManifest().version;
  els.caps.textContent =
    `VidGrab ${own} · helper ${caps.hostVersion || "?"} · yt-dlp ${caps.ytdlp || "missing"} · ` +
    `ffmpeg ${caps.ffmpeg ? "ok" : "missing"}` +
    (caps.defaultDir ? `\nDefault folder: ${caps.defaultDir}` : "");
  els.caps.style.whiteSpace = "pre-line";

  if (globalThis.chrome && chrome.dom && caps.extension && caps.extension !== own) {
    els.updateMsg.textContent = `Version ${caps.extension} is installed, but the browser is running ${own}. ` +
      `Restart it. If that does not help, load the extension from ${caps.extensionDir}`;
  }
}

/* ------------------------------------------------------------------ *
 * Updates and the log
 * ------------------------------------------------------------------ */

function item(text, inner = []) {
  const li = document.createElement("li");
  li.textContent = text;
  if (inner.length) {
    const ul = document.createElement("ul");
    ul.append(...inner.map((t) => item(t)));
    li.append(ul);
  }
  return li;
}

function renderOffer(u) {
  const { app, ytdlp } = u || {};
  els.offer.hidden = !app && !ytdlp;
  if (els.offer.hidden) return;
  const list = [];
  if (app) list.push(item(`VidGrab ${app.to} (you have ${app.from})`, app.notes));
  if (ytdlp) {
    const date = ytdlp.released ? `, released ${new Date(ytdlp.released).toLocaleDateString()}` : "";
    list.push(item(`yt-dlp ${ytdlp.to}${date} (you have ${ytdlp.from || "none"})`, ["Reads the video sites. Fixes sites that stopped working."]));
  }
  els.offerList.replaceChildren(...list);
  els.offerNote.textContent = [
    app && app.how.includes("addon") && "The browser will ask once more before it installs the new add-on.",
    app && app.how.includes("git") && "The helper runs from a git checkout: run git pull there as well.",
  ].filter(Boolean).join(" ");
  els.offerYes.disabled = els.offerNo.disabled = false;
}

async function lookForUpdates(force) {
  const res = await send({ type: "vg:updates", force });
  const u = res && res.ok ? res.updates : null;
  const found = u && (u.app || u.ytdlp);
  renderOffer(found && (force || !res.snoozed) ? u : null);
  if (!u) return `Could not look for updates: ${(res && res.error) || "helper not reachable"}`;
  if (u.error) return `Last check failed: ${u.error}`;
  const when = u.checkedAt ? ` Last checked ${new Date(u.checkedAt * 1000).toLocaleString()}.` : "";
  return (found ? "An update is available, see above." : "Everything is up to date.") + when;
}

els.update.addEventListener("click", async () => {
  els.update.disabled = true;
  els.updateMsg.textContent = "Checking…";
  els.updateMsg.textContent = await lookForUpdates(true);
  els.update.disabled = false;
});

els.offerYes.addEventListener("click", async () => {
  els.offerYes.disabled = els.offerNo.disabled = true;
  els.offerNote.textContent = "Installing… this can take a minute.";
  const res = await send({ type: "vg:install" });
  if (!res || !res.ok) {
    els.offerNote.textContent = `The update was not installed: ${(res && res.error) || "helper not reachable"}`;
    els.offerYes.disabled = els.offerNo.disabled = false;
  } else if (res.addon) {
    els.offerNote.textContent = "Now confirm the installation in the browser window.";
  } else {
    els.offerNote.textContent = res.busy ? "Installed. It starts when the current downloads are finished." : "Installed.";
  }
});

els.offerNo.addEventListener("click", () => { els.offer.hidden = true; send({ type: "vg:snooze" }); });

$("open-log").addEventListener("click", async () => {
  const res = await send({ type: "vg:openLog" });
  if (!res || !res.ok) $("log-msg").textContent = (res && res.error) || "The helper is not running.";
});

$("copy-report").addEventListener("click", async () => {
  const res = await send({ type: "vg:report" });
  if (res && res.ok) await navigator.clipboard.writeText(res.text);
  $("log-msg").textContent = res && res.ok
    ? "Copied. Paste it into a message to whoever is helping you." : (res && res.error) || "The helper is not running.";
});

addEventListener("error", (e) => send({ type: "vg:logError", text: (e.error && e.error.stack) || e.message }));
addEventListener("unhandledrejection", (e) => send({ type: "vg:logError", text: (e.reason && e.reason.stack) || String(e.reason) }));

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
els.sSubs.addEventListener("change", () => patch({ subtitles: els.sSubs.value || null }));
els.sSrt.addEventListener("change", () => patch({ subtitleFiles: els.sSrt.checked }));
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
els.sAuto.addEventListener("change", () => patch({ autoUpdate: els.sAuto.checked }));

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
