// Scheduled: every Monday 03:00 UTC, re-screens vendors that have not been screened for 28 days.
import { loadLists, screenNames } from "./screen.mjs";
import { runRescreen, supabaseDb } from "../lib/rescreen-core.mjs";

export default async () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) { console.error("Re-screen skipped: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set"); return new Response("not configured"); }
  const out = await runRescreen({ db: supabaseDb(url, key), loadLists, screenNames, apply: true });
  console.log("Re-screen result:", JSON.stringify({ ...out, report: (out.report || []).length + " vendors" }));
  return new Response("done");
};

export const config = { schedule: "0 3 * * 1" };
