/* VidGrab - helpers shared by the popup, the downloads window and the list window */

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const send = (msg) => api.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: e.message }));

const ICON_PATHS = {
  download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"/><circle cx="12" cy="12" r="6.6"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  folder: '<path d="M3.5 18V6.5A1.5 1.5 0 0 1 5 5h4.2l2 2.4H19a1.5 1.5 0 0 1 1.5 1.5V18a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18z"/>',
  retry: '<path d="M19.5 12a7.5 7.5 0 1 1-2.3-5.4M19.5 4v4h-4"/>',
  chevron: '<path d="M7 10l5 5 5-5"/>',
  film: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M10.2 9.2v5.6l4.6-2.8z"/>',
  note: '<path d="M9.5 17.5V6l9-1.8v11.3"/><circle cx="7" cy="17.5" r="2.5"/><circle cx="16" cy="15.5" r="2.5"/>',
  list: '<path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4.5l8.5 15h-17zM12 10.5v4M12 17h.01"/>',
};
const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
for (const el of document.querySelectorAll("[data-icon]")) el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon));

function fmtBytes(n) {
  if (!n || !isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

function fmtDuration(sec) {
  if (sec == null || !isFinite(sec)) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
const isActive = (j) => j.status === "running" || j.status === "queued";
const nameOf = (j) => j.title || (siteOf(j.url) ? `Video from ${siteOf(j.url)}` : j.url);
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

// Without the number for the log and the technical part; the details show both.
const plainError = (j) => (j.error || "Failed").replace(/ \(VG-\w+\)$/, "").replace(/ \(caused by .*$/s, "");

function stageWord(j) {
  if (j.waiting) return "Waiting";
  return {
    starting: "Reading the page", merging: "Joining picture and sound", converting: "Converting to MP3",
    subtitles: "Adding the subtitles", mkv: "Making the MKV file", sound: "Adding the sound", updating: "Updating yt-dlp", pausing: "Pausing", canceling: "Canceling",
  }[j.stage] || "";
}

// short: the popup is narrow
function progressLine(j, short) {
  const word = stageWord(j);
  if (word) return word;
  const percent = `${Math.round(j.percent || 0)}%`;
  if (j.wait) return `${percent}  ·  The site is busy, going on in ${j.wait} s`;
  const left = j.eta != null && `${fmtDuration(j.eta)} left`;
  if (j.stage === "burning") return [percent, "Hardcoding the subtitles", left].filter(Boolean).join("  ·  ");
  const what = stepsOf(j) && { video: "Downloading the picture", audio: "Downloading the sound" }[j.stage];
  const size = j.total ? `${fmtBytes(j.done) || "0 B"} of ${fmtBytes(j.total)}` : fmtBytes(j.done);
  return [percent, what, !(what && short) && size, j.bps && `${fmtBytes(j.bps)}/s`,
    left && (j.steps || []).includes("burning") ? `${left}, then the subtitles` : left].filter(Boolean).join("  ·  ");
}

/* ---- the bar: one piece for each step ---- */

const STEPS = {
  video: "Picture", audio: "Sound", single: "Video", merging: "Joining", converting: "Converting",
  sound: "Sound", subtitles: "Subtitles", mkv: "MKV", burning: "Subtitles",
};
const stepsOf = (j) => (Array.isArray(j.steps) && j.steps.length > 1 && (isActive(j) || j.status === "paused") ? j.steps : null);

function paintBar(bar, j) {
  const steps = stepsOf(j), key = steps ? steps.join() : "whole";
  if (bar.dataset.for !== key) {
    bar.dataset.for = key;
    bar.classList.toggle("steps", !!steps);
    bar.replaceChildren(...(steps || [null]).map((name) => {
      const fill = document.createElement("i");
      if (!steps) return fill;
      const step = document.createElement("span"), track = document.createElement("b"), label = document.createElement("em");
      track.append(fill);
      label.textContent = STEPS[name] || name;
      step.append(track, label);
      return step;
    }));
  }
  const running = isActive(j) && !j.waiting;
  bar.classList.toggle("now", running && !steps);
  if (!steps) { bar.firstElementChild.style.width = `${Math.min(100, j.percent || 0)}%`; return; }
  [...bar.children].forEach((step, i) => {
    step.className = i < j.step ? "past" : i === j.step ? (running ? "now" : "here") : "";
    step.querySelector("i").style.width = `${i < j.step ? 100 : i === j.step ? Math.min(100, j.part || 0) : 0}%`;
  });
}

/* ---- updates ---- */

// Fills an .offer box. `box` holds h2, ul, p and the buttons .yes and .no.
function renderOffer(box, updates) {
  const { app, ytdlp } = updates || {};
  box.hidden = !app && !ytdlp;
  if (box.hidden) return;
  const q = (s) => box.querySelector(s);
  setText(q("h2"), app ? `VidGrab ${app.to} is ready to install` : `yt-dlp ${ytdlp.to} is ready to install`);
  const lines = [...((app && app.notes) || [])];
  if (ytdlp) lines.push(app ? `Also yt-dlp ${ytdlp.to}, the part that reads the video sites.` : "It reads the video sites. This fixes sites that stopped working.");
  q("ul").replaceChildren(...lines.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
  setText(q("p"), app && app.how.includes("addon") ? "Your browser asks once more before it installs." : "");
  q(".yes").disabled = q(".no").disabled = false;
}

// Returns a sentence about how things stand.
async function lookForUpdates(box, force) {
  const res = await send({ type: "vg:updates", force });
  const u = res.ok ? res.updates : null;
  const found = u && (u.app || u.ytdlp);
  renderOffer(box, found && (force || !res.snoozed) ? u : null);
  if (!u) return `Could not check: ${res.error || "the helper is not running"}`;
  if (u.error) return `The last check failed: ${u.error}`;
  if (found) return "An update is available.";
  return "You have the latest version.";
}

function wireOffer(box) {
  const q = (s) => box.querySelector(s);
  q(".yes").addEventListener("click", async () => {
    q(".yes").disabled = q(".no").disabled = true;
    setText(q("p"), "Installing. This can take a minute.");
    const res = await send({ type: "vg:install" });
    if (!res.ok) {
      setText(q("p"), `Not installed: ${res.error || "the helper is not running"}`);
      q(".yes").disabled = q(".no").disabled = false;
    } else {
      setText(q("p"), res.addon ? "Now press Add in the browser window that asks."
        : res.busy ? "Installed. It starts when the current downloads are finished." : "Installed.");
    }
  });
  q(".no").addEventListener("click", () => { box.hidden = true; send({ type: "vg:snooze" }); });
}

addEventListener("error", (e) => send({ type: "vg:logError", text: (e.error && e.error.stack) || e.message }));
addEventListener("unhandledrejection", (e) => send({ type: "vg:logError", text: (e.reason && e.reason.stack) || String(e.reason) }));
