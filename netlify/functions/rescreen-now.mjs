// Manual check. Preview (changes nothing):  /.netlify/functions/rescreen-now?key=YOUR_RESCREEN_KEY
// Apply for real:                           /.netlify/functions/rescreen-now?key=YOUR_RESCREEN_KEY&apply=1
// Disabled unless the RESCREEN_KEY environment variable is set. Remove that variable when you are done testing.
import { loadLists, screenNames } from "./screen.mjs";
import { runRescreen, supabaseDb } from "../lib/rescreen-core.mjs";

const j = (o, s = 200) => new Response(JSON.stringify(o, null, 2), { status: s, headers: { "Content-Type": "application/json" } });

export default async (req) => {
  const secret = process.env.RESCREEN_KEY;
  const u = new URL(req.url);
  if (!secret || u.searchParams.get("key") !== secret) return new Response("Not found", { status: 404 });
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return j({ error: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set in Netlify" }, 500);
  try {
    return j(await runRescreen({ db: supabaseDb(url, key), loadLists, screenNames, apply: u.searchParams.get("apply") === "1" }));
  } catch (e) { return j({ error: e.message }, 500); }
};
