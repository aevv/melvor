// Copies the live player counts (presence_now, presence_hourly) from the production D1
// database into the local one, so `wrangler dev` has history for /live/trends to draw.
// Usage: node tools/pull-presence.mjs
// Reads production, writes only the local database (its two presence tables are replaced).
// Needs wrangler to be logged in and the database's id (tools/wrangler-remote.sh). The poller's session (presence_state) is not copied.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const site = new URL("../site/", import.meta.url).pathname;
const run = (program, ...args) => execFileSync(program, ["d1", "execute", "melvor-db", ...args], { cwd: site, maxBuffer: 1 << 30, encoding: "utf8" });
const wrangler = (...args) => run("wrangler", ...args);
// production's database id is not in wrangler.jsonc: wrangler-remote.sh adds it
const remote = (sql) => JSON.parse(run(new URL("wrangler-remote.sh", import.meta.url).pathname, "--remote", "--json", "--command", sql))[0].results;
const quote = (v) => (typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);

const tables = {
  presence_now: ["label", "entity", "type", "id", "count", "checked_at", "first_at"],
  presence_hourly: ["hour", "label", "total", "samples", "peak"],
};
const sql = [];
for (const [table, cols] of Object.entries(tables)) {
  const rows = remote(`SELECT ${cols.join(", ")} FROM ${table}`);
  console.log(`${table}: ${rows.length} rows`);
  sql.push(`DELETE FROM ${table};`);
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows.slice(i, i + 500).map((r) => `(${cols.map((c) => quote(r[c])).join(", ")})`);
    sql.push(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ${values.join(", ")};`);
  }
}
const dir = mkdtempSync(join(tmpdir(), "pull-presence-"));
const file = join(dir, "presence.sql");
writeFileSync(file, sql.join("\n"));
wrangler("--local", "--file", file);
rmSync(dir, { recursive: true });
console.log("copied into the local database");
