/* VidGrab - the settings page of the downloads window */

const SWITCHES = {
  "s-overlay": "overlayEnabled", "s-manager": "openManagerOnStart", "s-notify": "notifyOnFinish",
  "s-session": "useBrowserSession", "s-srt": "subtitleFiles", "s-auto": "autoUpdate",
};
let settings = {};

async function save(patch) {
  const res = await run({ type: "vg:settings.set", patch });
  if (res.ok) { settings = res.settings; fillForm(); }
}

function fillForm() {
  for (const [id, key] of Object.entries(SWITCHES)) $(id).checked = settings[key] === true;
  $("s-quality").value = String(settings.defaultVideoQuality ?? "best");
  $("s-bitrate").value = String(settings.defaultAudioBitrate ?? 192);
  if (document.activeElement !== $("s-dir")) $("s-dir").value = settings.downloadDir || "";
  fillSubs($("s-subs"), preferredSubs(settings.subtitles), settings.subtitles);
  $("s-type").value = settings.subtitlesAs || "track";
  $("s-subs").prepend(new Option("As in the player", "page"));
  if (!settings.subtitles || settings.subtitles === "page") $("s-subs").value = "page";
  $("s-opacity").value = String(Math.round((settings.overlayOpacity ?? 0.45) * 100));
  showOpacity();
  $("pos-reset").disabled = !settings.pillPos;
  setText($("pos-msg"), settings.pillPos ? "You moved it. Reset puts it back near the top right corner." : "Press and hold the button on a video to drag it somewhere else.");
}

// Also what is picked in a menu or the popup while this page is open.
api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings || !changes.settings.newValue) return;
  settings = { ...settings, ...changes.settings.newValue };
  fillForm();
});

function showOpacity() {
  setText($("s-opacity-val"), `${$("s-opacity").value}%`);
  $("sample").style.opacity = $("s-opacity").value / 100;
}

for (const [id, key] of Object.entries(SWITCHES)) $(id).addEventListener("change", () => save({ [key]: $(id).checked }));
$("s-quality").addEventListener("change", () => save({ defaultVideoQuality: $("s-quality").value === "best" ? "best" : Number($("s-quality").value) }));
$("s-bitrate").addEventListener("change", () => save({ defaultAudioBitrate: Number($("s-bitrate").value) }));
$("s-subs").addEventListener("change", () => save({ subtitles: $("s-subs").value }));
$("s-type").addEventListener("change", () => save({ subtitlesAs: $("s-type").value }));
$("s-dir").addEventListener("change", () => save({ downloadDir: $("s-dir").value.trim() }));
$("s-opacity").addEventListener("input", showOpacity);
$("s-opacity").addEventListener("change", () => save({ overlayOpacity: Number($("s-opacity").value) / 100 }));
$("pos-reset").addEventListener("click", () => save({ pillPos: null }));

$("s-pick").addEventListener("click", async () => {
  $("s-pick").disabled = true;
  const res = await run({ type: "vg:pickFolder" });
  $("s-pick").disabled = false;
  if (res.path) await save({ downloadDir: res.path });
});

/* ---- updates and help ---- */

wireOffer($("offer"));
$("update").addEventListener("click", async () => {
  $("update").disabled = true;
  setText($("update-msg"), "Checking…");
  showUpdateState(await lookForUpdates($("offer"), true));
  $("update").disabled = false;
});

function showUpdateState(text) {
  setText($("update-msg"), text);
  const own = `VidGrab ${api.runtime.getManifest().version}`;
  $("version").replaceChildren(own);
  if ($("offer").hidden) return;
  const b = Object.assign(document.createElement("button"), { type: "button", textContent: "Update available" });
  b.addEventListener("click", () => { location.hash = "settings"; setTimeout(() => $("updates").scrollIntoView(), 50); });
  $("version").append(b);
}

$("open-log").addEventListener("click", () => run({ type: "vg:openLog" }));
$("copy-report").addEventListener("click", async () => {
  const res = await run({ type: "vg:report" });
  if (!res.ok) return;
  await navigator.clipboard.writeText(res.text);
  toast("Copied. Paste it into a message to whoever helps you.");
});

(async () => {
  const [stored, status] = await Promise.all([send({ type: "vg:settings.get" }), send({ type: "vg:status", force: true })]);
  settings = stored.settings || {};
  const own = api.runtime.getManifest().version, caps = status.caps || {};
  $("s-dir").placeholder = caps.defaultDir || "Downloads\\VidGrab";
  fillForm();
  setText($("update-own"), `VidGrab ${own}`);
  setText($("version"), `VidGrab ${own}`);
  $("setup").hidden = status.ok;
  if (!status.ok) { setText($("setup-msg"), status.error || ""); return; }
  setText($("caps"), `Helper ${caps.hostVersion || "?"}, yt-dlp ${caps.ytdlp || "missing"}, ffmpeg ${caps.ffmpeg ? "installed" : "missing"}`);
  showUpdateState(await lookForUpdates($("offer"), false));
  if (globalThis.chrome && chrome.dom && caps.extension && caps.extension !== own) {
    setText($("update-msg"), `Version ${caps.extension} is installed, but the browser is running ${own}. ` +
      `Restart it. If that does not help, load the extension from ${caps.extensionDir}`);
  }
})();
