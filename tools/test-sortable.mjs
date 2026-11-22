// Checks how the shared table sorter (site/public/sortable.js) reads and orders cell text.
// Usage: node tools/test-sortable.mjs     Needs no game files and no browser.
import { sortKey, compare } from "../site/public/sortable.js";

let failed = 0;
const same = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { failed++; console.log(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
};

// What a cell's text reads as.
for (const [text, want] of [
  ["", null], ["   ", null],
  ["12", 12], ["1,234,567", 1234567], ["0.25%", 0.25], ["76.5%", 76.5], ["3–5", 3], ["-4", -4],
  ["1.5s", 1.5], ["45m", 2700], ["1h 30m", 5400], ["2d 3h", 183600],
  ["1,200 -> 1,350", 1200], ["▲ +1.2", 1.2], ["▼ -0.8", -0.8],
  ["always", "always"], ["Copper Ore", "copper ore"], ["3rd Age Sword", "3rd age sword"], ["12 more", 12],
]) same(`key of "${text}"`, sortKey(text), want);

const sorted = (list, dir) => list.map(sortKey).sort((a, b) => compare(a, b, dir));
// Numbers by value, not as text.
same("numbers up", sorted(["10", "9", "1,000", "2.5"], 1), [2.5, 9, 10, 1000]);
same("numbers down", sorted(["10", "9", "1,000", "2.5"], -1), [1000, 10, 9, 2.5]);
// Text a to z, numbers inside names in order.
same("text up", sorted(["Tin Ore", "copper ore", "Rank 10", "Rank 9"], 1), ["copper ore", "rank 9", "rank 10", "tin ore"]);
// "always" counts as more than any chance; empty cells stay last both ways.
same("mixed down", sorted(["5%", "", "always", "80%"], -1), ["always", 80, 5, null]);
same("mixed up", sorted(["5%", "", "always", "80%"], 1), [5, 80, "always", null]);

console.log(failed ? `${failed} failed` : "sortable: all checks passed");
process.exit(failed ? 1 : 0);
