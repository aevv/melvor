// Click-to-sort for any <table class="sortable">: the one place table sorting lives for
// tables that are drawn once (the database's table() helper, the object lists, the trends
// tables). The gp and luck tables sort their own data, because they redraw from it.
//
// Nothing is sorted until a header is clicked, so a table keeps the order it was written in.
// A click sorts by that column (numbers biggest first, text a to z), a second click turns it
// round, a third puts the original order back.
//
// A cell's value is read from what it shows: its data-sort attribute if it has one, else the
// name of the first link in it, else its text. "1,234", "76.5%", "3–5", "1h 30m" and "▼ -1.2"
// all read as numbers. Empty cells stay at the bottom either way. A column with no header
// text or no values gets no button. Rows in a <tfoot> (totals) don't move.

const DURATION = /^(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+(?:\.\d+)?)s)?$/;
const NUMBER = /^([+-]?\d[\d,]*(?:\.\d+)?)(?=$|[\s%–-])/;

// Text -> number, lowercase string, or null for nothing.
export function sortKey(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  const d = DURATION.exec(s);
  if (d) return (+d[1] || 0) * 86400 + (+d[2] || 0) * 3600 + (+d[3] || 0) * 60 + (+d[4] || 0);
  const n = NUMBER.exec(s.replace(/^[▲▼]\s*/, "").replace("−", "-"));
  if (n) return Number(n[1].replace(/,/g, ""));
  return s.toLowerCase();
}

// Numbers before text ("always" in a column of chances counts as the most), nothing last
// whichever way round: `dir` is 1 for ascending, -1 for descending.
export function compare(a, b, dir = 1) {
  if (a === null || b === null) return (a === null) - (b === null);
  if (typeof a !== typeof b) return dir * (typeof a === "number" ? -1 : 1);
  return dir * (typeof a === "number" ? a - b : a.localeCompare(b, "en", { numeric: true }));
}

function cellKey(row, i) {
  const td = row.cells[i];
  if (!td) return null;
  if (td.dataset.sort !== undefined) return sortKey(td.dataset.sort);
  return sortKey((td.querySelector("a") ?? td).textContent);
}

const original = new WeakMap(); // tbody -> its rows in the order they were written

function sortBy(table, th, dir) {
  for (const other of table.tHead.querySelectorAll("th[aria-sort]")) other.removeAttribute("aria-sort");
  if (dir) th.setAttribute("aria-sort", dir > 0 ? "ascending" : "descending");
  for (const body of table.tBodies) {
    if (!original.has(body)) original.set(body, [...body.rows]);
    const rows = original.get(body).filter((r) => r.parentNode === body);
    if (dir) {
      const keys = new Map(rows.map((r) => [r, cellKey(r, th.cellIndex)]));
      rows.sort((a, b) => compare(keys.get(a), keys.get(b), dir)); // stable: ties keep their order
    }
    body.append(...rows);
  }
}

export function enhance(table) {
  const head = table.tHead?.rows[table.tHead.rows.length - 1];
  const rows = [...table.tBodies].flatMap((b) => [...b.rows]);
  if (!head || rows.length < 2 || table.dataset.sortable) return;
  table.dataset.sortable = "on";
  for (const th of head.cells) {
    if (!th.textContent.trim() || th.colSpan > 1) continue;
    const first = rows.map((r) => cellKey(r, th.cellIndex)).find((k) => k !== null);
    if (first === undefined) continue;
    const start = typeof first === "number" ? -1 : 1;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sort";
    button.append(...th.childNodes);
    button.addEventListener("click", () => {
      const now = th.getAttribute("aria-sort");
      const dir = !now ? start : (now === "ascending" ? 1 : -1) === start ? -start : 0;
      sortBy(table, th, dir);
    });
    th.append(button);
  }
}

if (typeof document !== "undefined") {
  const scan = (root) => {
    if (root.matches?.("table.sortable")) enhance(root);
    for (const t of root.querySelectorAll?.("table.sortable") ?? []) enhance(t);
  };
  scan(document);
  // Tables drawn later by a page's own script (the trends tables).
  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) scan(n);
  }).observe(document.body, { childList: true, subtree: true });
}
