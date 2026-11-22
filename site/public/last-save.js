// What the last save a visitor loaded had (levels, gear, food, toolbelts, shop upgrades, pets,
// astrology nodes, prayers), kept in the browser so the other tools can offer it without the
// file being picked again. Tools never apply it unasked; each keeps its own setup in its own key.
const KEY = "melvor2-last-save-v1";

export function readLastSave() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    return v && typeof v === "object" && v.levels ? v : null;
  } catch {
    return null;
  }
}

export function writeLastSave(found) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...found, at: Date.now() })); } catch { /* private mode: nothing to do */ }
}
