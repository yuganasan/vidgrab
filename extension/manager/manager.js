/* VidGrab - the downloads window
 *
 * Every action sits on the download it belongs to. There is no selection that
 * a new download, a filter or a removal could move to another entry.
 */

const jobs = new Map();
const rows = new Map();      // job or list id -> element
const speeds = new Map();    // job id -> the last samples
const opened = new Set();    // jobs whose details are shown
const expanded = new Map();  // list id -> true/false, once the user has decided
const MAX_SAMPLES = 120;
const GROUP_OPEN_MAX = 8;    // longer lists start folded
let filter = "all";

/* ------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------ */

// "canceled" ones are only listed under All: they did not fail.
const groupOf = (j) => isActive(j) || j.status === "paused" ? "active" : { done: "done", error: "failed" }[j.status] || "canceled";

function formatOf(j) {
  if (j.mode === "mp3") return `MP3 ${j.quality} kbps`;
  const h = j.height || (j.quality === "best" ? null : j.quality);
  const kind = (j.file ? /\.mkv$/i.test(j.file) : j.subsAs === "mkv") ? "MKV" : "MP4";
  return h ? `${kind} ${h}p` : kind;
}

function fmtWhen(ms) {
  const d = new Date(ms), now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  now.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `yesterday ${time}`;
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

function lineOf(j) {
  if (isActive(j)) return progressLine(j);
  if (j.status === "paused") return `Paused at ${Math.round(j.percent || 0)}%${j.total ? `, ${fmtBytes(j.done) || "0 B"} of ${fmtBytes(j.total)}` : ""}`;
  if (j.status === "error") return plainError(j);
  const parts = [formatOf(j), fmtBytes(j.total), siteOf(j.referer || j.url), fmtWhen(j.finishedAt || j.startedAt)];
  return [j.status === "canceled" && "Canceled", ...parts].filter(Boolean).join("  ·  ");
}

/* ------------------------------------------------------------------ *
 * One download
 * ------------------------------------------------------------------ */

async function run(msg) {
  const res = await send(msg);
  if (res && res.ok === false && res.error) toast(res.error);
  return res;
}

const ACTIONS = {
  pause: { icon: "pause", label: "Pause", run: (j) => run({ type: "vg:pause", jobId: j.id }) },
  resume: { icon: "play", label: "Resume", run: (j) => run({ type: "vg:resume", jobId: j.id }) },
  retry: { icon: "retry", label: "Try again", run: (j) => run({ type: "vg:resume", jobId: j.id }) },
  cancel: { icon: "close", label: "Cancel and delete what was downloaded so far", run: (j) => run({ type: "vg:cancel", jobId: j.id }) },
  open: { icon: "play", label: "Open", run: (j) => run({ type: "vg:open", path: j.file }) },
  folder: { icon: "folder", label: "Show in folder", run: (j) => run({ type: "vg:reveal", path: j.file }) },
  remove: { icon: "close", label: "Remove from this list. The file stays.", run: (j) => remove([j.id]) },
};

// The first one is written out, the others are icons.
function actionsFor(j) {
  if (["pausing", "canceling"].includes(j.stage) && isActive(j)) return [];
  if (isActive(j)) return ["merging", "converting", "subtitles", "burning", "sound", "mkv"].includes(j.stage) ? ["cancel"] : ["pause", "cancel"];
  if (j.status === "paused") return ["resume", "cancel"];
  if (j.status === "done") return j.file ? ["open", "folder", "remove"] : ["remove"];
  return ["retry", "remove"];
}

function actionButton(id, name, written) {
  const { icon: pic, label } = ACTIONS[name];
  const b = document.createElement("button");
  b.type = "button";
  b.className = written ? "btn" : "icon-btn";
  b.dataset.act = name;
  b.innerHTML = icon(pic);
  if (written) b.append(label);
  else { b.title = label; b.setAttribute("aria-label", label); }
  b.addEventListener("click", (e) => {
    // The second half of a double click would hit whatever moved up here.
    if (e.detail > 1 && ["cancel", "remove"].includes(name)) return;
    const j = jobs.get(id);
    if (j) ACTIONS[name].run(j);
  });
  return b;
}

function moreButton(onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "icon-btn more";
  b.title = "Details";
  b.setAttribute("aria-label", "Details");
  b.innerHTML = icon("chevron");
  b.addEventListener("click", onClick);
  return b;
}

function toggle(id) {
  if (!opened.delete(id)) opened.add(id);
  if (jobs.has(id)) paint(jobs.get(id));
}

function makeRow(id) {
  const el = document.createElement("div");
  el.dataset.id = id;
  el.tabIndex = 0;
  el.innerHTML = `<div class="top"><div class="pic"></div>
    <div class="info"><div class="name"></div><div class="line"></div><div class="bar"><i></i></div></div>
    <div class="acts"></div></div>`;
  el.querySelector(".top").addEventListener("dblclick", (e) => {
    if (!e.target.closest("button")) toggle(id);
  });
  rows.set(id, el);
  return el;
}

function paint(j) {
  const el = rows.get(j.id) || makeRow(j.id);
  const q = (s) => el.querySelector(s);
  const open = opened.has(j.id);
  el.className = `row is-${j.status}${open ? " open" : ""}`;
  setText(q(".name"), nameOf(j));
  q(".name").title = nameOf(j);
  setText(q(".line"), lineOf(j));
  q(".info > .bar").hidden = !(isActive(j) && !j.waiting) && j.status !== "paused";
  paintBar(q(".info > .bar"), j);

  const pic = q(".pic");
  if (pic.dataset.for !== `${j.mode} ${j.thumbnail}`) {
    pic.dataset.for = `${j.mode} ${j.thumbnail}`;
    const has = /^https?:\/\//.test(j.thumbnail || "");
    pic.innerHTML = icon(j.mode === "mp3" ? "note" : "film");
    pic.classList.toggle("has", has);
    pic.style.backgroundImage = has ? `url(${JSON.stringify(j.thumbnail)})` : "";
  }

  // Only when they differ: replacing a button under the pointer eats the click.
  const names = actionsFor(j);
  const acts = q(".acts");
  if (acts.dataset.for !== names.join()) {
    const focused = acts.contains(document.activeElement);
    acts.dataset.for = names.join();
    acts.replaceChildren(...names.map((n, i) => actionButton(j.id, n, i === 0 && !["cancel", "remove"].includes(n))), moreButton(() => toggle(j.id)));
    if (focused) el.focus();
  }
  q(".more").setAttribute("aria-expanded", String(open));
  paintDetail(el, j, open);
  return el;
}

function paintDetail(el, j, open) {
  let box = el.querySelector(".detail");
  if (!open) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement("div");
    box.className = "detail";
    box.innerHTML = `<div><p class="err"></p><p class="hint"></p><dl></dl><button class="btn report" type="button">Copy error report</button></div>
      <figure><svg viewBox="0 0 240 74" preserveAspectRatio="none" aria-hidden="true"><path class="area"/><path class="curve"/></svg><figcaption></figcaption></figure>`;
    box.querySelector(".report").addEventListener("click", () => copyReport(jobs.get(j.id)));
    el.append(box);
  }
  const q = (s) => box.querySelector(s);
  q(".err").hidden = q(".report").hidden = j.status !== "error";
  setText(q(".err"), j.error || "");
  q(".hint").hidden = !j.note;
  setText(q(".hint"), j.note || "");
  const facts = {
    Format: formatOf(j),
    Size: j.status === "done" ? fmtBytes(j.total) : j.total ? `${fmtBytes(j.done) || "0 B"} of ${fmtBytes(j.total)}` : fmtBytes(j.done),
    "Saved to": j.file || j.outdir || "The default folder",
    From: j.referer || j.url,
    Added: new Date(j.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
  };
  const key = JSON.stringify(facts);
  if (box.dataset.for !== key) {
    box.dataset.for = key;
    q("dl").replaceChildren(...Object.entries(facts).filter(([, v]) => v).flatMap(([k, v]) => {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k;
      if (k === "From" && /^https?:/.test(v)) {
        dd.append(Object.assign(document.createElement("a"), { href: v, textContent: v, target: "_blank", rel: "noreferrer" }));
      } else dd.textContent = v;
      return [dt, dd];
    }));
  }
  const s = speeds.get(j.id) || [];
  q("figure").hidden = s.length < 2;
  if (s.length < 2) return;
  const top = Math.max(...s) * 1.15 || 1;
  const pts = s.map((v, i) => `${(i / (s.length - 1) * 240).toFixed(1)},${(74 - v / top * 70).toFixed(1)}`);
  q(".curve").setAttribute("d", `M${pts.join("L")}`);
  q(".area").setAttribute("d", `M0,74L${pts.join("L")}L240,74Z`);
  setText(q("figcaption"), `Average ${fmtBytes(s.reduce((a, b) => a + b, 0) / s.length)}/s, peak ${fmtBytes(Math.max(...s))}/s`);
}

async function copyReport(j) {
  const res = await send({ type: "vg:report", jobId: j.id, code: (/\((VG-[0-9A-F]{6})\)/.exec(j.error || "") || [])[1] });
  if (!res.ok) { toast(res.error); return; }
  await navigator.clipboard.writeText(res.text);
  toast("Copied. Paste it into a message to whoever helps you.");
}

/* ------------------------------------------------------------------ *
 * A playlist
 * ------------------------------------------------------------------ */

const inList = (id) => [...jobs.values()].filter((j) => j.list && j.list.id === id);
const isExpanded = (id, size) => expanded.get(id) ?? size <= GROUP_OPEN_MAX;

function makeGroup(id) {
  const el = document.createElement("div");
  el.dataset.id = id;
  el.innerHTML = `<div class="ghead"><div class="pic">${icon("list")}</div>
    <div class="info"><div class="name"></div><div class="line"></div><div class="bar"><i></i></div></div>
    <div class="acts"></div></div><div class="kids"></div>`;
  const add = (how, name, label) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = how === "cancel" ? "icon-btn" : "btn";
    b.dataset.how = how;
    b.innerHTML = icon(name);
    if (how === "cancel") { b.title = label; b.setAttribute("aria-label", label); } else b.append(label);
    b.addEventListener("click", () => run({ type: "vg:listAction", id, how }));
    el.querySelector(".acts").append(b);
  };
  add("pause", "pause", "Pause list");
  add("resume", "play", "Resume list");
  add("cancel", "close", "Cancel the rest of this list");
  el.querySelector(".acts").append(moreButton(() => {
    expanded.set(id, !el.classList.contains("expanded"));
    render();
  }));
  rows.set(id, el);
  return el;
}

