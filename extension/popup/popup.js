/* VidGrab - toolbar popup: pick a quality and download what is on this page */

const els = Object.fromEntries(["setup", "setup-msg", "main", "thumb", "title", "sub", "pick", "mode-mp4", "mode-mp3",
  "quality-list", "go", "go-label", "go-list", "jobs", "subs-field", "subs", "type-field", "type", "offer", "update", "version"]
  .map((id) => [id.replace(/-(.)/g, (_, c) => c.toUpperCase()), $(id)]));

let settings = null;
let targetUrl = null;
let target = {};           // which video on the page: see "vg:pageTarget"
let info = null;
let sniffedMedia = null;   // set when the site has no yt-dlp extractor
let mode = "mp4";
let choice = "best";
let typePicked = false;    // so is this
let subsPicked = false;    // by hand; only then is it what every download gets

async function boot() {
  settings = (await send({ type: "vg:settings.get" })).settings || {};
  choice = settings.defaultVideoQuality ?? "best";
  setText(els.version, `VidGrab ${api.runtime.getManifest().version}`);

  const status = await send({ type: "vg:status", force: true });
  els.setup.hidden = status.ok;
  els.main.hidden = !status.ok;
  if (!status.ok) { setText(els.setupMsg, status.error || ""); return; }
  lookForUpdates(els.offer, false).then((text) => { if (/available/.test(text)) setText(els.update, "Update available"); });
  renderJobs();
  await loadTarget();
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
  if (!targetUrl || !/^https?:/.test(targetUrl)) { fail("There is no video on this page."); return; }

  els.title.textContent = "Reading the video…";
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
  els.pick.hidden = false;
  els.title.textContent = info.title || "Untitled";
  els.sub.textContent = [info.uploader, info.duration ? fmtDuration(info.duration) : null]
    .filter(Boolean).join("  ·  ");
  if (info.thumbnail && /^https?:\/\//.test(info.thumbnail)) {
    els.thumb.style.backgroundImage = `url(${JSON.stringify(info.thumbnail)})`;
    els.thumb.classList.add("has");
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
  els.pick.hidden = false;
  els.title.textContent = "This site is not supported, but the page loaded these:";
  els.title.title = error;
  els.sub.textContent = `${media.length} stream${media.length > 1 ? "s" : ""} detected on the page`;
  choice = mode === "mp4" ? media[0].url : (settings.defaultAudioBitrate ?? 192);
  renderList();
  els.go.disabled = false;
}

function fail(message) {
  sniffedMedia = null;
  els.title.textContent = message;
  els.sub.textContent = "";
  els.pick.hidden = true;
  els.go.disabled = true;
}

/* ------------------------------------------------------------------ *
 * Quality
 * ------------------------------------------------------------------ */

function options() {
  if (mode === "mp3") {
    return [320, 192, 128].map((kbps) => ({
      value: kbps, name: `${kbps} kbps`,
      meta: info && info.duration ? fmtBytes((kbps * 1000 / 8) * info.duration) : "",
    }));
  }
  if (sniffedMedia) {
    return sniffedMedia.slice(0, 10).map((m) => ({
      value: m.url,
      name: m.ad ? "Probably an ad" : m.silent ? "File, maybe without sound"
        : { manifest: "Video stream", audio: "Audio track" }[m.kind] || "Video file",
      meta: [siteOf(m.url), fmtBytes(m.size)].filter(Boolean).join(", "),
    }));
  }
  if (!info) return [];
  return [
    { value: "best", name: "Best", meta: info.bestHeight ? `${info.bestHeight}p` : "" },
    ...(info.videoFormats || []).map((f) => ({
      value: f.height, name: `${f.height}p${f.fps >= 50 ? ` ${Math.round(f.fps)}` : ""}`,
      meta: f.filesize ? `${f.approx ? "~" : ""}${fmtBytes(f.filesize)}` : "",
    })),
  ];
}

function renderList() {
  const list = options();
  // A default the video does not have: the helper takes the next best, so say that.
  if (mode === "mp4" && !sniffedMedia && !list.some((o) => o.value === choice)) {
    choice = (list.find((o) => typeof o.value === "number" && o.value <= choice) || { value: "best" }).value;
  }
  els.qualityList.classList.toggle("wide", mode === "mp4" && !!sniffedMedia);
  els.qualityList.replaceChildren(...list.map(({ value, name, meta }) => {
    const b = document.createElement("button");
    b.className = "opt";
    b.type = "button";
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(choice === value));
    b.innerHTML = "<b></b><span></span>";
    b.firstChild.textContent = name;
    b.lastChild.textContent = meta;
    b.addEventListener("click", () => {
      choice = value;
      for (const o of els.qualityList.children) o.setAttribute("aria-selected", String(o === b));
      updateGoLabel();
    });
    return b;
  }));
  els.typeField.hidden = mode !== "mp4";
  els.subsField.hidden = mode !== "mp4" || !info || !(info.subtitles || []).length;
  for (const m of ["mp4", "mp3"]) $(`mode-${m}`).setAttribute("aria-selected", String(mode === m));
  updateGoLabel();
}

