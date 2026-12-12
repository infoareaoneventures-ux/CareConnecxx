// Read-only check before a deploy that turns on live Stripe: `node scripts/check-stripe-live.mjs`
// Are .env (site) and functions/.env (server) both on LIVE keys, do the price ids charge what the site
// says ($ amounts from utils/pricing.ts), and are the two webhooks on? It only reads from Stripe and never
// prints a key, a secret or a full id. Exit code 1 = do not deploy.
import fs from "node:fs";

const parse = (file) => Object.fromEntries(
  fs.readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)
    .map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2")]),
);
const site = parse(".env");
const server = parse("functions/.env");
const pricing = fs.readFileSync("utils/pricing.ts", "utf8");
const cents = (name) => Math.round(Number(pricing.match(new RegExp(`export const ${name} = ([0-9.]+);`))[1]) * 100);

let failed = false;
const report = (ok, text) => { if (!ok) failed = true; console.log(`${ok ? "OK   " : "FAIL "} ${text}`); };

const key = server.STRIPE_SECRET_KEY || "";
report(/^(sk|rk)_live_/.test(key), "functions/.env STRIPE_SECRET_KEY is a live key");
report(/^pk_live_/.test(site.VITE_STRIPE_PUBLISHABLE_KEY || ""), ".env VITE_STRIPE_PUBLISHABLE_KEY is a live key");
for (const name of ["STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET"]) {
  report(/^whsec_/.test(server[name] || ""), `functions/.env ${name} is set (it must come from the LIVE webhook; this cannot be read back from Stripe)`);
}
report(!!site.VITE_STRIPE_PRICE_ID && site.VITE_STRIPE_PRICE_ID === server.STRIPE_PRICE_MONTHLY && server.STRIPE_PRICE_MONTHLY === server.STRIPE_MEMBERSHIP_PRICE_ID,
  "the family price id is the same in all three places (VITE_STRIPE_PRICE_ID, STRIPE_PRICE_MONTHLY, STRIPE_MEMBERSHIP_PRICE_ID)");

const get = async (path) => {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error?.code || `HTTP ${res.status}`); // never the message: it can quote part of the key
  return body;
};
const checkPrice = async (label, id, amount, interval) => {
  try {
    const p = await get(`prices/${encodeURIComponent(id || "missing")}`);
    const ok = p.active && p.unit_amount === amount && p.currency === "usd" && p.recurring?.interval === interval && p.recurring?.interval_count === 1;
    report(ok, `${label}: Stripe charges $${(p.unit_amount / 100).toFixed(2)} per ${p.recurring?.interval ?? "(one time)"}${p.active ? "" : " (archived)"}; the site says $${(amount / 100).toFixed(2)} per ${interval}`);
  } catch (err) { report(false, `${label}: Stripe could not find this price with this key (${err.message})`); }
};
await checkPrice("family membership", server.STRIPE_MEMBERSHIP_PRICE_ID, cents("CLIENT_MONTHLY_PRICE"), "month");
await checkPrice("care provider membership", server.STRIPE_CAREGIVER_ANNUAL, cents("CAREGIVER_ANNUAL_PRICE"), "year");

try {
  const hooks = (await get("webhook_endpoints?limit=100")).data;
  for (const fn of ["v1-stripeWebhook", "v1-stripeConnectWebhook"]) {
    const on = hooks.filter((h) => h.url.endsWith(`/${fn}`) && h.status === "enabled").length;
    report(on === 1, `webhook ${fn}: ${on} enabled (needs exactly 1)`);
  }
} catch (err) { report(false, `webhooks could not be read (${err.message})`); }

console.log(failed ? "\nNot ready: do not deploy with live Stripe yet." : "\nReady for live Stripe.");
process.exit(failed ? 1 : 0);
