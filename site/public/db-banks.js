// Bank layout pages on db.melvor.aevv.net (site/src/db/banks.js).
// - /banks/new: reads what's pasted, shows it and publishes it. A long string is decoded
//   here in the browser; nothing is sent until "publish". A cloud code is looked up
//   through the site (/api/banks/lookup) when that is switched on.
// - /banks/<id>: the copy button.
import { BankConfigError, decode, encode, isCloudCode } from "/bank-config.js";
import { displayName, esc, renderBank } from "/bank-view.js";

const copyButton = document.getElementById("bank-copy");
if (copyButton) {
  const box = document.getElementById("bank-string");
  box.addEventListener("focus", () => box.select());
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(box.value);
      window.ev?.("bank:copy"); // public/ev.js
    } catch {
      // No clipboard access (old browser, permissions): leave it selected to copy by hand.
      box.focus();
      box.select();
      copyButton.textContent = "press ctrl+c";
      return;
    }
    copyButton.textContent = "copied";
    setTimeout(() => (copyButton.textContent = "copy"), 2000);
    if (!copyButton.dataset.counted) {
      copyButton.dataset.counted = "1";
      fetch(`/api/banks/${copyButton.dataset.id}/copied`, { method: "POST" }).catch(() => {});
    }
  });
}

const root = document.getElementById("bank-new");
if (root) {
  const input = document.getElementById("bank-input");
  const status = document.getElementById("bank-status");
  const preview = document.getElementById("bank-preview");
  const actions = document.getElementById("bank-actions");
  const publish = document.getElementById("bank-publish");
  let current = null; // { config, code } of what's on screen
  let run = 0; // the latest read() wins
  let gameData = null;

  const say = (message) => {
    status.textContent = message ?? "";
    status.hidden = !message;
  };
  const clear = (message) => {
    current = null;
    preview.innerHTML = "";
    actions.hidden = true;
    say(message);
  };
  const loadData = () => (gameData ??= fetch("/api/banks/data").then((r) => (r.ok ? r.json() : Promise.reject(new Error("no data")))).catch((e) => ((gameData = null), Promise.reject(e))));

  async function fromCloud(code) {
    if (root.dataset.cloud !== "on") throw new BankConfigError("cloud codes don't work here yet - paste the long string instead (copy to clipboard in game)");
    const r = await fetch(`/api/banks/lookup?code=${encodeURIComponent(code)}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new BankConfigError(body.error ?? "can't look up cloud codes right now");
    return body.config;
  }

  async function read() {
    const mine = ++run;
    const text = input.value.trim();
    if (!text) return clear();
    try {
      const code = isCloudCode(text) ? text : null;
      if (code) say("looking it up");
      else if (text.length <= 6) return clear("not a bank configuration - copy the whole string from the game");
      const config = await decode(code ? await fromCloud(code) : text);
      const data = await loadData();
      if (mine !== run) return;
      current = { config, code };
      preview.innerHTML = `<h2>${esc(displayName(config))}</h2>${renderBank(config, data)}`;
      actions.hidden = false;
      publish.disabled = false;
      window.ev?.("bank:preview");
      say();
    } catch (e) {
      if (mine !== run) return;
      clear(e instanceof BankConfigError ? e.message : "something went wrong - try again");
    }
  }

  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(read, 300);
  });

  publish.addEventListener("click", async () => {
    if (!current) return;
    publish.disabled = true;
    say("publishing");
    try {
      const r = await fetch("/api/banks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: await encode(current.config), code: current.code ?? undefined }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || !body.url) throw new BankConfigError(body.error ?? "couldn't publish - try again");
      location.href = body.url;
    } catch (e) {
      publish.disabled = false;
      say(e instanceof BankConfigError ? e.message : "couldn't publish - try again");
    }
  });

  if (input.value.trim()) read();
}