function paintGroup(id) {
  const all = inList(id);
  if (!all.length) return null;
  const el = rows.get(id) || makeGroup(id);
  const q = (s) => el.querySelector(s);
  const n = (f) => all.filter(f).length;
  const done = n((j) => j.status === "done"), failed = n((j) => j.status === "error"), paused = n((j) => j.status === "paused"), busy = n(isActive);
  const { title, size } = all[0].list;
  setText(q(".ghead .name"), title);
  q(".ghead .name").title = title;
  const bps = all.reduce((sum, j) => sum + (j.bps || 0), 0);
  setText(q(".ghead .line"), [`${done} of ${size} saved`, failed && `${failed} failed`, paused && `${paused} paused`, bps && `${fmtBytes(bps)}/s`]
    .filter(Boolean).join("  ·  "));
  const percent = all.reduce((sum, j) => sum + (j.status === "done" ? 100 : j.percent || 0), 0) / all.length;
  q(".ghead .bar").hidden = !busy && !paused;
  q(".ghead .bar i").style.width = `${percent}%`;
  const can = { pause: busy, resume: !busy && (paused || failed), cancel: busy || paused };
  for (const b of el.querySelectorAll(".ghead [data-how]")) b.hidden = !can[b.dataset.how];
  el.className = `group${isExpanded(id, size) ? " expanded" : ""}${paused && !busy ? " is-paused" : ""}`;
  q(".more").setAttribute("aria-expanded", String(isExpanded(id, size)));
  return el;
}

