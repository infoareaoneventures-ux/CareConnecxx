/**
 * Per-caregiver Open Graph metadata for shared profile links.
 *
 * Evia texts caregiver profile links to families (matching gallery) and to
 * caregivers (your-profile-is-live). Linq renders each link as a rich preview
 * card on iMessage/RCS — but the preview content comes from the OG tags at the
 * URL, and the SPA's static index.html only carries the generic marketing tags.
 * This function is the hosting-rewrite target for /p/{caregiverId}: it serves
 * the REAL built index.html (fetched from hosting, cached in memory) with the
 * OG/twitter/title tags swapped for that caregiver's name, photo, rate, and
 * city — so the texted card shows a face and a name instead of the site logo.
 * Human visitors get the identical SPA payload (App.tsx routes /p/:id to
 * PublicCaregiverProfile), crawlers get the caregiver-specific tags.
 *
 * Only fields the public profile page already renders are exposed (name,
 * photo, city/state, rate, specialties) and the same profileVisibility gate
 * applies — a hidden/missing caregiver serves the untouched index.html.
 */
import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { getAppUrl } from "./config/appUrl";
import { fetchWithTimeout } from "./utils/httpTimeout";
import { isCaregiverClearedForFamilies } from "./utils/caregiverEligibility";

if (!admin.apps.length) {
  admin.initializeApp();
}
const db = admin.firestore();

