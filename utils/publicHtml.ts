// Static HTML for the public pages (public search fix, 2027-01-02). Pure string functions: the build
// (scripts/prerender.ts) feeds them the compiled index.html template and writes one file per page,
// so a crawler — or anyone with JavaScript off — gets the right head and the guide's text at once.
//
// The template keeps its replaceable head fields inside one marked block; everything outside it
// (icons, manifest, the hashed script and stylesheet links, the Maps loader) is preserved verbatim.
import { BlogArticle } from './blogData';
import { parseArticleBody } from './blogFormat';
import { safeJsonForScript } from './headManager';
import {
  JSONLD_SCRIPT_ID, PublicPage, SHARE_IMAGE, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH, SITE_NAME, appPage, canonicalUrl,
} from './publicPages';

export const HEAD_START = '<!-- rosaly:head:start -->';
export const HEAD_END = '<!-- rosaly:head:end -->';

export const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const meta = (attr: 'name' | 'property', key: string, content: string) =>
  `    <meta ${attr}="${key}" content="${escapeHtml(content)}" />`;

/** The managed head block for a page — the same fields, in the same order, that the head manager writes at runtime. */
export function renderHeadBlock(page: PublicPage): string {
  const isPublic = page.path !== '';
  const url = isPublic ? canonicalUrl(page.path) : null;
  const image = page.article?.heroImageUrl || SHARE_IMAGE;
  const lines: string[] = [
    HEAD_START,
    meta('name', 'description', page.description),
    meta('name', 'robots', page.robots),
  ];
  if (url) lines.push(`    <link rel="canonical" href="${escapeHtml(url)}" />`);
  lines.push(
    meta('property', 'og:type', page.ogType),
    meta('property', 'og:title', page.title),
    meta('property', 'og:description', page.description),
  );
  if (url) lines.push(meta('property', 'og:url', url));
  lines.push(
    meta('property', 'og:site_name', SITE_NAME),
    meta('property', 'og:locale', 'en_US'),
    meta('property', 'og:image', image),
  );
  if (image === SHARE_IMAGE) {
    lines.push(meta('property', 'og:image:width', String(SHARE_IMAGE_WIDTH)), meta('property', 'og:image:height', String(SHARE_IMAGE_HEIGHT)));
  }
  lines.push(
    meta('name', 'twitter:card', 'summary_large_image'),
    meta('name', 'twitter:title', page.title),
    meta('name', 'twitter:description', page.description),
    meta('name', 'twitter:image', image),
  );
  if (page.jsonLd) {
    lines.push(`    <script type="application/ld+json" id="${JSONLD_SCRIPT_ID}">${safeJsonForScript(page.jsonLd)}</script>`);
  }
  lines.push(`    <title>${escapeHtml(page.title)}</title>`, HEAD_END);
  return lines.join('\n');
}

function exactlyOne(template: string, marker: string): number {
  const first = template.indexOf(marker);
  if (first === -1) throw new Error(`prerender: template is missing ${marker}`);
  if (template.indexOf(marker, first + marker.length) !== -1) throw new Error(`prerender: template has ${marker} more than once`);
  return first;
}

const ROOT_EMPTY = /<div id="root"><\/div>/;

/**
 * The full document for a page: the template with its managed head block replaced and, when given,
 * the page's visible HTML placed inside the empty root (React replaces it when the matching view mounts).
 */
export function renderDocument(template: string, page: PublicPage, bodyHtml = ''): string {
  const start = exactlyOne(template, HEAD_START);
  const end = exactlyOne(template, HEAD_END) + HEAD_END.length;
  if (end < start) throw new Error('prerender: head markers are out of order');
  let doc = template.slice(0, start) + renderHeadBlock(page) + template.slice(end);
  if (bodyHtml) {
    const roots = doc.match(/<div id="root">/g) ?? [];
    if (roots.length !== 1 || !ROOT_EMPTY.test(doc)) throw new Error('prerender: template must contain exactly one empty <div id="root"></div>');
    doc = doc.replace(ROOT_EMPTY, `<div id="root">${bodyHtml}</div>`);
  }
  return doc;
}

const siteLinks = `<nav aria-label="Site"><a href="/">${SITE_NAME}</a> · <a href="/blog">Blog</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/start?role=client">Find care</a> · <a href="/start?role=care-provider">Apply as a care provider</a></nav>`;

function articleCard(a: BlogArticle): string {
  return `<li><a href="/blog/${escapeHtml(a.slug)}">${escapeHtml(a.title)}</a><p>${escapeHtml(a.intro)}</p><small>${escapeHtml(a.category)} · ${a.readTime} min read</small></li>`;
}

/** The blog index as plain HTML: heading, intro and one card per guide, newest first. */
export function renderBlogIndexHtml(articles: BlogArticle[]): string {
  const sorted = [...articles].sort((a, b) => new Date(b.publishDate).getTime() - new Date(a.publishDate).getTime());
  return `<main data-prerender="blog-index">${siteLinks}<h1>Senior Care Guides</h1><p>Practical guidance for Bay Area families navigating in-home senior care — from hiring your first caregiver to managing advanced dementia at home.</p><ul>${sorted.map(articleCard).join('')}</ul></main>`;
}

function renderSection(section: { heading: string; body: string }): string {
  const blocks = parseArticleBody(section.body).map(block => {
    if (block.kind === 'paragraph') return `<p>${escapeHtml(block.text)}</p>`;
    return `<ul>${block.items.map(i => `<li>${i.label ? `<strong>${escapeHtml(i.label)}:</strong> ` : ''}${escapeHtml(i.text)}</li>`).join('')}</ul>`;
  });
  return `<section><h2>${escapeHtml(section.heading)}</h2>${blocks.join('')}</section>`;
}

/** A guide as plain HTML: title, intro, every section, the call to action and links to the other guides. */
export function renderArticleHtml(article: BlogArticle, allArticles: BlogArticle[]): string {
  // Newest first, like the React view, so the static "More resources" links match what the app shows.
  const others = [...allArticles]
    .sort((x, y) => new Date(y.publishDate).getTime() - new Date(x.publishDate).getTime())
    .filter(a => a.slug !== article.slug)
    .slice(0, 3);
  return `<main data-prerender="article">${siteLinks}<article><p><a href="/blog">Blog</a> · ${escapeHtml(article.category)} · ${article.readTime} min read</p><h1>${escapeHtml(article.title)}</h1><p>${escapeHtml(article.intro)}</p>${article.sections.map(renderSection).join('')}<aside><h3>${escapeHtml(article.ctaHeading)}</h3><p>${escapeHtml(article.ctaBody)}</p><p><a href="/start?role=client">Get Started Free</a></p></aside></article>${others.length ? `<section><h3>More resources</h3><ul>${others.map(a => `<li><a href="/blog/${escapeHtml(a.slug)}">${escapeHtml(a.title)}</a></li>`).join('')}</ul></section>` : ''}</main>`;
}

/** The neutral shell every app screen loads: noindex, no canonical, no share URL, no schema. */
export const APP_SHELL_PAGE: PublicPage = appPage(SITE_NAME);

/** The 404 document: noindex, a short visible message, a way home. */
export const NOT_FOUND_PAGE: PublicPage = appPage(`Page not found | ${SITE_NAME}`);
export const NOT_FOUND_BODY = `<main data-prerender="not-found">${siteLinks}<h1>Page not found</h1><p>Sorry, the page you're looking for doesn't exist. <a href="/">Return to the home page</a> or <a href="/blog">read the guides</a>.</p></main>`;