/* ------------------------------------------------------------------ *
 * The page
 * ------------------------------------------------------------------ */

const NAMES = { all: "All downloads", active: "In progress", done: "Finished", failed: "Failed" };
const EMPTY = {
  all: ["Nothing downloaded yet", "Point at a video on any page and press the button that appears on it."],
  active: ["Nothing in progress", "Downloads that are running, waiting or paused show up here."],
  done: ["Nothing finished yet", "Saved videos show up here."],
  failed: ["No failed downloads", "If one fails, you can see why here and try it again."],
};

const ordered = () => [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);

// Puts these elements into `box`, touching nothing if they are there already.
function fill(box, wanted) {
  const keep = new Set(wanted);
  for (const el of [...box.children]) if (!keep.has(el)) el.remove();
  let at = box.firstElementChild;
  for (const el of wanted) {
    if (el === at) at = at.nextElementSibling;
    else box.insertBefore(el, at);
  }
}

function render() {
  const top = [], kids = new Map();
  for (const j of ordered()) {
    if (filter !== "all" && groupOf(j) !== filter) continue;
    if (!j.list) { top.push(paint(j)); continue; }
    if (!kids.has(j.list.id)) { kids.set(j.list.id, []); top.push(paintGroup(j.list.id)); }
    if (isExpanded(j.list.id, j.list.size)) kids.get(j.list.id).push(j);
  }
  for (const [id, list] of kids) {
    list.sort((a, b) => a.list.index - b.list.index);
    fill(rows.get(id).querySelector(".kids"), list.map(paint));
  }
  fill($("rows"), top);
  $("downloads").classList.toggle("is-empty", !top.length);
  $("empty").hidden = top.length > 0;
  const [title, text] = EMPTY[filter] || EMPTY.all;
  setText($("empty").querySelector("h2"), title);
  setText($("empty").querySelector("p"), text);
  renderHead();
}

