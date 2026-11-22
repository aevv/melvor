// The shared luck card as an SVG (laid out on 1200x630, drawn at 800x420), which luck-card.js turns into a PNG. No imports,
// so tools/test-luck-share.mjs can check it in Node.
// card: { tone, title, odds, sub, who, foot } (cardWords() in public/luck/luck-save.js), plus
// `icon`: PNG bytes or null.
// The font is JetBrains Mono, where every character is 0.6 of the font size wide, so lines
// are wrapped by counting characters.
// The card is laid out on a 1200x630 canvas (LAYOUT) and drawn at two thirds of that (CARD),
// which is what the PNG and the page's og:image size are. To resize the image change CARD
// alone and keep the same shape.
export const CARD = { width: 800, height: 420 };
const LAYOUT = { width: 1200, height: 630 };
const PAD = 72;
const ADVANCE = 0.6;
const ASCENT = 0.8; // top of a line to its baseline, as a share of the font size
const COLOURS = { bg: "#15171d", line: "#3b4050", fg: "#c5c5c5", muted: "#9aa0aa", heading: "#f3f3f6", bad: "#f7768e", good: "#9ece6a" };

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function wrap(text, width, size, maxLines) {
  const max = Math.max(1, Math.floor(width / (size * ADVANCE)));
  const lines = [];
  let line = "";
  for (const word of String(text).split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && next.length > max) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  // A word longer than a line, or too many lines: cut with an ellipsis rather than overflow.
  return lines.slice(0, maxLines).map((l, i) => (l.length > max || (i === maxLines - 1 && lines.length > maxLines) ? `${l.slice(0, max - 1)}…` : l));
}

function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function cardSvg(card) {
  const { width: W, height: H } = LAYOUT;
  const out = [];
  // y is the top of the line, as on a canvas with textBaseline "top".
  const text = (s, x, y, size, fill, weight = 400) =>
    out.push(`<text x="${x}" y="${Math.round(y + size * ASCENT)}" font-family="JetBrains Mono" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(s)}</text>`);

  out.push(`<rect width="${W}" height="${H}" fill="${COLOURS.bg}"/>`);
  out.push(`<rect x="2" y="2" width="${W - 4}" height="${H - 4}" fill="none" stroke="${COLOURS.line}" stroke-width="4"/>`);
  // Whose save it is goes on top, when the name was ticked; without it the rest moves up.
  if (card.who) text(wrap(card.who, W - PAD * 2, 26, 1)[0], PAD, PAD - 16, 26, COLOURS.muted);

  let x = PAD, y = card.who ? 150 : 104;
  if (card.icon) {
    out.push(`<image x="${PAD}" y="${y}" width="112" height="112" href="data:image/png;base64,${base64(card.icon)}"/>`);
    x += 144;
  }
  const title = wrap(card.title, W - PAD - x, 48, 3);
  title.forEach((line, i) => text(line, x, y + i * 60, 48, COLOURS.heading, 700));
  y = Math.max(y + title.length * 60, y + (card.icon ? 112 : 0)) + 36;

  text(card.odds, PAD, y, 110, card.tone === "bad" ? COLOURS.bad : card.tone === "good" ? COLOURS.good : COLOURS.fg, 700);
  y += 128;
  wrap(card.sub, W - PAD * 2, 32, 2).forEach((line, i) => text(line, PAD, y + i * 42, 32, COLOURS.fg));
  text(wrap(card.foot, W - PAD * 2, 26, 1)[0] ?? "", PAD, H - PAD - 10, 26, COLOURS.muted);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD.width}" height="${CARD.height}" viewBox="0 0 ${W} ${H}">${out.join("")}</svg>`;
}
