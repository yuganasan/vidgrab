/* VidGrab - subtitle choices, shared by the popup and the list window */

const languageOf = (code) => code.replace("auto:", "").split(/[-_]/)[0].toLowerCase();

function subsName(track) {
  const code = track.lang.replace("auto:", "");
  let name = track.name;
  try { name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) || name; } catch { /* a code of the site's own */ }
  const auto = track.either ? " (or automatic)" : track.auto ? " (automatic)" : "";
  return `${name || code}${auto}`;
}

// Before a video is known: the reader's languages first, then common ones.
function preferredSubs(current) {
  const codes = [...navigator.languages.map(languageOf), "en", "tr", "de", "es", "fr", "it", "pt", "ru", "ar", "ja", "ko", "zh"];
  if (current) codes.push(current.replace("auto:", ""));
  return [...new Set(codes)].flatMap((lang) => [{ lang }, { lang: `auto:${lang}`, either: true }]);
}

function fillSubs(select, tracks, current) {
  const mine = navigator.languages.map(languageOf);
  const rank = (t) => { const i = mine.indexOf(languageOf(t.lang)); return i < 0 ? 99 : i; };
  select.replaceChildren(new Option("Off", ""), ...[...tracks].sort((a, b) => rank(a) - rank(b))
    .map((t) => new Option(subsName(t), t.lang)));
  const chosen = current && (tracks.find((t) => t.lang === current) ||
    tracks.find((t) => languageOf(t.lang) === languageOf(current) && (!t.auto || current.startsWith("auto:"))));
  select.value = chosen ? chosen.lang : "";
}
