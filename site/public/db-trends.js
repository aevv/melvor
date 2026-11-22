// Player count trends (/live/trends on db.melvor.aevv.net): draws the graphs from
// /api/live/history, whose shape and meaning are described in site/src/db/trends.js.
// Hand-written SVG, no chart library. Times are shown in the visitor's time zone.
//
// One row of controls scopes everything under it: the time range and the skill are asked
// of the API (and kept in the URL: ?range=24h&skill=Mining), players or share only changes
// how the two stacked charts are drawn.
//
// Colours are the --series-* and --band-* variables in db.css (checked for colour-blind
// separation on the site's background; keep their order). Names come from the API, so
// they only ever go into the page as text.
(() => {
  const root = document.getElementById("trends");
  if (!root) return;

  const MAX_SERIES = 7; // series with their own colour; the rest are drawn together as "other"
  const SVG = "http://www.w3.org/2000/svg";
  const el = (tag, attrs = {}, ...kids) => {
    const node = tag === "svg" || attrs.svg ? document.createElementNS(SVG, tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "svg" || v === null || v === undefined || v === false) continue;
      if (k === "text") node.textContent = v;
      else node.setAttribute(k, v);
    }
    node.append(...kids.filter((k) => k !== null && k !== undefined));
    return node;
  };
  const s = (tag, attrs = {}, ...kids) => el(tag, { ...attrs, svg: true }, ...kids);
  const $ = (id) => document.getElementById(id);
  const num = (n) => Math.round(n).toLocaleString("en-GB");
  const pct = (share) => `${(share * 100).toFixed(1)}%`;
  const date = (hour) => new Date(hour * 3_600_000);
  const dayLabel = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }).toLowerCase();
  const timeLabel = (d) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const hourLabel = (hour) => `${date(hour).toLocaleDateString("en-GB", { weekday: "short" }).toLowerCase()} ${dayLabel(date(hour))} ${timeLabel(date(hour))}`;
  const rangeWords = (range) => range.replace(/^(\d+)h$/, "$1 hours").replace(/^(\d+)d$/, "$1 days");
  const objLink = (o) => {
    const kids = [o.icon ? el("img", { src: o.icon, alt: "", width: 20, height: 20, loading: "lazy" }) : null, o.name];
    return o.href ? el("a", { class: "obj", href: o.href }, ...kids) : el("span", {}, ...kids);
  };
  // Sorted by its column titles through /sortable.js. `foot` is a totals row, which stays put.
  const table = (head, rows, numeric = [], foot = null) => {
    const tr = (r) => el("tr", {}, ...r.map((c, i) => el("td", { class: numeric.includes(i) && "num" }, c)));
    return el(
      "div",
      { class: "scroll" },
      el(
        "table",
        { class: "data sortable" },
        el("thead", {}, el("tr", {}, ...head.map((h, i) => el("th", { class: numeric.includes(i) && "num", text: h })))),
        el("tbody", {}, ...rows.map(tr)),
        foot && el("tfoot", {}, tr(foot)),
      ),
    );
  };

  // Runs of consecutive hours that have a value: a line or area is drawn per run, so hours
  // without counts stay empty.
  const runs = (values) => {
    const out = [];
    let start = null;
    values.forEach((v, i) => {
      if (v !== null && start === null) start = i;
      if (start !== null && (v === null || i === values.length - 1)) {
        out.push([start, v === null ? i - 1 : i]);
        start = null;
      }
    });
    return out;
  };

  // A round axis maximum and its ticks.
  const axis = (max) => {
    const rough = Math.max(max, 1) / 4;
    const pow = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((st) => st >= rough);
    const ticks = [];
    for (let v = 0; v < max + step; v += step) ticks.push(v);
    const top = ticks[ticks.length - 1];
    const label = (v) => (top >= 10000 && v ? `${v / 1000}K` : num(v));
    return { top, ticks, label };
  };

  // --- stacked areas with a crosshair and readout.
  // chart: {from, ok, total, series: [{name, colour, values}]} with series[0] at the bottom.
  // share: draw each hour as shares of its total (0 to 100%) instead of players.

  function stackedChart(box, chart, share, label) {
    box.observer?.disconnect();
    const n = chart.ok.length;
    const { series } = chart;
    const scale = (v, i) => (v === null ? null : share ? (chart.total[i] ? (v / chart.total[i]) * 100 : 0) : v);
    // tops[k][i]: the upper edge of series k at hour i.
    const tops = [];
    series.forEach((se, k) => tops.push(se.values.map((v, i) => (v === null ? null : scale(v, i) + (k ? tops[k - 1][i] : 0)))));
    const y = share ? { top: 100, ticks: [0, 25, 50, 75, 100], label: (v) => `${v}%` } : axis(Math.max(0, ...tops[tops.length - 1].filter((v) => v !== null)));

    const legend = el("ul", { class: "legend" }, ...series.map((se) => el("li", {}, el("span", { class: "swatch", style: `background:${se.colour}` }), se.name)));
    const plot = el("div", { class: "plot" });
    const tip = el("div", { class: "tip", hidden: true });
    plot.append(tip);
    box.replaceChildren(legend, plot);

    let hover = null;
    const draw = () => {
      const W = Math.max(320, plot.clientWidth);
      const H = 320;
      const m = { l: 44, r: 10, t: 8, b: 26 };
      const pw = W - m.l - m.r;
      const ph = H - m.t - m.b;
      const step = n > 1 ? pw / (n - 1) : 0;
      const px = (i) => m.l + (n > 1 ? i * step : pw / 2);
      const py = (v) => m.t + ph - (v / y.top) * ph;
      const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", tabindex: 0, "aria-label": `${label} over time, stacked. the same numbers are in the table below` });

      for (const v of y.ticks) {
        svg.append(s("line", { class: v ? "grid" : "base", x1: m.l, x2: W - m.r, y1: py(v), y2: py(v) }));
        svg.append(s("text", { class: "tick", x: m.l - 6, y: py(v) + 4, "text-anchor": "end", text: y.label(v) }));
      }
      // Time ticks: the tightest spacing that leaves room for the labels, on local clock hours.
      const every = [1, 3, 6, 12, 24, 48, 168].find((h) => (n / h) * 64 <= pw) ?? 336;
      for (let i = 0; i < n; i++) {
        const d = date(chart.from + i);
        const midnight = d.getHours() === 0;
        const days = Math.round((d - new Date(2026, 0, 5)) / 86_400_000); // from a Monday, so weekly ticks are Mondays
        if (every < 24 ? d.getHours() % every : !midnight || days % (every / 24)) continue;
        svg.append(s("line", { class: midnight ? "grid day" : "grid", x1: px(i), x2: px(i), y1: m.t, y2: m.t + ph }));
        svg.append(s("text", { class: "tick", x: Math.min(Math.max(px(i), m.l + 14), W - m.r - 14), y: H - 8, "text-anchor": "middle", text: midnight ? dayLabel(d) : timeLabel(d) }));
      }

      // Areas, top series first. The stroke is the background colour: it leaves a thin gap
      // between neighbours.
      const spans = runs(tops[0]);
      for (let k = series.length - 1; k >= 0; k--) {
        for (const [a, b] of spans) {
          const edge = a === b ? [[px(a) - 2, a], [px(a) + 2, a]] : Array.from({ length: b - a + 1 }, (_, j) => [px(a + j), a + j]);
          const upper = edge.map(([x, i]) => `${x.toFixed(1)},${py(tops[k][i]).toFixed(1)}`);
          const lower = edge.map(([x, i]) => `${x.toFixed(1)},${py(k ? tops[k - 1][i] : 0).toFixed(1)}`).reverse();
          svg.append(s("path", { class: "area", d: `M${upper.join("L")}L${lower.join("L")}Z`, style: `fill:${series[k].colour}` }));
        }
      }

      const cross = s("line", { class: "cross", y1: m.t, y2: m.t + ph, visibility: "hidden" });
      svg.append(cross);
      const setHover = (i) => {
        hover = i;
        if (i === null) {
          cross.setAttribute("visibility", "hidden");
          tip.hidden = true;
          return;
        }
        cross.setAttribute("x1", px(i));
        cross.setAttribute("x2", px(i));
        cross.setAttribute("visibility", "visible");
        // Players and share both, whichever the chart is drawn in.
        const row = (se) => {
          const v = se.values[i];
          const part = chart.total[i] ? pct(v / chart.total[i]) : "-";
          return el("li", {}, el("span", { class: "key", style: `background:${se.colour}` }), el("strong", { text: share ? part : num(v) }), ` ${se.name} `, el("span", { class: "muted", text: share ? num(v) : part }));
        };
        const rows = chart.ok[i] ? [el("li", { class: "all" }, el("strong", { text: num(chart.total[i]) }), " players"), ...series.map(row).reverse()] : [el("li", { text: "no counts" })];
        tip.replaceChildren(el("p", { text: hourLabel(chart.from + i) }), el("ul", {}, ...rows));
        tip.hidden = false;
        const left = px(i) + 12 + tip.offsetWidth > W ? px(i) - 12 - tip.offsetWidth : px(i) + 12;
        tip.style.left = `${Math.max(0, left)}px`;
      };
      const nearest = (e) => {
        const x = e.clientX - svg.getBoundingClientRect().left;
        return Math.min(n - 1, Math.max(0, Math.round(step ? (x - m.l) / step : 0)));
      };
      svg.addEventListener("pointermove", (e) => setHover(nearest(e)));
      svg.addEventListener("pointerdown", (e) => setHover(nearest(e)));
      svg.addEventListener("pointerleave", () => setHover(null));
      svg.addEventListener("blur", () => setHover(null));
      svg.addEventListener("keydown", (e) => {
        const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (e.key === "Escape") setHover(null);
        if (!move) return;
        e.preventDefault();
        setHover(Math.min(n - 1, Math.max(0, (hover ?? n - 1) + (hover === null ? 0 : move))));
      });
      plot.querySelector("svg")?.remove();
      plot.prepend(svg);
      if (hover !== null) setHover(Math.min(hover, n - 1));
    };
    draw();
    let width = plot.clientWidth;
    box.observer = new ResizeObserver(() => {
      if (plot.clientWidth === width) return;
      width = plot.clientWidth;
      draw();
    });
    box.observer.observe(plot);
  }

  // The table under a stacked chart: every row the chart draws (and the ones it folds into
  // "other"), with the same numbers.
  function seriesTable(box, chart, rows, first) {
    const known = (list) => list.filter((v) => v !== null);
    const avg = (list) => known(list).reduce((a, b) => a + b, 0) / Math.max(1, known(list).length);
    const last = chart.ok.lastIndexOf(true);
    const allAvg = avg(chart.total);
    const line = (name, values) => [name, num(values[last]), num(avg(values)), num(Math.max(...known(values))), allAvg ? pct(avg(values) / allAvg) : ""];
    box.replaceChildren(table([first, "last hour", "avg", "peak hour", "share"], rows.map((r) => line(r.cell, r.values)), [1, 2, 3, 4], line("all", chart.total).slice(0, 4).concat("")));
  }

  // Colours follow the thing, not its rank: once a skill or action has a colour it keeps it
  // while the page is open, whatever the range. Kept per scope (all skills, or one skill).
  const slots = new Map();
  function colours(scope, keys) {
    if (!slots.has(scope)) slots.set(scope, new Map());
    const taken = slots.get(scope);
    const used = new Set();
    const kept = keys.map((k) => {
      const slot = taken.get(k);
      if (!slot || used.has(slot)) return null;
      used.add(slot);
      return slot;
    });
    const free = Array.from({ length: MAX_SERIES }, (_, i) => i + 1).filter((slot) => !used.has(slot));
    return kept.map((slot, i) => {
      if (slot === null) taken.set(keys[i], (slot = free.shift()));
      return `var(--series-${slot})`;
    });
  }

  function mainChart(data, share) {
    const own = data.series.slice(0, MAX_SERIES);
    const folded = data.series.slice(MAX_SERIES);
    const others = folded.length + (data.rest?.count ?? 0);
    const paint = colours(data.skill?.id ?? "", own.map((se) => se.key));
    const series = own.map((se, i) => ({ name: se.name, colour: paint[i], values: se.players }));
    if (others) {
      const lists = [...folded.map((se) => se.players), ...(data.rest ? [data.rest.players] : [])];
      series.push({ name: `other (${others})`, colour: "var(--series-other)", values: data.ok.map((good, i) => (good ? lists.reduce((sum, list) => sum + list[i], 0) : null)) });
    }
    const what = data.skill ? `${data.skill.name.toLowerCase()} players by action` : "players by skill";
    root.querySelector("[data-main-title]").textContent = what;
    const chart = { from: data.from, ok: data.ok, total: data.total, series };
    stackedChart($("trends-main"), chart, share, what);
    const rows = data.series.map((se) => ({ cell: objLink(se), values: se.players }));
    if (data.rest) rows.push({ cell: `${data.rest.count} more`, values: data.rest.players });
    seriesTable($("trends-main-table"), chart, rows, data.skill ? "action" : "skill");
  }

  // One blue from dark (low levels) to light (high), in as many even steps as there are bands,
  // between the ends of the --band-* ramp in db.css.
  function bandColour(i, n) {
    const lo = [0x1c, 0x5c, 0xab], hi = [0xcd, 0xe2, 0xfb], t = n > 1 ? i / (n - 1) : 0;
    return `rgb(${lo.map((c, k) => Math.round(c + (hi[k] - c) * t)).join(", ")})`;
  }
  function levelsChart(data, share) {
    const section = root.querySelector("[data-levels]");
    section.hidden = !data.levels;
    if (!data.levels) return;
    const series = data.levels.map((band, i) => ({ name: `level ${band.name}`, colour: bandColour(i, data.levels.length), values: band.players }));
    // Its own total: the actions with a level, which leaves combat out.
    const total = data.ok.map((good, i) => (good ? series.reduce((sum, se) => sum + se.values[i], 0) : null));
    const chart = { from: data.from, ok: data.ok, total, series };
    stackedChart($("trends-levels"), chart, share, "players by the level their action needs");
    seriesTable($("trends-levels-table"), chart, series.map((se) => ({ cell: se.name, values: se.values })), "level");
  }

  // --- top actions, each with a small line of its hours in the range.

  function spark(values) {
    const W = 140;
    const H = 24;
    const known = values.filter((v) => v !== null);
    if (!known.length) return el("span", { class: "muted", text: "-" });
    const max = Math.max(...known, 1);
    const px = (i) => 4 + (i / Math.max(1, values.length - 1)) * (W - 8);
    const py = (v) => H - 4 - (v / max) * (H - 8);
    const svg = s("svg", { class: "spark", viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": `between ${num(Math.min(...known))} and ${num(max)} players` });
    for (const [a, b] of runs(values)) {
      const points = Array.from({ length: b - a + 1 }, (_, j) => `${px(a + j).toFixed(1)},${py(values[a + j]).toFixed(1)}`);
      svg.append(s("path", { d: a === b ? `M${points[0]}h0.01` : `M${points.join("L")}` }));
    }
    const end = values.length - 1;
    if (values[end] !== null) svg.append(s("circle", { cx: px(end), cy: py(values[end]), r: 3 }));
    return svg;
  }

  function topTable(box, data) {
    if (!data.top.length) {
      box.replaceChildren(el("p", { class: "note", text: "no live counts right now" }));
      return;
    }
    const rows = data.top.map((t, i) => {
      const known = t.series.filter((v) => v !== null);
      return [String(i + 1), objLink(t), t.skill, num(t.now), spark(t.series), known.length ? num(Math.min(...known)) : "", known.length ? num(Math.max(...known)) : ""];
    });
    box.replaceChildren(table(["#", "action", "skill", "now", `last ${rangeWords(data.range)}`, "low", "high"], rows, [0, 3, 5, 6]));
  }

  // --- movers: share of the players in scope, last few hours against the few before.

  function moversTables(box, note, data) {
    const mv = data.movers;
    if (!mv || !(mv.up.length + mv.down.length)) {
      note.textContent = mv ? "nothing moved much" : "not enough history yet";
      box.replaceChildren();
      return;
    }
    note.textContent = `share of ${data.skill ? `${data.skill.name.toLowerCase()} players` : "all players"}, last ${mv.hours} hours vs the ${mv.hours} before (ignores the range). under 20 players left out`;
    const rows = (list, up) =>
      list.map((m) => [
        objLink(m),
        m.skill,
        `${num(m.before)} -> ${num(m.after)}`,
        `${pct(m.shareBefore)} -> ${pct(m.shareAfter)}`,
        `${up ? "▲ +" : "▼ -"}${Math.abs((m.shareAfter - m.shareBefore) * 100).toFixed(1)}`,
      ]);
    const head = ["action", "skill", "players", "share", "change"];
    box.replaceChildren(
      el("h3", { text: "rising" }),
      mv.up.length ? table(head, rows(mv.up, true), [2, 3, 4]) : el("p", { class: "note", text: "nothing rising" }),
      el("h3", { text: "falling" }),
      mv.down.length ? table(head, rows(mv.down, false), [2, 3, 4]) : el("p", { class: "note", text: "nothing falling" }),
    );
  }

  // --- controls and loading.

  const status = root.querySelector("[data-status]");
  const filters = root.querySelector(".filters");
  const skillSelect = $("trends-skill");
  const params = new URLSearchParams(location.search);
  const state = { range: params.get("range") ?? root.dataset.range, skill: params.get("skill") ?? "", view: params.get("view") === "share" ? "share" : "players" };
  let data = null;
  if (!filters || !skillSelect) {
    // A shell from before the controls existed (an old copy of the page): say so rather than
    // sit on "loading".
    if (status) status.textContent = "page changed - reload";
    return;
  }

  const render = () => {
    const share = state.view === "share";
    mainChart(data, share);
    levelsChart(data, share);
    root.querySelector("[data-gaps]").hidden = data.ok.every(Boolean);
    topTable($("trends-top"), data);
    moversTables($("trends-movers"), root.querySelector("[data-movers-note]"), data);
  };
  const controls = () => {
    filters.querySelectorAll("button[data-range]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === state.range)));
    filters.querySelectorAll("button[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.view)));
    skillSelect.value = state.skill;
    const q = new URLSearchParams();
    if (state.range !== root.dataset.range) q.set("range", state.range);
    if (state.skill) q.set("skill", state.skill);
    if (state.view === "share") q.set("view", "share");
    history.replaceState(null, "", location.pathname + (q.size ? `?${q}` : ""));
  };

  let asked = 0;
  const load = () => {
    const mine = ++asked;
    // What's drawn stays, dimmed, until the new numbers arrive.
    root.classList.add("loading");
    const q = new URLSearchParams({ range: state.range });
    if (state.skill) q.set("skill", state.skill);
    fetch(`${root.dataset.api}?${q}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .then((got) => {
        if (mine !== asked) return;
        root.classList.remove("loading");
        if (!got.ok.some(Boolean)) {
          status.textContent = "no history yet";
          return;
        }
        data = got;
        // The API's answer is what's shown: an unknown range or skill falls back there.
        state.range = got.range;
        state.skill = got.skill?.id ?? "";
        skillSelect.replaceChildren(el("option", { value: "", text: "all skills" }), ...got.skills.map((sk) => el("option", { value: sk.id, text: sk.name.toLowerCase() })));
        status.hidden = true;
        filters.hidden = false;
        root.querySelectorAll("section:not([data-levels])").forEach((sec) => (sec.hidden = false));
        controls();
        render();
      })
      .catch(() => {
        if (mine !== asked) return;
        root.classList.remove("loading");
        status.hidden = false;
        status.textContent = "couldn't load - try again in a bit";
      });
  };

  filters.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.range && b.dataset.range !== state.range) {
      state.range = b.dataset.range;
      controls();
      load();
    } else if (b.dataset.view && b.dataset.view !== state.view) {
      state.view = b.dataset.view;
      controls();
      if (data) render();
    }
  });
  skillSelect.addEventListener("change", () => {
    state.skill = skillSelect.value;
    controls();
    load();
  });
  load();
})();
