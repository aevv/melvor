// Which modifier sources a save has, as the ids gp-data.json uses: shop upgrades bought, what's
// in each skill's toolbelt, pets, astrology nodes, the lit bonfire, worn equipment and thieving
// food. The readers are in ../combat/save-import.js, shared with the combat calculator.
import { loadSave, extractAll } from "../combat/save-import.js";

// `all` is extractAll()'s result, fresh from a file or kept by ../last-save.js.
export function modIds(all) {
  const ids = new Set();
  for (const id of all.shop ?? []) ids.add(`ShopPurchase:${id}`);
  for (const belt of Object.values(all.toolbelts ?? {})) for (const id of Object.values(belt)) ids.add(`Item:${id}`);
  for (const id of all.pets ?? []) ids.add(`Pet:${id}`);
  for (const id of all.astrology ?? []) ids.add(`AstrologyNode:${id}`);
  if (all.bonfire) ids.add(`FiremakingBonfire:${all.bonfire}`);
  if (all.thievingFood) ids.add(`Item:${all.thievingFood}`);
  for (const id of Object.values(all.equipment ?? {})) ids.add(`Item:${id}`);
  return [...ids];
}

// -> { name, levels, ids: [source id], missed: [what couldn't be read], all }
export function extractMods(save) {
  const all = extractAll(save);
  return { name: all.name, levels: all.levels, ids: modIds(all), missed: all.missed.filter((m) => m !== "prayers"), all };
}

export async function importMods(file) {
  return extractMods(await loadSave(file));
}
