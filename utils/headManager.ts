// The only writer of the document head while the app runs (public search fix, 2027-01-02).
//
// Before: three components each mutated the head on mount and nothing cleaned up, so clicking
// guide → blog → privacy left the previous page's title, canonical and JSON-LD behind. Now one
// function reconciles the head from a PublicPage descriptor, idempotently: every managed tag is
// set or removed, and a page that has no canonical or schema ends up with none.
//
// DOM only — no React, no Firebase. Exercised by utils/headManager.test.ts under jsdom.
import {
  JSONLD_SCRIPT_ID, PublicPage, SHARE_IMAGE, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH, SITE_NAME, canonicalUrl,
} from './publicPages';

type Doc = Document;

function setMeta(doc: Doc, attr: 'name' | 'property', key: string, content: string | null): void {
  const existing = Array.from(doc.head.querySelectorAll(`meta[${attr}="${key}"]`));
  if (content === null) { existing.forEach(el => el.remove()); return; }
  const [first, ...rest] = existing;
  rest.forEach(el => el.remove()); // never two of the same tag
  if (first) { first.setAttribute('content', content); return; }
  const el = doc.createElement('meta');
  el.setAttribute(attr, key);
  el.setAttribute('content', content);
  doc.head.appendChild(el);
}

function setCanonical(doc: Doc, href: string | null): void {
  const existing = Array.from(doc.head.querySelectorAll('link[rel="canonical"]'));
  if (href === null) { existing.forEach(el => el.remove()); return; }
  const [first, ...rest] = existing;
  rest.forEach(el => el.remove());
  if (first) { first.setAttribute('href', href); return; }
  const el = doc.createElement('link');
  el.setAttribute('rel', 'canonical');
  el.setAttribute('href', href);
  doc.head.appendChild(el);
}

/** JSON that is safe inside a <script>: no sequence can close the tag early. */
export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function setJsonLd(doc: Doc, value: Record<string, unknown> | null): void {
  // Only the script this manager owns is touched; other scripts, styles, icons and the manifest stay.
  let el = doc.getElementById(JSONLD_SCRIPT_ID);
  if (value === null) { el?.remove(); return; }
  if (!el) {
    el = doc.createElement('script');
    el.setAttribute('type', 'application/ld+json');
    el.id = JSONLD_SCRIPT_ID;
    doc.head.appendChild(el);
  }
  el.textContent = safeJsonForScript(value);
}

/**
 * Reconcile the head to describe `page`. An app screen (page.path === '') gets noindex, no canonical,
 * no share URL and no schema — it is reachable but never indexed.
 */
export function applyPageHead(page: PublicPage, doc: Doc = document): void {
  const isPublic = page.path !== '';
  const url = isPublic ? canonicalUrl(page.path) : null;
  doc.title = page.title;
  setMeta(doc, 'name', 'description', page.description);
  setMeta(doc, 'name', 'robots', page.robots);
  setCanonical(doc, url);
  setMeta(doc, 'property', 'og:type', page.ogType);
  setMeta(doc, 'property', 'og:title', page.title);
  setMeta(doc, 'property', 'og:description', page.description);
  setMeta(doc, 'property', 'og:url', url);
  setMeta(doc, 'property', 'og:site_name', SITE_NAME);
  setMeta(doc, 'property', 'og:locale', 'en_US');
  const image = page.article?.heroImageUrl || SHARE_IMAGE;
  setMeta(doc, 'property', 'og:image', image);
  setMeta(doc, 'property', 'og:image:width', image === SHARE_IMAGE ? String(SHARE_IMAGE_WIDTH) : null);
  setMeta(doc, 'property', 'og:image:height', image === SHARE_IMAGE ? String(SHARE_IMAGE_HEIGHT) : null);
  setMeta(doc, 'name', 'twitter:card', 'summary_large_image');
  setMeta(doc, 'name', 'twitter:title', page.title);
  setMeta(doc, 'name', 'twitter:description', page.description);
  setMeta(doc, 'name', 'twitter:image', image);
  setMeta(doc, 'name', 'twitter:site', null); // the old @Eviacares handle is unverified — never emitted
  setJsonLd(doc, page.jsonLd);
}
