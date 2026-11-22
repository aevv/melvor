// Live player counts on database pages (db.melvor.aevv.net): fills the empty
// <p class="live"> slot on skill and action pages from /api/live, and shows the update
// time on /live in local time and runs its skill filter. See site/src/presence.js for where the counts come from.
(() => {
  const ago = document.querySelector("time[data-ago]");
  if (ago) {
    const mins = Math.max(0, Math.round((Date.now() - new Date(ago.dateTime)) / 60000));
    ago.textContent = mins < 1 ? "just now" : `${mins} min ago`;
  }
  // /live: show one skill's actions. The choice is kept in the URL (#Mining).
  const filter = document.getElementById("live-skill");
  if (filter) {
    const rows = [...document.querySelectorAll("table.live [data-skill]")].map((rank) => ({ rank, tr: rank.closest("tr"), bar: rank.closest("tr").querySelector(".bar") }));
    const apply = () => {
      const shown = rows.filter((r) => !(r.tr.hidden = !!filter.value && r.rank.dataset.skill !== filter.value));
      const max = Math.max(1, ...shown.map((r) => Number(r.bar.dataset.n)));
      shown.forEach((r, i) => {
        r.rank.textContent = i + 1;
        r.bar.style.width = `${Math.max(1, Math.round((r.bar.dataset.n / max) * 100))}%`;
      });
    };
    const fromHash = () => {
      const want = decodeURIComponent(location.hash.slice(1));
      filter.value = [...filter.options].some((o) => o.value === want) ? want : "";
      apply();
    };
    filter.addEventListener("change", () => {
      history.replaceState(null, "", filter.value ? `#${encodeURIComponent(filter.value)}` : location.pathname);
      apply();
    });
    addEventListener("hashchange", fromHash);
    filter.closest(".live-filter").hidden = false;
    fromHash();
  }
  const slot = document.querySelector("p.live");
  if (!slot) return;
  fetch("/api/live")
    .then((r) => (r.ok ? r.json() : null))
    .then((live) => {
      if (!live) return;
      const skill = slot.dataset.liveSkill;
      const n = skill
        ? Object.entries(live.counts).reduce((s, [label, c]) => (label.startsWith(`${skill}-`) ? s + c : s), 0)
        : (live.counts[slot.dataset.live] ?? 0);
      if (!n) return;
      const a = document.createElement("a");
      a.href = "/live";
      a.textContent = `${n.toLocaleString("en-GB")} ${n === 1 ? "player" : "players"}`;
      slot.append(a, ` training this right now`);
      slot.hidden = false;
    })
    .catch(() => {});
})();
