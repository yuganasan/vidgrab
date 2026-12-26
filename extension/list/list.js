/* VidGrab - pick videos from a playlist, a channel or a post with several */

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const send = (msg) => api.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: e.message }));

let list = null;       // what the helper found; each entry gets .index and .box
let outdir = null;     // a folder for this list only

function fmtDuration(sec) {
  if (!sec) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const usable = () => list.entries.filter((e) => !e.off);
const visible = () => usable().filter((e) => !e.row.hidden);
const picked = () => usable().filter((e) => e.box.checked);

function makeRow(e) {
  const li = document.createElement("li");
  li.innerHTML = `<label><input type="checkbox"><span class="n"></span><img alt="" loading="lazy" referrerpolicy="no-referrer"><span class="t"></span><span class="d"></span></label>`;
  const q = (s) => li.querySelector(s);
  e.row = li;
  e.box = q("input");
  e.box.checked = !e.off;
  e.box.disabled = !!e.off;
  q("label").classList.toggle("off", !!e.off);
  q(".n").textContent = e.index;
  q(".t").textContent = e.title;
  q(".t").title = e.title;
  q(".d").textContent = e.off ? "Not available" : fmtDuration(e.duration);
  if (/^https:\/\//.test(e.thumbnail || "")) q("img").src = e.thumbnail; else q("img").remove();
  return li;
}

let last = null;       // for Shift+click, as in any other list
$("rows").addEventListener("click", (ev) => {
  const e = list && list.entries.find((x) => x.box === ev.target);
  if (!e) return;
  if (ev.shiftKey && last) {
    const shown = visible();
    const [a, b] = [shown.indexOf(last), shown.indexOf(e)].sort((x, y) => x - y);
    if (a >= 0) for (const x of shown.slice(a, b + 1)) x.box.checked = e.box.checked;
  }
  last = e;
  refresh();
});

function refresh() {
  const n = picked().length, shown = visible();
  const on = shown.filter((e) => e.box.checked).length;
  $("all").checked = on > 0 && on === shown.length;
  $("all").indeterminate = on > 0 && on < shown.length;
  $("all").disabled = !shown.length;
  $("count").textContent = `${n} of ${usable().length} selected`;
  $("go").disabled = !n;
  $("go").textContent = n === 1 ? "Download 1 video" : `Download ${n} videos`;
  $("subs-field").hidden = $("format").value.startsWith("mp3");
}

$("all").addEventListener("change", () => {
  for (const e of visible()) e.box.checked = $("all").checked;
  refresh();
});

$("find").addEventListener("input", () => {
  const words = $("find").value.toLowerCase().split(/\s+/).filter(Boolean);
  for (const e of list.entries) e.row.hidden = !words.every((w) => e.title.toLowerCase().includes(w));
  for (const g of $("rows").querySelectorAll(".group")) g.hidden = words.length > 0;
  refresh();
});

$("format").addEventListener("change", refresh);

$("change").addEventListener("click", async () => {
  $("change").disabled = true;
  const res = await send({ type: "vg:pickFolder" });
  $("change").disabled = false;
  if (res && res.path) { outdir = res.path; $("dir").textContent = outdir; }
});

$("go").addEventListener("click", async () => {
  $("go").disabled = true;
  const [mode, quality] = $("format").value.split(":");
  const res = await send({
    type: "vg:downloadList", title: list.title, total: list.entries.length, incognito: list.incognito,
    entries: picked().map(({ url, item, id, title, thumbnail, index }) => ({ url, item, id, title, thumbnail, index })),
    mode, quality: quality === "best" ? quality : Number(quality), subs: $("subs").value || null, outdir,
  });
  if (res && res.ok) { window.close(); return; }
  $("error").textContent = (res && res.error) || "Could not start.";
  $("error").hidden = false;
  $("go").disabled = false;
});

addEventListener("error", (e) => send({ type: "vg:logError", text: (e.error && e.error.stack) || e.message }));
addEventListener("unhandledrejection", (e) => send({ type: "vg:logError", text: (e.reason && e.reason.stack) || String(e.reason) }));

(async () => {
  const [{ settings }, status, res] = await Promise.all([
    send({ type: "vg:settings.get" }), send({ type: "vg:status" }), send({ type: "vg:list", id: location.hash.slice(1) }),
  ]);
  if (!res || !res.ok) {
    $("title").textContent = "Nothing to choose from";
    $("about").textContent = (res && res.error) || "Could not read this list.";
    return;
  }
  list = res;
  let group = null;
  const rows = [];
  list.entries.forEach((e, i) => {
    e.index = i + 1;
    if (e.group && e.group !== group) {
      group = e.group;
      rows.push(Object.assign(document.createElement("li"), { className: "group", textContent: group }));
    }
    rows.push(makeRow(e));
  });
  $("rows").replaceChildren(...rows);
  document.title = `${list.title} - VidGrab`;
  $("title").textContent = list.title;
  const seconds = list.entries.reduce((sum, e) => sum + (e.duration || 0), 0);
  $("about").textContent = [`${list.entries.length} videos`, fmtDuration(seconds),
    list.more && `only the first ${list.entries.length} are shown`].filter(Boolean).join(", ");
  $("dir").textContent = settings.downloadDir || (status.caps && status.caps.defaultDir) || "Downloads\\VidGrab";
  $("format").value = `mp4:${settings.defaultVideoQuality ?? "best"}`;
  fillSubs($("subs"), preferredSubs(settings.subtitles), settings.subtitles);
  $("tools").hidden = $("foot").hidden = false;
  refresh();
})();
