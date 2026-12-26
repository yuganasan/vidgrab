/* VidGrab - downloads window */

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const jobs = new Map();      // id -> job
const rows = new Map();      // id -> <tr>
const speeds = new Map();    // id -> recent bytes/s samples, for the graph
const MAX_SAMPLES = 120;

let filter = "all";
let selected = null;

const send = (msg) => api.runtime.sendMessage(msg)
  .catch((e) => ({ ok: false, error: String(e.message || e) }));

/* ------------------------------------------------------------------ *
 * Text
 * ------------------------------------------------------------------ */

function fmtBytes(n) {
  if (!n || !isFinite(n)) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i > 0 && n < 100 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const two = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function fmtDate(ms) {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short", year: "2-digit" });
}

const isActive = (j) => j.status === "running" || j.status === "queued";

function groupOf(j) {
  if (isActive(j)) return "active";
  if (j.status === "paused" || j.status === "done") return j.status;
  return "failed";
}

function statusWord(j) {
  if (j.status === "done") return "Finished";
  if (j.status === "paused") return "Paused";
  if (j.status === "canceled") return "Canceled";
  if (j.waiting) return "Waiting";
  if (j.status === "error") return "Failed";
  return {
    starting: "Reading the page", video: "Downloading video", audio: "Downloading audio",
    single: "Downloading", merging: "Joining video and audio", converting: "Converting to MP3",
    subtitles: "Adding subtitles", updating: "Updating yt-dlp", pausing: "Pausing", canceling: "Canceling",
  }[j.stage] || "Downloading";
}

function formatOf(j) {
  if (j.mode === "mp3") return `MP3, ${j.quality} kbps`;
  const h = j.height || (j.quality === "best" ? null : j.quality);
  return h ? `MP4, ${h}p` : "MP4, best quality";
}

/* ------------------------------------------------------------------ *
 * List
 * ------------------------------------------------------------------ */

const ordered = () => [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
const shown = () => ordered().filter((j) => filter === "all" || groupOf(j) === filter);

function makeRow(id) {
  const tr = document.createElement("tr");
  tr.tabIndex = -1;
  tr.innerHTML = `<td class="n"></td><td class="z"></td>
    <td><div class="st"><span class="word"></span><span class="pc"></span></div><div class="bar"><i></i></div></td>
    <td class="v"></td><td class="e"></td><td class="c-date"></td>`;
  tr.addEventListener("click", () => select(id));
  tr.addEventListener("dblclick", () => act.open());
  rows.set(id, tr);
  return tr;
}

function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

function paintRow(j) {
  const tr = rows.get(j.id) || makeRow(j.id);
  const q = (s) => tr.querySelector(s);
  tr.className = `s-${j.status}`;
  tr.setAttribute("aria-selected", String(j.id === selected));
  setText(q(".n"), j.title || j.url);
  q(".n").title = j.title || j.url;
  setText(q(".z"), fmtBytes(j.total));
  setText(q(".word"), statusWord(j));
  setText(q(".pc"), j.waiting ? "" : isActive(j) || j.status === "paused" ? `${Math.round(j.percent || 0)}%` : "");
  q(".bar i").style.width = `${Math.min(100, j.percent || 0)}%`;
  setText(q(".v"), j.bps ? `${fmtBytes(j.bps)}/s` : "");
  setText(q(".e"), fmtTime(j.eta));
  setText(q(".c-date"), fmtDate(j.startedAt));
  return tr;
}

function renderList() {
  const list = shown();
  $("rows").replaceChildren(...list.map(paintRow));
  $("empty").hidden = list.length > 0;
  $("empty").textContent = jobs.size
    ? "Nothing here with this filter."
    : "No downloads yet. Point at a video and press the VidGrab button on it.";
  renderCounts();
  renderDetail();
}

function renderCounts() {
  const all = [...jobs.values()];
  for (const b of $("filters").children) {
    const f = b.dataset.f;
    b.setAttribute("aria-pressed", String(f === filter));
    setText(b.querySelector("b"), String(f === "all" ? all.length : all.filter((j) => groupOf(j) === f).length));
  }
  const active = all.filter((j) => isActive(j) && !j.waiting);
  const bps = active.reduce((sum, j) => sum + (j.bps || 0), 0);
  document.title = active.length
    ? `${active.length} downloading${bps ? `, ${fmtBytes(bps)}/s` : ""} - VidGrab`
    : "VidGrab downloads";
}

function select(id) {
  selected = id;
  for (const [rid, tr] of rows) tr.setAttribute("aria-selected", String(rid === id));
  renderDetail();
}

/* ------------------------------------------------------------------ *
 * Selected download
 * ------------------------------------------------------------------ */

function renderDetail() {
  const j = jobs.get(selected);
  const can = {
    resume: j && !isActive(j) && j.status !== "done",
    pause: j && isActive(j) && !["pausing", "canceling", "merging", "converting", "subtitles"].includes(j.stage),
    cancel: j && (isActive(j) || j.status === "paused") && j.stage !== "canceling",
    open: j && j.status === "done" && j.file,
    folder: j && j.status === "done" && j.file,
    remove: !!j,
  };
  for (const [name, ok] of Object.entries(can)) $(`a-${name}`).disabled = !ok;
  $("a-resume").textContent = j && (j.status === "error" || j.status === "canceled") ? "Try again" : "Resume";
  $("a-clear").disabled = ![...jobs.values()].some((x) => !isActive(x) && x.status !== "paused");

  $("detail").hidden = !j;
  if (!j) return;
  $("detail").className = `s-${j.status}`;
  setText($("d-title"), j.title || j.url);
  $("d-report").hidden = j.status !== "error";
  setText($("d-status"), j.status === "error" && j.error ? j.error : statusWord(j));
  $("d-note").hidden = !j.note;
  setText($("d-note"), j.note || "");
  renderListLine(j);
  $("d-thumb").style.backgroundImage = /^https?:\/\//.test(j.thumbnail || "")
    ? `url(${JSON.stringify(j.thumbnail)})` : "";
  $("d-bar").style.width = `${Math.min(100, j.percent || 0)}%`;
  const total = fmtBytes(j.total);
  setText($("d-done"), j.status === "done" ? total || "-"
    : [fmtBytes(j.done) || "0 B", total && `of ${total}`, `(${Math.round(j.percent || 0)}%)`].filter(Boolean).join(" "));
  setText($("d-speed"), j.bps ? `${fmtBytes(j.bps)}/s` : "-");
  setText($("d-eta"), fmtTime(j.eta) || "-");
  setText($("d-format"), formatOf(j));
  setText($("d-path"), j.file || j.outdir || "Default folder");
  $("d-path").title = $("d-path").textContent;
  const link = j.referer || j.url;
  setText($("d-url"), link);
  if (/^https?:/.test(link)) $("d-url").href = link; else $("d-url").removeAttribute("href");
  renderGraph(j);
}

function renderListLine(j) {
  $("d-list").hidden = !j.list;
  if (!j.list) return;
  const all = [...jobs.values()].filter((x) => x.list && x.list.id === j.list.id);
  const n = (f) => all.filter(f).length;
  const failed = n((x) => x.status === "error"), paused = n((x) => x.status === "paused");
  setText($("d-list-text"), `From "${j.list.title}": ${n((x) => x.status === "done")} of ${j.list.size} saved` +
    (failed ? `, ${failed} failed` : "") + (paused ? `, ${paused} paused` : ""));
  $("d-list-text").title = j.list.title;
  const can = { pause: n(isActive), resume: failed + paused, cancel: n(isActive) + paused };
  for (const b of $("d-list").querySelectorAll("button")) b.hidden = !can[b.dataset.how];
}

function renderGraph(j) {
  const s = speeds.get(j.id) || [];
  $("d-graph").hidden = s.length < 2;
  if (s.length < 2) return;
  const top = Math.max(...s) * 1.15 || 1;
  const pts = s.map((v, i) => `${(i / (s.length - 1) * 240).toFixed(1)},${(90 - v / top * 86).toFixed(1)}`);
  $("g-line").setAttribute("d", `M${pts.join("L")}`);
  $("g-area").setAttribute("d", `M0,90L${pts.join("L")}L240,90Z`);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  setText($("g-cap"), `Average ${fmtBytes(avg)}/s, peak ${fmtBytes(Math.max(...s))}/s`);
}

/* ------------------------------------------------------------------ *
 * Actions
 * ------------------------------------------------------------------ */

let toastTimer = null;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

async function run(msg) {
  const res = await send(msg);
  if (res && res.ok === false && res.error) toast(res.error);
}

const withJob = (fn) => () => { const j = jobs.get(selected); if (j) return fn(j); };
const act = {
  resume: withJob((j) => run({ type: "vg:resume", jobId: j.id })),
  pause: withJob((j) => run({ type: "vg:pause", jobId: j.id })),
  cancel: withJob((j) => run({ type: "vg:cancel", jobId: j.id })),
  open: withJob((j) => j.file && run({ type: "vg:open", path: j.file })),
  folder: withJob((j) => j.file && run({ type: "vg:reveal", path: j.file })),
  remove: withJob((j) => run({ type: "vg:remove", ids: [j.id] })),
  clear: () => run({
    type: "vg:remove",
    ids: [...jobs.values()].filter((j) => !isActive(j) && j.status !== "paused").map((j) => j.id),
  }),
};
for (const name of Object.keys(act)) $(`a-${name}`).addEventListener("click", act[name]);

for (const b of $("d-list").querySelectorAll("button")) {
  b.addEventListener("click", withJob((j) => j.list && run({ type: "vg:listAction", id: j.list.id, how: b.dataset.how })));
}

$("d-report").addEventListener("click", withJob(async (j) => {
  const code = (/\((VG-[0-9A-F]{6})\)/.exec(j.error || "") || [])[1];
  const res = await send({ type: "vg:report", jobId: j.id, code });
  if (!res.ok) { toast(res.error); return; }
  await navigator.clipboard.writeText(res.text);
  toast("Copied. Paste it into a message to whoever is helping you.");
}));

addEventListener("error", (e) => send({ type: "vg:logError", text: (e.error && e.error.stack) || e.message }));
addEventListener("unhandledrejection", (e) => send({ type: "vg:logError", text: (e.reason && e.reason.stack) || String(e.reason) }));

for (const b of $("filters").children) {
  b.addEventListener("click", () => { filter = b.dataset.f; renderList(); });
}

addEventListener("keydown", (e) => {
  if (e.target.closest("button, a") && (e.key === "Enter" || e.key === " ")) return;
  const press = (name) => { e.preventDefault(); if (!$(`a-${name}`).disabled) act[name](); };
  if (e.key === "Delete") press("remove");
  else if (e.key === "Enter") press("open");
  else if (e.key === " ") press($("a-pause").disabled ? "resume" : "pause");
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const ids = shown().map((j) => j.id);
    if (!ids.length) return;
    const at = ids.indexOf(selected) + (e.key === "ArrowDown" ? 1 : -1);
    select(ids[Math.max(0, Math.min(at, ids.length - 1))]);
    rows.get(selected).scrollIntoView({ block: "nearest" });
  }
});

/* ------------------------------------------------------------------ *
 * Updates
 * ------------------------------------------------------------------ */

function drop(id) {
  jobs.delete(id);
  rows.delete(id);
  speeds.delete(id);
  if (selected === id) selected = null;
}

api.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "vg:jobsRemoved") {
    msg.ids.forEach(drop);
    if (selected === null && jobs.size) selected = (shown()[0] || {}).id ?? null;
    renderList();
  } else if (msg.type === "vg:jobsChanged") {
    load();
  } else if (msg.type === "vg:job") {
    const j = msg.job;
    const before = jobs.get(j.id);
    jobs.set(j.id, j);
    if (j.bps) {
      const s = speeds.get(j.id) || [];
      s.push(j.bps);
      if (s.length > MAX_SAMPLES) s.shift();
      speeds.set(j.id, s);
    }
    if (!before) selected = j.id;
    // Only a new entry or a change of group moves rows around.
    if (!before || groupOf(before) !== groupOf(j)) { renderList(); return; }
    if (rows.has(j.id)) paintRow(j);
    renderCounts();
    if (j.id === selected || (j.list && before.status !== j.status)) renderDetail();
  }
});

function load() {
  return send({ type: "vg:jobs" }).then((res) => {
    let fresh = null;
    for (const j of (res && res.jobs) || []) {
      if (!jobs.has(j.id)) fresh = fresh || j.id;
      jobs.set(j.id, j);
    }
    if (fresh || selected === null) selected = fresh || ((ordered()[0] || {}).id ?? null);
    renderList();
  });
}
load();
