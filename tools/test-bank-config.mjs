// Checks for the bank configuration format (site/public/bank-config.js).
// Usage: node tools/test-bank-config.mjs [--game]
// --game also hands every string this module encodes to the game's own parser
// (tools/bank-gamecheck, which loads the installed game's assembly), and checks the game
// reads back the same configuration. Run it after a game update.
import { spawnSync } from "node:child_process";
import { BankConfigError, LIMITS, decode, encode, isCloudCode, localId, validate } from "../site/public/bank-config.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const rejects = async (name, f, pattern) => {
  try {
    await f();
    check(name, false, "accepted");
  } catch (e) {
    check(name, e instanceof BankConfigError && (!pattern || pattern.test(e.message)), e.message);
  }
};

// Written by the game's code (`dotnet run --project tools/bank-gamecheck -- make`).
const FIXTURE =
  "eJydkVFLwzAQgP+K3HMfpoJi3rY5IVC34YY+zD7cmlsNTZOSpOIo/e+Szs21myK+XMhx+e67Sw3PZJ00GtgggnvpSoXbKRYEDBa5VErq7OK1Ggyux+v2mIR4dRPi5A4iGFbeLIz1wLytaHcv0MuUeyrmClN6M0qQBbZB5SiCkA8PpM6W25KA3UYwQp0vce24ntm2dlVDjGtSwOARpQ59NhuppZfkgK2SJvouiE3m+gU1LDHjIjwn9W7sCB2xF2NEWvnQGSKYWyOq1Lu9ONeZJSFJh1TrGpqcwTxISwXmfcp+vGNMIDdJk+ym7ozXp45NWZIdoYXDOrgW9NH+C3edTX4Ju9ikOYkjW96DTo0tUMUmmHahlyfQvf+B2sqfgc4w/yfxF08/fCJUYUt/mP8HcNJ8Alsq9XU=";
