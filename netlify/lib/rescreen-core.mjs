// Automatic sanctions re-screening of every vendor (all organisations). Used by the weekly scheduled
// function and by the preview endpoint. Needs SUPABASE_SERVICE_ROLE_KEY (server only, never in the app).

const STALE_DAYS = 28;      // re-screen vendors not screened for this long (or never)
const BUDGET_MS = 18000;    // scheduled functions are limited to ~30 s; stop early and continue next week
const MAX_VENDORS = 200;

export function ownerNames(text) {
  return (text || "")
    .split(/\r?\n|;/)
    .map((l) => l.replace(/\(?\d+([.,]\d+)?\s*%\)?/g, "").replace(/^\s*[-•*]+\s*/, "").replace(/[\s\-–—:,]+$/, "").trim())
    .filter((l) => l.length > 1);
}

export function decideStatus(prev, keys, prevKeys) {
  if (!keys) return prev === "match" ? "review" : "clear"; // a confirmed match that disappears is never cleared automatically
  if (prev === "match") return "match";
  if (prev === "clear" && keys === prevKeys) return "clear"; // same hits a person already cleared
  return "review";
}

export function supabaseDb(url, key) {
  const base = url.replace(/\/$/, "") + "/rest/v1";
  const h = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const fail = async (what, r) => { throw new Error(`${what} failed (${r.status}): ${(await r.text()).slice(0, 200)}`); };
  return {
    async list(cutoff, limit) {
      const q = `select=id,org_id,name,beneficial_owners,sanctions_status,sanctions_hits,aml_screened_at&or=(aml_screened_at.is.null,aml_screened_at.lt.${cutoff})&order=aml_screened_at.asc.nullsfirst&limit=${limit}`;
      const r = await fetch(`${base}/vendors?${q}`, { headers: h });
      if (!r.ok) await fail("Reading vendors", r);
      return r.json();
    },
    async update(id, patch) {
      const r = await fetch(`${base}/vendors?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", headers: { ...h, Prefer: "return=minimal" }, body: JSON.stringify(patch) });
      if (!r.ok) await fail("Updating vendor", r);
    },
    async audit(row) {
      const r = await fetch(`${base}/audit_log`, { method: "POST", headers: { ...h, Prefer: "return=minimal" }, body: JSON.stringify(row) });
      if (!r.ok) await fail("Writing audit log", r);
    },
  };
}

export async function runRescreen({ db, loadLists, screenNames, apply, now = new Date() }) {
  const started = Date.now();
  const L = await loadLists();
  const down = Object.entries(L.status).filter(([, s]) => !s.ok).map(([k, s]) => `${k}: ${s.error || "unavailable"}`);
  if (down.length) return { aborted: true, reason: `Sanctions lists not fully loaded (${down.join("; ")}). Nothing changed.`, lists: L.status };

  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - STALE_DAYS * 86400000).toISOString().slice(0, 10);
  const vendors = await db.list(cutoff, MAX_VENDORS);
  const report = [];
  let processed = 0;
  for (const v of vendors) {
    if (Date.now() - started > BUDGET_MS) break;
    if (!(v.name || "").trim()) continue;
    const names = [v.name, ...ownerNames(v.beneficial_owners)];
    const results = screenNames(names, L.entries);
    const hitKeys = [...new Set(results.flatMap((r) => r.hits.map((h) => `${h.list}:${h.id}`)))].sort();
    const keys = hitKeys.join("|");
    const prev = v.sanctions_status || "not_screened";
    const status = decideStatus(prev, keys, v.sanctions_hits || "");
    report.push({ vendor: v.name, names: names.length, hits: hitKeys.length, from: prev, to: status });
    if (apply) {
      await db.update(v.id, { sanctions_status: status, sanctions_hits: keys, aml_screened_at: today });
      await db.audit({
        org_id: v.org_id,
        actor_email: "system (automatic re-screen)",
        action: "SANCTIONS_RESCREENED",
        details: `${v.name} — ${names.length} name(s) checked on UN + OFAC + FIC lists, ${hitKeys.length} possible match(es), status ${prev} -> ${status}`,
      });
    }
    processed++;
  }
  return { aborted: false, applied: !!apply, due: vendors.length, processed, remaining: Math.max(0, vendors.length - processed), report };
}