const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface ProfileMeta {
  title:       string;
  description: string;
  image:       string;
  url:         string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Replace the content attribute of a <meta property|name="key" ...> tag,
// tolerant of attribute order and self-closing style. Missing tags are
// appended just before </head> so a future index.html that drops a tag
// still gets the caregiver metadata.
function setMetaTag(
  html: string,
  attr: "property" | "name",
  key: string,
  value: string
): string {
  // Replacer FUNCTIONS, not replacement strings — values like "$28/hr" would
  // otherwise be mangled by String.replace's $-pattern expansion ($2 → group 2).
  const escaped = escapeHtml(value);
  const tagRe = new RegExp(
    `(<meta\\s+[^>]*${attr}="${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*content=")[^"]*(")`,
    "i"
  );
  if (tagRe.test(html)) return html.replace(tagRe, (_m, p1, p2) => `${p1}${escaped}${p2}`);
  // content= before property= variant
  const tagRe2 = new RegExp(
    `(<meta\\s+content=")[^"]*("\\s+[^>]*${attr}="${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}")`,
    "i"
  );
  if (tagRe2.test(html)) return html.replace(tagRe2, (_m, p1, p2) => `${p1}${escaped}${p2}`);
  return html.replace(
    /<\/head>/i,
    `  <meta ${attr}="${key}" content="${escaped}" />\n  </head>`
  );
}

/**
 * Pure tag-swap — exported for unit tests.
 *
 * Public search fix (2027-01-02): a texted link is a preview card, never a search result. The page
 * is marked noindex, and anything the neutral shell must not carry — the home page's canonical and
 * JSON-LD — is stripped in case an older template is ever served. og:type is "profile" for a person
 * and "website" for the upload / consent cards.
 */
export function injectProfileMeta(html: string, meta: ProfileMeta, ogType: "profile" | "website" = "profile"): string {
  let out = html.replace(
    /<title>[\s\S]*?<\/title>/i,
    () => `<title>${escapeHtml(meta.title)}</title>`
  );
  out = out.replace(/\s*<link\s+rel="canonical"[^>]*>/gi, "");
  out = out.replace(/\s*<script\s+type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi, "");
  out = setMetaTag(out, "name", "robots", "noindex, follow");
  out = setMetaTag(out, "property", "og:title",       meta.title);
  out = setMetaTag(out, "property", "og:description", meta.description);
  out = setMetaTag(out, "property", "og:image",       meta.image);
  out = setMetaTag(out, "property", "og:url",         meta.url);
  out = setMetaTag(out, "property", "og:type",        ogType);
  out = setMetaTag(out, "name", "twitter:title",       meta.title);
  out = setMetaTag(out, "name", "twitter:description", meta.description);
  out = setMetaTag(out, "name", "twitter:image",       meta.image);
  // Shared profile links shouldn't inherit the homepage's SEO description.
  out = setMetaTag(out, "name", "description", meta.description);
  return out;
}

/** Build the caregiver-specific meta from a caregivers/{id} doc. Exported for tests. */
export function buildProfileMeta(
  id: string,
  cg: Record<string, unknown>
): ProfileMeta {
  const appUrl = getAppUrl();
  const name = typeof cg.name === "string" && cg.name.trim() ? cg.name.trim() : "Care Provider";

  const parts: string[] = [];
  const bg = (cg.backgroundCheckStatus ?? "") as string;
  // Requirement-framed, never a quality claim (marketplace wording rule): what happened, not what we concluded.
  const titleCase = (v: string) => v.toLowerCase().replace(/(^|[\s-])([a-z])/g, (_m, pre: string, ch: string) => pre + ch.toUpperCase());
  const cityRaw = typeof cg.city === "string" && cg.city.trim() ? titleCase(cg.city.trim()) : "";
  const state = typeof cg.state === "string" && cg.state.trim() ? cg.state.trim().toUpperCase() : "";
  const city = [cityRaw, state].filter(Boolean).join(", ");
  parts.push(`Care provider${city ? ` in ${city}` : ""}${bg === "clear" ? " who has completed a background check" : ""}`);
  const rate = Number(cg.hourlyRate);
  if (Number.isFinite(rate) && rate > 0) parts.push(`$${rate}/hr`);
  const yearsExp = Number(cg.yearsExperience ?? cg.experience);
  if (Number.isFinite(yearsExp) && yearsExp > 0) {
    parts.push(`${yearsExp} ${yearsExp === 1 ? "year" : "years"} experience`);
  }
  const specialties = Array.isArray(cg.specialties)
    ? (cg.specialties as unknown[]).filter((s): s is string => typeof s === "string").slice(0, 3)
    : [];
  if (specialties.length) parts.push(specialties.join(", "));

  const photo = [cg.profilePhoto, cg.photoURL, cg.photo, cg.imageUrl]
    .find((p): p is string => typeof p === "string" && /^https?:\/\//i.test(p));

  return {
    title:       `${name} — Care Provider on RosalyCares`,
    description: `${parts.join(" · ")}. View their profile and book on RosalyCares.`,
    image:       photo ?? `${appUrl}/icon-512.png`,
    url:         `${appUrl}/p/${id}`,
  };
}

// The built index.html (with hashed asset paths) fetched from hosting itself.
// Cached in-module so warm instances serve without a hosting round-trip; the
// short TTL keeps the cache from pinning a stale deploy's asset hashes.
let indexCache: { html: string; fetchedAt: number } | null = null;
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getIndexHtml(): Promise<string> {
  if (indexCache && Date.now() - indexCache.fetchedAt < INDEX_CACHE_TTL_MS) {
    return indexCache.html;
  }
  // Public search fix (2027-01-02): the template is the NEUTRAL app shell (dist/app.html — noindex,
  // no canonical, no home-page schema), not the home page, so a texted card never claims to be the
  // home page. Both are real static files in dist, so hosting serves them directly — this never
  // re-enters the /p/** rewrite. /index.html remains the fallback for a deploy that predates the shell.
  let res = await fetchWithTimeout(`${getAppUrl()}/app.html`, { method: "GET" });
  if (!res.ok) res = await fetchWithTimeout(`${getAppUrl()}/index.html`, { method: "GET" });
  if (!res.ok) throw new Error(`template fetch failed: ${res.status}`);
  const html = await res.text();
  if (!html.includes("</head>")) throw new Error("template fetch returned unexpected content");
  indexCache = { html, fetchedAt: Date.now() };
  return html;
}

export const caregiverProfileMeta = functions.runWith({}).https.onRequest(async (req, res) => {
  // Hosting rewrite preserves the original path: /p/{caregiverId}
  const segments = req.path.split("/").filter(Boolean);
  const id = segments[0] === "p" ? segments[1] ?? "" : segments[0] ?? "";

  let html: string;
  try {
    html = await getIndexHtml();
  } catch (err) {
    console.error("caregiverProfileMeta: index.html unavailable:", (err as Error)?.message);
    // Can't build any page — hand the visitor to the SPA-served legacy route
    // (different path, so it hits the catch-all rewrite, not this function).
    res.redirect(302, `${getAppUrl()}/care-provider/${encodeURIComponent(id)}`);
    return;
  }

  try {
    if (DOC_ID_RE.test(id)) {
      const snap = await db.collection("caregivers").doc(id).get();
      const cg = snap.data();
      // The same criteria the profile page itself applies (utils/caregiverEligibility, 2027-01-02):
      // a hidden, missing, or not-yet-cleared record gets the plain neutral shell — no name, no photo.
      if (cg && cg.profileVisibility !== "hidden" && isCaregiverClearedForFamilies(cg)) {
        html = injectProfileMeta(html, buildProfileMeta(id, cg), "profile");
      }
    }
  } catch (err) {
    // Metadata is progressive enhancement — serve the plain SPA on any failure.
    console.error("caregiverProfileMeta: meta injection failed:", (err as Error)?.message);
  }

  // Never cache a personal preview in a shared cache: a profile that turns hidden or loses its
  // clearance must stop previewing at once (2027-01-02). The template itself is cached in-module.
  res.set("Cache-Control", "private, no-store");
  res.status(200).type("text/html; charset=utf-8").send(html);
});
