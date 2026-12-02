// CompliSure sanctions screening: UN Security Council consolidated list, US OFAC SDN list and the South African FIC targeted financial sanctions list.
// Netlify Function. POST { names: ["Vendor SARL", "Owner One", ...] } with a Supabase bearer token.
// GET (no token) returns list status only, so you can check the lists are loading.

const UN_URLS = ["https://scsanctions.un.org/resources/xml/en/consolidated.xml"];
const FIC_URLS = ["https://tfs.fic.gov.za/Pages/TFSListDownload?fileType=xml"];
const OFAC_SDN_URLS = [
  "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV",
  "https://www.treasury.gov/ofac/downloads/sdn.csv",
];
const OFAC_ALT_URLS = [
  "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV",
  "https://www.treasury.gov/ofac/downloads/alt.csv",
];
const MIN_UN = 300; // sanity floors: a list smaller than this means the download/parse failed
const MIN_OFAC = 5000;
const MIN_FIC = 300;
const CACHE_MS = 6 * 60 * 60 * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- name handling
const STOP = new Set(["mr","mrs","ms","dr","ir","mme","mlle","sarl","sa","sas","sasu","sprl","ltd","limited","pty","inc","llc","plc","gmbh","ag","bv","cc","co","company","corp","corporation","the","and","of","et","de","du","la","le","les","des","da","do","dos","van","von","al","el","group","groupe","holding","holdings","international","services","service","enterprises","enterprise","trading","general"]);
function norm(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
function tokens(name) {
  const all = norm(name).split(" ").filter(Boolean);
  const sig = all.filter((t) => t.length > 1 && !STOP.has(t));
  return sig.length ? sig : all.filter((t) => t.length > 1);
}
function lev1(a, b) { // true when edit distance <= 1
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
const tokEq = (q, e) => q === e || (q.length >= 5 && e.length >= 5 && lev1(q, e));

function matchOne(qTokens, entry) {
  const E = entry.t;
  let mq = 0;
  for (const q of qTokens) if (E.some((e) => tokEq(q, e))) mq++;
  if (qTokens.length === 1) {
    if (E.length === 1 && qTokens[0].length >= 5 && tokEq(qTokens[0], E[0])) return 1;
    return 0;
  }
  if (mq < 2 || mq < qTokens.length) return 0;
  let me = 0;
  for (const e of E) if (qTokens.some((q) => tokEq(q, e))) me++;
  const covE = me / E.length;
  if (covE < 0.5) return 0;
  return (1 + covE) / 2;
}

// ---------- parsing
function csvLine(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
const clean = (x) => { const t = (x || "").trim(); return t === "-0-" ? "" : t; };
const decode = (s) => s.replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).trim();
const tag = (block, name) => { const m = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? decode(m[1]) : ""; };
const tagAll = (block, name) => [...block.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => decode(m[1])).filter(Boolean);

// Date of birth and nationality from a UN <INDIVIDUAL> block
function unInfo(b) {
  const dobs = [...b.matchAll(/<INDIVIDUAL_DATE_OF_BIRTH>([\s\S]*?)<\/INDIVIDUAL_DATE_OF_BIRTH>/g)].map((m) => {
    const d = tag(m[1], "DATE"), y = tag(m[1], "YEAR"), f = tag(m[1], "FROM_YEAR"), t = tag(m[1], "TO_YEAR");
    return d || y || (f && t ? `${f}-${t}` : f || t);
  }).filter(Boolean);
  const nats = [...b.matchAll(/<NATIONALITY>([\s\S]*?)<\/NATIONALITY>/g)].map((m) => tag(m[1], "VALUE")).filter(Boolean);
  return [dobs.length && `born ${[...new Set(dobs)].slice(0, 3).join(" / ")}`, nats.length && [...new Set(nats)].slice(0, 2).join(", ")].filter(Boolean).join(", ");
}
export function parseUN(xml, srcLabel = "UN") {
  const entries = []; let records = 0;
  const dateGenerated = (xml.match(/dateGenerated="([^"]+)"/) || [])[1] || "";
  for (const kind of ["INDIVIDUAL", "ENTITY"]) {
    for (const m of xml.matchAll(new RegExp(`<${kind}>([\\s\\S]*?)</${kind}>`, "g"))) {
      const b = m[1]; records++;
      const name = ["FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME"].map((n) => tag(b, n)).filter(Boolean).join(" ");
      const ref = tag(b, "REFERENCE_NUMBER") || tag(b, "DATAID");
      const program = tag(b, "UN_LIST_TYPE");
      const base = { src: srcLabel, id: ref, type: kind === "ENTITY" ? "Entity" : "Individual", program, name, info: unInfo(b) };
      if (name) entries.push({ ...base, t: tokens(name), alias: false });
      for (const a of tagAll(b, "ALIAS_NAME")) entries.push({ ...base, matched: a, t: tokens(a), alias: true });
    }
  }
  return { entries: entries.filter((e) => e.t.length), records, dateGenerated };
}
// South African FIC list: <Table> = individuals, <Table1> = entities
const stripQuality = (a) => a.replace(/^\s*(good|low|strong|weak|a\.k\.a\.?|f\.k\.a\.?)\s*,\s*/i, "").trim();
export function parseFIC(xml) {
  const entries = []; let records = 0;
  for (const [block, kind] of [["Table", "Individual"], ["Table1", "Entity"]]) {
    for (const m of xml.matchAll(new RegExp(`<${block}>([\\s\\S]*?)</${block}>`, "g"))) {
      const b = m[1];
      const name = kind === "Individual" ? tag(b, "FullName") : tag(b, "FirstName") || tag(b, "FullName");
      if (!name) continue;
      records++;
      const info = kind === "Individual" ? [tag(b, "IndividualDateOfBirth") && `born ${tag(b, "IndividualDateOfBirth")}`, tag(b, "Nationality")].filter(Boolean).join(", ") : "";
      const base = { src: "FIC", id: tag(b, "ReferenceNumber"), type: kind, program: "", name, info };
      entries.push({ ...base, t: tokens(name), alias: false });
      for (const a of tagAll(b, kind === "Individual" ? "IndividualAlias" : "EntityAlias")) {
        const alias = stripQuality(a);
        if (alias) entries.push({ ...base, matched: alias, t: tokens(alias), alias: true });
      }
    }
  }
  return { entries: entries.filter((e) => e.t.length), records };
}
// OFAC remarks look like: "DOB 17 Jul 1964; POB Pyongyang, Korea, North; nationality Korea, North; Gender Male"
function ofacInfo(remarks) {
  const get = (re) => [...remarks.matchAll(re)].map((m) => m[1].trim()).filter(Boolean);
  const dobs = get(/\bDOB ([^;]+)/gi), nats = get(/\b(?:nationality|citizen) ([^;]+)/gi);
  return [dobs.length && `born ${[...new Set(dobs)].slice(0, 3).join(" / ")}`, nats.length && [...new Set(nats)].slice(0, 2).join(", ")].filter(Boolean).join(", ");
}
export function parseOFAC(sdnCsv, altCsv) {
  const entries = []; const byId = new Map(); let records = 0;
  for (const line of sdnCsv.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = csvLine(line); const id = clean(c[0]); const name = clean(c[1]);
    if (!id || !name) continue;
    records++;
    const e = { src: "OFAC", id, type: clean(c[2]) || "Entity", program: clean(c[3]), name, info: ofacInfo(clean(c[11])) };
    byId.set(id, e);
    entries.push({ ...e, t: tokens(name), alias: false });
  }
  for (const line of altCsv.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = csvLine(line); const id = clean(c[0]); const alt = clean(c[3]);
    const base = byId.get(id);
    if (base && alt) entries.push({ ...base, matched: alt, t: tokens(alt), alias: true });
  }
  return { entries: entries.filter((e) => e.t.length), records };
}

// ---------- list loading (cached while the function instance stays warm)
let cache = null;
const FIC_POST = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" };
async function getText(urls, opts = {}) {
  let lastErr = "";
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(9000), ...opts, headers: { "User-Agent": "CompliSure/1.0", ...(opts.headers || {}) } });
      if (r.ok) return await r.text();
      lastErr = `${u} -> HTTP ${r.status}`;
    } catch (e) { lastErr = `${u} -> ${e.message}`; }
  }
  throw new Error(lastErr);
}
export async function loadLists() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const [un, sdn, alt, fic] = await Promise.allSettled([getText(UN_URLS), getText(OFAC_SDN_URLS), getText(OFAC_ALT_URLS), getText(FIC_URLS, FIC_POST)]);
  const status = { UN: { ok: false }, OFAC: { ok: false }, FIC: { ok: false } };
  let entries = [];
  if (un.status === "fulfilled") {
    const p = parseUN(un.value);
    if (p.records >= MIN_UN) { status.UN = { ok: true, records: p.records, listDate: p.dateGenerated }; entries = entries.concat(p.entries); }
    else status.UN = { ok: false, error: `Only ${p.records} records parsed` };
  } else status.UN = { ok: false, error: un.reason.message };
  if (sdn.status === "fulfilled" && alt.status === "fulfilled") {
    const p = parseOFAC(sdn.value, alt.value);
    if (p.records >= MIN_OFAC) { status.OFAC = { ok: true, records: p.records }; entries = entries.concat(p.entries); }
    else status.OFAC = { ok: false, error: `Only ${p.records} records parsed` };
  } else status.OFAC = { ok: false, error: (sdn.reason || alt.reason).message };
  if (fic.status === "fulfilled") {
    const p = parseFIC(fic.value);
    if (p.records >= MIN_FIC) { status.FIC = { ok: true, records: p.records }; entries = entries.concat(p.entries); }
    else status.FIC = { ok: false, error: `Only ${p.records} records parsed (file format not recognised)` };
  } else status.FIC = { ok: false, error: fic.reason.message };
  const result = { at: Date.now(), fetchedAt: new Date().toISOString(), status, entries };
  if (status.UN.ok && status.OFAC.ok) cache = result; // FIC is reported separately if it fails
  return result;
}