function renderHead() {
  const all = [...jobs.values()];
  const n = (f) => all.filter(f).length;
  for (const b of $("nav").querySelectorAll("button")) {
    const f = b.dataset.f, count = b.querySelector("b");
    if (f === filter) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    if (count) setText(count, String((f === "all" ? all.length : n((j) => groupOf(j) === f)) || ""));
  }
  const busy = n((j) => isActive(j) && !j.waiting), waiting = n((j) => j.waiting), paused = n((j) => j.status === "paused");
  const bps = all.reduce((sum, j) => sum + (j.bps || 0), 0);
  setText($("heading"), NAMES[filter] || "");
  setText($("summary"), [busy && `${busy} downloading${bps ? ` at ${fmtBytes(bps)}/s` : ""}`, waiting && `${waiting} waiting`, paused && `${paused} paused`]
    .filter(Boolean).join(", "));
  $("pause-all").hidden = busy + waiting < 1;
  $("resume-all").hidden = paused < 1;
  setText($("clear"), filter === "failed" ? "Clear failed" : "Clear finished");
  $("clear").hidden = !clearable().length;
  document.title = busy ? `${busy} downloading${bps ? `, ${fmtBytes(bps)}/s` : ""} - VidGrab` : "VidGrab";
}

function show(section) {
  filter = section;
  $("settings").hidden = section !== "settings";
  $("downloads").hidden = section === "settings";
  render();
}

$("nav").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) location.hash = b.dataset.f === "all" ? "" : b.dataset.f;
});
const fromHash = () => { const h = location.hash.slice(1); show(h in NAMES || h === "settings" ? h : "all"); };
addEventListener("hashchange", fromHash);

$("pause-all").addEventListener("click", () => run({ type: "vg:all", how: "pause" }));
$("resume-all").addEventListener("click", () => run({ type: "vg:all", how: "resume" }));

// Failed ones only go when they are what is on the screen.
function clearable() {
  const which = { all: ["done", "canceled"], done: ["done"], failed: ["error"] }[filter] || [];
  return [...jobs.values()].filter((j) => which.includes(j.status)).map((j) => j.id);
}
$("clear").addEventListener("click", () => remove(clearable()));

let toastTimer = null;
let gone = 0;                // how many the Undo on the screen brings back
function toast(text, undo) {
  const [span, button] = $("toast").children;
  span.textContent = text;
  button.hidden = !undo;
  button.onclick = () => { $("toast").hidden = true; gone = 0; undo(); };
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  if (!undo) gone = 0;
  toastTimer = setTimeout(() => { $("toast").hidden = true; gone = 0; }, undo ? 9000 : 5000);
}

async function remove(ids) {
  if (!ids.length) return;
  const name = nameOf(jobs.get(ids[0]));
  const res = await run({ type: "vg:remove", ids });
  if (!res.ok) return;
  gone += ids.length;
  toast(gone === 1 ? `Removed "${name}" from the list.` : `Removed ${gone} downloads from the list.`, () => run({ type: "vg:undoRemove" }));
}

// Arrow keys walk through the list, Enter shows details, Delete takes one off it.
$("rows").addEventListener("keydown", (e) => {
  const row = e.target.closest(".row");
  if (!row || e.target !== row) return;
  const all = [...$("rows").querySelectorAll(".row")], at = all.indexOf(row), j = jobs.get(row.dataset.id);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const next = all[at + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) next.focus();
  } else if (e.key === "Enter") toggle(j.id);
  else if (e.key === "Delete" && !isActive(j) && j.status !== "paused") {
    (all[at + 1] || all[at - 1] || row).focus();
    remove([j.id]);
  } else return;
  e.preventDefault();
});

/* ------------------------------------------------------------------ *
 * News from the background
 * ------------------------------------------------------------------ */

api.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "vg:jobsRemoved") {
    for (const id of msg.ids) {
      jobs.delete(id);
      rows.delete(id);
      speeds.delete(id);
      opened.delete(id);
    }
    render();
  } else if (msg.type === "vg:jobsChanged") {
    load();
  } else if (msg.type === "vg:job") {
    const j = msg.job, before = jobs.get(j.id);
    jobs.set(j.id, j);
    if (j.bps) {
      const s = speeds.get(j.id) || [];
      s.push(j.bps);
      if (s.length > MAX_SAMPLES) s.shift();
      speeds.set(j.id, s);
    }
    // Only a new entry or a change of group moves rows around.
    if (!before || groupOf(before) !== groupOf(j)) { render(); return; }
    if (rows.has(j.id)) paint(j);
    if (j.list && rows.has(j.list.id)) paintGroup(j.list.id);
    renderHead();
  }
});

async function load() {
  const res = await send({ type: "vg:jobs" });
  if (!res.ok) return;
  jobs.clear();
  for (const j of res.jobs) jobs.set(j.id, j);
  render();
}

fromHash();
load();