function updateGoLabel() {
  const kind = els.type.value === "mkv" ? "MKV" : "MP4";
  const what = mode === "mp3" ? `MP3, ${choice} kbps` : sniffedMedia ? "this one"
    : choice === "best" ? `${kind}, best quality` : `${kind}, ${choice}p`;
  setText(els.goLabel, `Download ${what}`);
}

function setMode(next) {
  mode = next;
  choice = mode === "mp3" ? (settings.defaultAudioBitrate ?? 192)
    : sniffedMedia ? sniffedMedia[0].url : (settings.defaultVideoQuality ?? "best");
  renderList();
}

els.subs.addEventListener("change", () => { subsPicked = true; });
els.type.addEventListener("change", () => { typePicked = true; updateGoLabel(); });
els.modeMp4.addEventListener("click", () => setMode("mp4"));
els.modeMp3.addEventListener("click", () => setMode("mp3"));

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
    ...(!els.subsField.hidden && { subs: els.subs.value, keepSubs: subsPicked }),
    ...(mode === "mp4" && typePicked && { subsAs: els.type.value }),
    incognito: tab ? tab.incognito : false,
  });
  els.go.disabled = false;
  renderJobs();
});

/* ------------------------------------------------------------------ *
 * What is going on right now. The downloads window has everything.
 * ------------------------------------------------------------------ */

const nodes = new Map();
const shownSince = Date.now();

function button(name, label, onClick) {
  const b = document.createElement("button");
  b.className = "icon-btn";
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = icon(name);
  b.addEventListener("click", onClick);
  return b;
}

function jobRow(j) {
  let node = nodes.get(j.id);
  if (!node) {
    node = document.createElement("div");
    node.innerHTML = `<div class="jt"></div><div class="js"></div><div class="acts"></div><div class="bar"><i></i></div>`;
    nodes.set(j.id, node);
  }
  const q = (s) => node.querySelector(s);
  node.className = `job is-${j.status}`;
  setText(q(".jt"), nameOf(j));
  setText(q(".js"), j.status === "done" ? "Saved" : j.status === "paused" ? `Paused at ${Math.round(j.percent || 0)}%`
    : j.status === "error" ? plainError(j) : progressLine(j, true));
  node.title = j.error || j.title || "";
  q(".bar").hidden = !isActive(j) && j.status !== "paused";
  paintBar(q(".bar"), j);
  if (node.status !== j.status) {   // rebuilt only on a change, or a click could miss
    node.status = j.status;
    const act = (type) => () => send({ type, jobId: j.id });
    q(".acts").replaceChildren(...{
      done: () => [button("play", "Open the file", () => send({ type: "vg:open", path: nodes.get(j.id).file }))],
      paused: () => [button("play", "Resume", act("vg:resume")), button("close", "Cancel", act("vg:cancel"))],
      error: () => [button("retry", "Try again", act("vg:resume"))],
    }[j.status]?.() || [button("pause", "Pause", act("vg:pause")), button("close", "Cancel", act("vg:cancel"))]);
  }
  node.file = j.file;
  return node;
}

async function renderJobs() {
  const res = await send({ type: "vg:jobs" });
  if (!res.ok) return;
  const waiting = res.jobs.filter((j) => j.waiting).length;
  const now = res.jobs.filter((j) => (isActive(j) && !j.waiting) || j.status === "paused" || j.finishedAt > shownSince - 60000
    || (j.status === "error" && j.startedAt > shownSince - 600000))
    .sort((a, b) => isActive(b) - isActive(a)).slice(0, 4);
  const rows = now.map(jobRow);
  if (waiting) rows.push(Object.assign(document.createElement("p"), { className: "dim", textContent: `${waiting} more waiting` }));
  if (rows.length !== els.jobs.children.length || rows.some((r, i) => r !== els.jobs.children[i])) els.jobs.replaceChildren(...rows);
}

api.runtime.onMessage.addListener((msg) => {
  if (msg && ["vg:job", "vg:jobsRemoved", "vg:jobsChanged"].includes(msg.type)) renderJobs();
});

/* ------------------------------------------------------------------ */

const openWindow = (section) => async () => {
  await send({ type: "vg:openManager", section });
  window.close();
};
$("open-manager").addEventListener("click", openWindow("all"));
$("open-settings").addEventListener("click", openWindow("settings"));
$("recheck").addEventListener("click", boot);

wireOffer(els.offer);
els.update.addEventListener("click", async () => {
  els.update.disabled = true;
  setText(els.update, "Checking…");
  setText(els.update, await lookForUpdates(els.offer, true));
  els.update.disabled = false;
});

boot();
