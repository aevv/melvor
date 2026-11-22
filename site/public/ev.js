// Counts page views and a few things done on a page (site/src/stats.js has what is kept).
// First-party, no cookies, nothing stored in the browser. Loaded by the site header.
//   ev("combat:sim")   from a page's own script; each name is sent once per page load
(() => {
  if (location.pathname.startsWith("/admin")) return;
  const sent = new Set();
  window.ev = (name) => {
    try {
      if (sent.has(name)) return;
      sent.add(name);
      const body = new URLSearchParams({ n: name, p: location.pathname, r: name === "view" ? document.referrer : "" });
      // Some browsers and privacy settings switch sendBeacon off: fetch does the same job.
      if (!navigator.sendBeacon?.("/api/ev", body)) fetch("/api/ev", { method: "POST", body, keepalive: true }).catch(() => {});
    } catch {}
  };
  window.ev("view");
})();
