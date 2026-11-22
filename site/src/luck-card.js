// Draws a shared luck card as a PNG, in the Worker: the SVG from luck-card-svg.js, rendered
// by resvg (vendor/, WebAssembly) with JetBrains Mono. Nothing a visitor sends is drawn
// except as text.
import { initWasm, Resvg } from "./vendor/resvg-wasm-2.6.2/index.mjs";
import wasm from "./vendor/resvg-wasm-2.6.2/index_bg.wasm";
import regular from "./vendor/jetbrains-mono/JetBrainsMono-Regular.ttf";
import bold from "./vendor/jetbrains-mono/JetBrainsMono-Bold.ttf";
import { cardSvg } from "./luck-card-svg.js";

let ready = null;

export async function cardPng(card) {
  ready ??= initWasm(wasm);
  await ready;
  const resvg = new Resvg(cardSvg(card), {
    font: { fontBuffers: [new Uint8Array(regular), new Uint8Array(bold)], loadSystemFonts: false, defaultFontFamily: "JetBrains Mono" },
  });
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}
