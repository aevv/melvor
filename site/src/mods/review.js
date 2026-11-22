// The automatic review of a mod's release: the Worker's half.
//
// Nothing is decompiled or read by a model here. When a release is uploaded (registry.js)
// or a reviewer asks again (../db/admin-mods.js), askForReview() starts the workflow
// mod-review.yml in a private repository (REVIEW_REPO); the reading is done there and is
// not part of this one. Its runner fetches the package from the review queue and
// posts what it found to POST /admin/mods/<id>/<version>/review, where readReview()
// checks it and saveReview() keeps it (table mod_reviews) and, on a high finding, takes
// the release's link down before a person has looked. A person can put it back (requeue).
//
// The runner gets into /admin/mods with a Cloudflare Access service token; admin.js lets
// that identity do nothing but read the queue and post a review.
//
// Settings: the secrets REVIEW_REPO ("owner/name", the repository with the workflow) and
// REVIEW_GITHUB_TOKEN (a fine-grained token with Actions: write on that repository
// and nothing else). Without both, nothing is started and releases wait for a person.
export const WORKFLOW = "mod-review.yml";
export const SEVERITIES = ["high", "medium", "low"];
export const VERDICTS = [...SEVERITIES, "clean", "failed"];
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const MAX_FINDINGS = 100;

// Starts a review of one release. true when GitHub took it.
export async function askForReview(env, { mod_id, version }) {
  const repo = String(env.REVIEW_REPO ?? ""), token = env.REVIEW_GITHUB_TOKEN;
  if (!token || !REPO.test(repo)) return false;
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "melvor-mods", "content-type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: { mod: mod_id, version } }),
    });
    console.log(JSON.stringify({ mods: "review asked", id: mod_id, version, status: r.status }));
    return r.status === 204;
  } catch (e) {
    console.log(JSON.stringify({ mods: "review not asked", id: mod_id, version, error: String(e) }));
    return false;
  }
}

const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);

// What the runner posted, checked and cut to size, or null. The verdict is worked out
// here from the findings, not taken from the post.
export function readReview(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.findings)) return null;
  const findings = [];
  for (const f of body.findings.slice(0, MAX_FINDINGS)) {
    if (!f || typeof f !== "object" || !SEVERITIES.includes(f.severity)) return null;
    findings.push({
      severity: f.severity, kind: clean(f.kind, 40), by: f.by === "pattern" || f.by === "script" ? f.by : "model",
      file: clean(f.file, 300), evidence: clean(f.evidence, 1000), text: clean(f.text, 2000),
    });
  }
  const failed = body.failed === true;
  const verdict = failed ? "failed" : SEVERITIES.find((s) => findings.some((f) => f.severity === s)) ?? "clean";
  const run = clean(body.run, 300);
  return { verdict, findings, summary: clean(body.summary, 4000), model: clean(body.model, 80), run: /^https:\/\/github\.com\/[^\s"'<>]+$/.test(run) ? run : "" };
}

// Keeps a review. A high finding takes down a release nobody has approved; one a person
// approved stays up, and the finding waits on its page.
export async function saveReview(env, row, review, now = Date.now()) {
  const nowS = Math.floor(now / 1000);
  const block = review.verdict === "high" && (row.state === "queued" || row.state === "rejected");
  await env.DB.prepare("INSERT OR REPLACE INTO mod_reviews (mod_id, version, created_at, verdict, summary, findings, model, run, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(row.mod_id, row.version, nowS, review.verdict, review.summary, JSON.stringify(review.findings), review.model, review.run, block ? 1 : 0).run();
  let blocked = false;
  if (block) {
    // only if it is still unapproved: a person may have acted while the review ran
    const done = await env.DB.prepare("UPDATE mod_releases SET state = 'blocked', note = ?, reviewed_at = ?, reviewed_by = ? WHERE mod_id = ? AND version = ? AND state IN ('queued', 'rejected')")
      .bind("the automatic review found something serious", nowS, "automatic review", row.mod_id, row.version).run();
    blocked = (done.meta?.changes ?? 0) > 0;
  }
  console.log(JSON.stringify({ mods: "review", id: row.mod_id, version: row.version, verdict: review.verdict, findings: review.findings.length, blocked }));
  return { verdict: review.verdict, blocked };
}

export const latestReview = async (env, id, version) =>
  (await env.DB.prepare("SELECT * FROM mod_reviews WHERE mod_id = ? AND version = ? ORDER BY created_at DESC LIMIT 1").bind(id, version).all()).results[0] ?? null;