const EXPECTED = {
  Version: 0,
  DisplayName: "Skilling <b>&é",
  AutoSort: true,
  AutomaticItemPlaceholder: false,
  ItemSortingType: 7,
  BankTabsInOrder: [
    { Label: "Main", Affinities: [] },
    {
      Label: "Logs",
      Affinities: [
        { TagId: "MelvorBase:Woodcutting", Products: true, Ingredients: false },
        { TagId: "MelvorBase:Firemaking", Products: false, Ingredients: true },
      ],
    },
  ],
  ItemsInOrder: [
    { Id: "MelvorBase:CopperBar", BankTabIndex: 0, IsPlaceholder: true, IsLocked: false },
    { Id: "MelvorBase:NormalLog", BankTabIndex: 1, IsPlaceholder: false, IsLocked: true },
    { Id: "MelvorBase:OakLog", BankTabIndex: 1, IsPlaceholder: false, IsLocked: false },
    { Id: "MelvorBase:NotARealItem", BankTabIndex: 0, IsPlaceholder: false, IsLocked: false },
  ],
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (o) => structuredClone(o);
const withChange = (f) => {
  const c = clone(EXPECTED);
  f(c);
  return c;
};

const fromGame = await decode(FIXTURE);
check("reads a string written by the game", same(fromGame, EXPECTED));
const ours = await encode(fromGame);
check("its own output reads back the same", same(await decode(ours), EXPECTED), `${ours.length} characters (the game's: ${FIXTURE.length})`);
check("whitespace in a pasted string is ignored", same(await decode(` ${FIXTURE.slice(0, 40)}\n${FIXTURE.slice(40)}\r\n`), EXPECTED));
check("field order is the game's whatever the input order", JSON.stringify(validate(Object.fromEntries(Object.entries(EXPECTED).reverse()))) === JSON.stringify(EXPECTED));
check("fields the game defaults may be left out", same(validate(withChange((c) => (c.ItemsInOrder = [{ Id: "MelvorBase:OakLog" }]))).ItemsInOrder, [{ Id: "MelvorBase:OakLog", BankTabIndex: 0, IsPlaceholder: false, IsLocked: false }]));
check("control and direction characters are removed from text", validate(withChange((c) => (c.DisplayName = "a\u0000b\u202ec\n"))).DisplayName === "abc");
check("cloud codes", isCloudCode("abC2x9") && !isCloudCode("abC2xl") && !isCloudCode("abC2x") && !isCloudCode("abC2x9a") && !isCloudCode("abC2x0"));
const iconTab = (v) => validate(withChange((c) => (c.BankTabsInOrder[0].IconItemId = v))).BankTabsInOrder[0];
check("a tab's icon item is kept", iconTab("MelvorBase:OakLog").IconItemId === "MelvorBase:OakLog");
check("a null icon item (the game writes one for every tab) is left out", !("IconItemId" in iconTab(null)) && !("IconItemId" in iconTab(undefined)));
check("local ids", localId("MelvorBase:OakLog") === "OakLog" && localId("Mod:OakLog") === null);

await rejects("rejects text that isn't base64", () => decode("not a config!"));
await rejects("rejects base64 that isn't zlib", () => decode(btoa("hello there, this is not compressed")));
await rejects("rejects a cut-off string", () => decode(FIXTURE.slice(0, FIXTURE.length - 24)));
const zlib = async (text) => btoa(String.fromCharCode(...new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer())));
await rejects("rejects compressed text that isn't JSON", async () => decode(await zlib("{nope")));
await rejects("rejects a string that inflates past the limit", async () => decode(await zlib(" ".repeat(LIMITS.json + 1))), /too big/);
await rejects("rejects an over-long string", () => decode("A".repeat(LIMITS.string + 4)), /too long/);
await rejects("rejects a missing top-level field", async () => validate(withChange((c) => delete c.AutoSort)));
await rejects("rejects an unknown field", async () => validate(withChange((c) => (c.Extra = 1))));
await rejects("rejects an unknown item field", async () => validate(withChange((c) => (c.ItemsInOrder[0].Quantity = 5))));
await rejects("rejects another version", async () => validate(withChange((c) => (c.Version = 1))), /newer version/);
await rejects("rejects a sorting type that doesn't exist", async () => validate(withChange((c) => (c.ItemSortingType = 8))));
await rejects("rejects a tab index past the last tab", async () => validate(withChange((c) => (c.ItemsInOrder[0].BankTabIndex = 2))));
await rejects("rejects a negative tab index", async () => validate(withChange((c) => (c.ItemsInOrder[0].BankTabIndex = -1))));
await rejects("rejects a fractional tab index", async () => validate(withChange((c) => (c.ItemsInOrder[0].BankTabIndex = 0.5))));
await rejects("rejects no tabs", async () => validate(withChange((c) => ((c.BankTabsInOrder = []), (c.ItemsInOrder = [])))));
await rejects("rejects a null label", async () => validate(withChange((c) => (c.BankTabsInOrder[0].Label = null))));
await rejects("rejects an id that isn't an id", async () => validate(withChange((c) => (c.ItemsInOrder[0].Id = "<script>"))));
await rejects("rejects an icon item that isn't an id", async () => validate(withChange((c) => (c.BankTabsInOrder[0].IconItemId = "<img>"))));
await rejects("rejects an id without a namespace", async () => validate(withChange((c) => (c.ItemsInOrder[0].Id = "OakLog"))));
await rejects("rejects a name longer than the game allows", async () => validate(withChange((c) => (c.DisplayName = "x".repeat(LIMITS.name + 1)))), /too long/);
await rejects("rejects a tab label longer than the game allows", async () => validate(withChange((c) => (c.BankTabsInOrder[0].Label = "x".repeat(LIMITS.label + 1)))), /too long/);
await rejects("rejects too many tabs", async () => validate(withChange((c) => (c.BankTabsInOrder = Array.from({ length: LIMITS.tabs + 1 }, () => ({ Label: "t" }))))));
await rejects("rejects too many items", async () => validate(withChange((c) => (c.ItemsInOrder = Array.from({ length: LIMITS.items + 1 }, () => ({ Id: "MelvorBase:OakLog" }))))));
await rejects("rejects a string where a flag belongs", async () => validate(withChange((c) => (c.AutoSort = "yes"))));
await rejects("rejects an array", async () => validate([]));

if (process.argv.includes("--game")) {
  // A large layout too: every limit at once would be 5,000 items.
  const big = withChange((c) => {
    c.BankTabsInOrder = Array.from({ length: 12 }, (_, i) => ({ Label: `Tab ${i + 1}`, Affinities: [] }));
    c.ItemsInOrder = Array.from({ length: 2000 }, (_, i) => ({ Id: `MelvorBase:Item${i}`, BankTabIndex: i % 12, IsPlaceholder: i % 3 === 0, IsLocked: i % 5 === 0 }));
  });
  const cases = [EXPECTED, big, withChange((c) => (c.DisplayName = "日本語 ✓ \"quotes\" \\")), withChange((c) => (c.BankTabsInOrder[0].IconItemId = "MelvorBase:OakLog"))].map((c) => validate(c));
  const strings = await Promise.all(cases.map(encode));
  const run = spawnSync("mise", ["exec", "--", "dotnet", "run", "--project", "tools/bank-gamecheck", "--", "check"], { input: strings.join("\n") + "\n", encoding: "utf8" });
  const lines = run.stdout.trim().split("\n");
  check("the game's parser ran", run.status === 0 && lines.length === cases.length, run.stderr.trim().split("\n").pop());
  cases.forEach((c, i) => check(`the game reads back case ${i + 1} unchanged`, lines[i]?.startsWith("ok ") && same(validate(JSON.parse(lines[i].slice(3))), c)));
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
