// An author's own page on the mod registry: what they have published and where each
// release stands.
//   GET /me   signed in (the browser's cookie, auth.js): every release of theirs, newest
//             first, with its state, the reviewer's note and its direct link.
//             Not signed in: a link to sign in with GitHub.
// It only reads. Publishing is the command line's (`umitoo publish`), and a release is
// never changed or deleted from here. What the automatic review found is not shown: it
// is the reviewer's working notes, and would tell someone hiding something what was seen.
import { authorOfCookie } from "./auth.js";
import { bytesText, day, esc, page } from "./html.js";
import { HOST_ID } from "./manifest.js";

const STATES = {
  queued: "waiting for review", approved: "reviewed", rejected: "not approved", blocked: "taken down",
};
const MAX_ROWS = 500;

export async function mePage(request, env) {
  const author = await authorOfCookie(request, env);
  if (!author) {
    return page("your mods", `
      <h1>your mods</h1>
      <p class="lede">see what you've published and where each release is in review</p>
      <p><a href="/login">sign in with GitHub</a></p>
      <p class="muted small">only your account's name is read, nothing else. publishing is done with <code>umitoo publish</code></p>`);
  }
  const found = await env.DB.prepare(
    "SELECT mod_id, version, code, state, name, size, created_at, downloads, note FROM mod_releases WHERE author_id = ? ORDER BY created_at DESC, mod_id LIMIT ?",
  ).bind(author.id, MAX_ROWS).all();
  const rows = found.results.map((r) => {
    const badge = `<span class="badge${r.state === "blocked" ? " flag-demo-locked" : ""}">${STATES[r.state] ?? esc(r.state)}</span>`;
    const title = r.state === "blocked" ? esc(r.name) : `<a href="/r/${r.code}">${esc(r.name)}</a>`;
    const listed = r.state === "approved" && r.mod_id !== HOST_ID ? ` · <a href="/m/${r.mod_id}">listed</a>` : "";
    return `<li>${title} <span class="muted small"><code>${esc(r.mod_id)}</code> ${esc(r.version)}</span> ${badge}
      <br><span class="muted small">sent ${day(r.created_at)} · ${bytesText(r.size)} · ${r.downloads} download${r.downloads === 1 ? "" : "s"}${listed}</span>
      ${r.note ? `<br><span class="small">reviewer's note: ${esc(r.note)}</span>` : ""}</li>`;
  });
  const body = `
    <h1>your mods</h1>
    <p class="muted small">signed in as ${esc(author.login)}</p>
    ${rows.length
      ? `<ul class="type-list mod-list">${rows.join("")}</ul>`
      : `<p class="note">nothing published yet - <code>umitoo publish</code> sends a mod in</p>`}
    <p class="muted small">a release waiting for review already installs from its link, as unreviewed. once reviewed it's on <a href="/">the list</a></p>
    <form method="post" action="/logout"><button>sign out</button></form>
    <script>if (location.search === "?in") addEventListener("load", () => window.ev?.("mods:signin"))</script>`;
  return page("your mods", body);
}
