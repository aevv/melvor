// Instant search for db.melvor.aevv.net: results under the search box as you type.
// Without JS the box still submits to /search?q=….
(() => {
  const form = document.querySelector("form.search");
  if (!form) return;
  const input = form.querySelector("input[name=q]");
  const list = form.querySelector(".search-results");
  const api = input.dataset.api;
  // The index page asks for the box to be focused. Browsers skip `autofocus` in some cases
  // (coming back to the page, a restored tab), so do it here too.
  const focusBox = () => { if (input.autofocus && document.activeElement !== input) input.focus({ preventScroll: true }); };
  focusBox();
  addEventListener("pageshow", focusBox);
  let timer = 0;
  let seq = 0;
  let active = -1;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function render(results, q) {
    active = -1;
    if (!q) {
      list.hidden = true;
      return;
    }
    list.innerHTML = results.length
      ? results
          .slice(0, 12)
          .map(
            (r) => `<li><a href="${esc(r.href)}">${r.icon ? `<img src="${esc(r.icon)}" alt="" width="20" height="20">` : `<span class="noicon"></span>`}<span class="name">${esc(r.name)}</span><span class="type">${esc(r.type)}</span>${
              r.flags?.includes("demo-locked") ? `<span class="badge flag-demo-locked">demo locked</span>` : ""
            }</a></li>`,
          )
          .join("") +
        (results.length > 12 ? `<li class="more"><a href="${esc(form.action)}?q=${encodeURIComponent(q)}">all results →</a></li>` : "")
      : `<li class="empty">nothing matches</li>`;
    list.hidden = false;
  }

  async function run() {
    const q = input.value.trim();
    const mine = ++seq;
    if (!q) return render([], "");
    try {
      const res = await fetch(`${api}?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (mine === seq) render(data.results, q);
      window.ev?.("db:search"); // public/ev.js
    } catch {
      // Offline or a bad response: the form still submits normally.
    }
  }

  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 120);
  });

  input.addEventListener("keydown", (e) => {
    const links = [...list.querySelectorAll("a")];
    if (list.hidden || !links.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
      links.forEach((a, i) => a.classList.toggle("active", i === active));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      location.href = links[active].href;
    } else if (e.key === "Escape") {
      list.hidden = true;
    }
  });

  document.addEventListener("click", (e) => {
    if (!form.contains(e.target)) list.hidden = true;
  });
  input.addEventListener("focus", () => {
    if (list.innerHTML && input.value.trim()) list.hidden = false;
  });
})();
