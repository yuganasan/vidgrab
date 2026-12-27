/* VidGrab - subtitle choices, shared by the popup and the list window */

const languageOf = (code) => code.replace("auto:", "").split(/[-_]/)[0].toLowerCase();

function subsName(track) {
  if (/^und(-|$)/.test(track.lang)) return track.name || "As in the player";
  const code = track.lang.replace("auto:", "");
  let name = track.name;
  try { name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) || name; } catch { /* a code of the site's own */ }
  const auto = track.either ? " (or automatic)" : track.auto ? " (automatic)" : "";
  return `${name || code}${auto}`;
}

// Before a video is known: the reader's languages first, then common ones.
function preferredSubs(current) {
  const codes = [...navigator.languages.map(languageOf), "en", "tr", "de", "es", "fr", "it", "pt", "ru", "ar", "ja", "ko", "zh"];
  if (current && current !== "page" && current !== "off") codes.push(current.replace("auto:", ""));
  return [...new Set(codes)].flatMap((lang) => [{ lang }, { lang: `auto:${lang}`, either: true }]);
}

// The track that the setting comes down to on this video, if any.
function subsFor(tracks, setting) {
  if (setting === "off") return null;
  if (!setting || setting === "page") {
    return tracks.filter((t) => t.page != null).sort((a, b) => a.page - b.page)[0] || null;
  }
  return tracks.find((t) => t.lang === setting) ||
    tracks.find((t) => languageOf(t.lang) === languageOf(setting) && (!t.auto || setting.startsWith("auto:"))) || null;
}

function fillSubs(select, tracks, current) {
  const mine = navigator.languages.map(languageOf);
  const rank = (t) => { const i = mine.indexOf(languageOf(t.lang)); return i < 0 ? 99 : i; };
  select.replaceChildren(new Option("Off", "off"), ...[...tracks].sort((a, b) => rank(a) - rank(b))
    .map((t) => new Option(subsName(t), t.lang)));
  const chosen = subsFor(tracks, current);
  select.value = chosen ? chosen.lang : "off";
}