export function screenNames(names, entries) {
  return names.map((name) => {
    const q = tokens(name);
    const seen = new Map();
    if (q.length) {
      for (const e of entries) {
        const score = matchOne(q, e);
        if (!score) continue;
        const key = e.src + e.id;
        const hit = { list: e.src, id: e.id, name: e.name, type: e.type, program: e.program, info: e.info || "", matchedOn: e.alias ? e.matched : null, score: Math.round(score * 100) };
        if (!seen.has(key) || seen.get(key).score < hit.score) seen.set(key, hit);
      }
    }
    const hits = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 5);
    return { name, hits };
  });
}

// ---------- auth
async function verifyUser(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  let url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  let key = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    try {
      const iss = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).iss || "";
      const host = new URL(iss).hostname;
      if (!host.endsWith(".supabase.co")) return false;
      url = `https://${host}`;
      key = req.headers.get("apikey");
    } catch { return false; }
  }
  if (!url || !key) return false;
  const r = await fetch(`${url.replace(/\/$/, "")}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
  return r.ok;
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method === "GET") {
      if (new URL(req.url).searchParams.get("debug") === "fic") {
        const r = await fetch(FIC_URLS[0], { signal: AbortSignal.timeout(9000), ...FIC_POST, headers: { "User-Agent": "CompliSure/1.0", ...FIC_POST.headers } });
        const t = await r.text();
        const tags = {};
        for (const m of t.matchAll(/<([A-Za-z_][\w.-]*)[\s>]/g)) tags[m[1]] = (tags[m[1]] || 0) + 1;
        const top = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 25);
        return json({ status: r.status, contentType: r.headers.get("content-type"), length: t.length, start: t.slice(0, 1200), commonTags: top });
      }
      const L = await loadLists();
      return json({ service: "CompliSure sanctions screening", fetchedAt: L.fetchedAt, lists: L.status });
    }
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!(await verifyUser(req))) return json({ error: "Not signed in" }, 401);
    const body = await req.json().catch(() => ({}));
    const names = [...new Set((body.names || []).map((n) => String(n).trim()).filter(Boolean))].slice(0, 15);
    if (!names.length) return json({ error: "No names to screen" }, 400);
    const L = await loadLists();
    const complete = L.status.UN.ok && L.status.OFAC.ok;
    const results = complete ? screenNames(names, L.entries) : [];
    const checked = Object.entries(L.status).filter(([, v]) => v.ok).map(([k]) => k);
    return json({ complete, checked, lists: L.status, fetchedAt: L.fetchedAt, results });
  } catch (e) {
    return json({ error: e.message || "Screening failed" }, 500);
  }
};
