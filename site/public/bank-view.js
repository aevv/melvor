// Renders a bank configuration (see bank-config.js) as HTML. Shared by the Worker
// (src/db/banks.js, published layouts) and the browser (db-banks.js, the preview before
// publishing), so both look the same.
//
// `data` is what the database knows: { items: { OakLog: [name, icon] }, tags: { Woodcutting:
// [name, icon] }, itemBase: "/item/" }. Items and tags that aren't in it (another game
// version, a mod) are listed by id.
import { SORTING, localId } from "./bank-config.js";

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
const plural = (n, one) => `${n.toLocaleString("en-GB")} ${one}${n === 1 ? "" : "s"}`;

export const displayName = (config) => config.DisplayName.trim() || "unnamed";

// "3 tabs · 120 items"
export const counts = (tabs, items) => `${plural(tabs, "tab")} · ${plural(items, "item")}`;

function slot(item, data) {
  const local = localId(item.Id);
  const known = local && data.items[local];
  const cls = `slot${item.IsPlaceholder ? " placeholder" : ""}${item.IsLocked ? " locked" : ""}`;
  const marks = [item.IsPlaceholder && "placeholder", item.IsLocked && "locked"].filter(Boolean).join(", ");
  if (!known) return `<span class="${cls} unknown" title="${esc(item.Id)}${marks ? ` (${marks})` : ""}">?</span>`;
  const [name, icon] = known;
  const inner = icon ? `<img src="${esc(icon)}" alt="${esc(name)}" width="32" height="32" loading="lazy">` : esc(name.slice(0, 2));
  return `<a class="${cls}" href="${esc(data.itemBase + encodeURIComponent(local))}" title="${esc(name)}${marks ? ` (${marks})` : ""}">${inner}</a>`;
}

function affinity(a, data) {
  const local = localId(a.TagId);
  const [name, icon] = (local && data.tags[local]) || [words(local ?? a.TagId), null];
  const what = a.Products && a.Ingredients ? "products & ingredients" : a.Products ? "products" : a.Ingredients ? "ingredients" : "";
  const img = icon ? `<img src="${esc(icon)}" alt="" width="16" height="16" loading="lazy">` : "";
  return `<span class="bank-tag">${img}${esc(name)}${what ? ` <span class="muted">${what}</span>` : ""}</span>`;
}

// The item a player picked as the tab's icon (IconItemId). Without one the game shows the
// tab's first item (BankTabInventory.DisplayIconItem), which the grid below already does.
function tabIcon(tab, data) {
  const local = localId(tab.IconItemId ?? "");
  const icon = local && data.items[local]?.[1];
  return icon ? `<img class="tab-icon" src="${esc(icon)}" alt="" width="24" height="24" loading="lazy"> ` : "";
}

export function renderBank(config, data) {
  const byTab = config.BankTabsInOrder.map(() => []);
  for (const item of config.ItemsInOrder) byTab[item.BankTabIndex].push(item);
  const settings = [
    counts(config.BankTabsInOrder.length, config.ItemsInOrder.length),
    `sort: ${SORTING[config.ItemSortingType]}`,
    `auto sort ${config.AutoSort ? "on" : "off"}`,
    `auto placeholders ${config.AutomaticItemPlaceholder ? "on" : "off"}`,
  ];
  const tabs = config.BankTabsInOrder.map((tab, i) => {
    const items = byTab[i];
    const unknown = items.filter((it) => !data.items[localId(it.Id) ?? ""]);
    return `<section class="bank-tab">
      <h2>${tabIcon(tab, data)}${esc(tab.Label.trim() || `tab ${i + 1}`)} <span class="count muted">${items.length}</span></h2>
      ${tab.Affinities.length ? `<p class="bank-tags"><span class="muted">affinities:</span> ${tab.Affinities.map((a) => affinity(a, data)).join(" ")}</p>` : ""}
      ${items.length ? `<div class="bank-grid">${items.map((it) => slot(it, data)).join("")}</div>` : `<p class="muted small">empty</p>`}
      ${unknown.length ? `<p class="muted small">not in the database: ${unknown.map((it) => esc(it.Id)).join(", ")}</p>` : ""}
    </section>`;
  });
  const marked = config.ItemsInOrder.some((it) => it.IsPlaceholder || it.IsLocked);
  return `<p class="bank-settings muted">${settings.join(" · ")}</p>
    ${tabs.join("\n")}
    ${marked ? `<p class="bank-legend muted small"><span class="slot placeholder key"></span> placeholder <span class="slot locked key"></span> locked</p>` : ""}`;
}
