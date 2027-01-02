// The ONE owner of every public page's head (public search fix, 2027-01-02).
//
// Google reads the raw HTML, not what React writes afterwards, and until this fix every guide and
// legal page carried the home page's canonical tag, so Google dropped them as duplicates. This
// module describes each public page — path, title, description, robots, share tags, JSON-LD —
// and BOTH the build (scripts/prerender.ts → one static HTML file per page) and the running app
// (utils/headManager.ts) read it, so the initial HTML and the rendered DOM always agree.
//
// Pure: no DOM, no Firebase, no environment. Safe to import from the build script and the browser.
import { blogArticles, BlogArticle } from './blogData';

export const PUBLIC_ORIGIN = 'https://www.rosalycares.com';
export const SITE_NAME = 'RosalyCares';
export const SHARE_IMAGE = `${PUBLIC_ORIGIN}/og-image.png?v=20261211`;
export const SHARE_IMAGE_WIDTH = 1200;
export const SHARE_IMAGE_HEIGHT = 630;
export const LOGO_IMAGE = `${PUBLIC_ORIGIN}/icon-512.png`;
/** The id of the JSON-LD script every public page carries; the head manager replaces or removes it by id. */
export const JSONLD_SCRIPT_ID = 'rosaly-page-jsonld';

export type OgType = 'website' | 'article';

export interface PublicPage {
  /** Canonical path: '/' or '/blog/slug' — no trailing slash, no query, no fragment. */
  path: string;
  /** The full document title, brand suffix included. */
  title: string;
  description: string;
  robots: 'index, follow' | 'noindex, follow';
  ogType: OgType;
  /** Structured data for this page, or null when the page must carry none (forms, dashboards, errors). */
  jsonLd: Record<string, unknown> | null;
  /** The built-in guide behind a /blog/:slug page, when there is one. */
  article?: BlogArticle;
}

const HOME_TITLE = 'Find a Care Provider in Santa Clara County | RosalyCares';
const HOME_DESCRIPTION =
  'RosalyCares connects families in Santa Clara County with local care providers who have completed a background check. Non-medical help at home — start by text or on the site.';
const BLOG_TITLE = 'Senior Care Resources & Guides | RosalyCares';
const BLOG_DESCRIPTION =
  'Expert articles on senior care costs, dementia care, hiring caregivers, and respite care in the Bay Area. Free guides for Santa Clara County families.';
const PRIVACY_DESCRIPTION = 'How RosalyCares collects, uses and protects information from families and care providers.';
const TERMS_DESCRIPTION = 'Terms for using RosalyCares, including bookings, payments, cancellations and account responsibilities.';

const ORGANIZATION = {
  '@type': 'Organization',
  '@id': `${PUBLIC_ORIGIN}/#organization`,
  name: SITE_NAME,
  url: `${PUBLIC_ORIGIN}/`,
  logo: { '@type': 'ImageObject', url: LOGO_IMAGE },
};
const WEBSITE = {
  '@type': 'WebSite',
  '@id': `${PUBLIC_ORIGIN}/#website`,
  name: SITE_NAME,
  url: `${PUBLIC_ORIGIN}/`,
  publisher: { '@id': `${PUBLIC_ORIGIN}/#organization` },
};

const breadcrumbs = (trail: Array<[name: string, path: string]>) => ({
  '@type': 'BreadcrumbList',
  itemListElement: trail.map(([name, p], i) => ({ '@type': 'ListItem', position: i + 1, name, item: `${PUBLIC_ORIGIN}${p}` })),
});

const webPage = (path: string, name: string, description: string, extra: Record<string, unknown> = {}) => ({
  '@type': 'WebPage',
  '@id': `${PUBLIC_ORIGIN}${path}`,
  url: `${PUBLIC_ORIGIN}${path}`,
  name,
  description,
  isPartOf: { '@id': `${PUBLIC_ORIGIN}/#website` },
  ...extra,
});

/** '/blog/', '/blog?x=1#y', '//blog' → '/blog'; '' and '/' → '/'. Query strings are dropped ONLY for canonical lookup. */
export function canonicalPath(pathname: string): string {
  const noQuery = pathname.split(/[?#]/)[0] || '/';
  const collapsed = noQuery.replace(/\/{2,}/g, '/');
  const trimmed = collapsed.replace(/\/+$/, '');
  return trimmed || '/';
}

export const canonicalUrl = (path: string): string => `${PUBLIC_ORIGIN}${canonicalPath(path)}`;

export function articlePage(article: BlogArticle): PublicPage {
  const path = `/blog/${article.slug}`;
  const url = `${PUBLIC_ORIGIN}${path}`;
  const image = article.heroImageUrl || SHARE_IMAGE;
  return {
    path,
    title: `${article.title} | ${SITE_NAME}`,
    description: article.metaDescription,
    robots: 'index, follow',
    ogType: 'article',
    article,
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        ORGANIZATION,
        WEBSITE,
        {
          '@type': 'BlogPosting',
          '@id': `${url}#article`,
          url,
          mainEntityOfPage: { '@type': 'WebPage', '@id': url },
          headline: article.title,
          description: article.metaDescription,
          image,
          datePublished: article.publishDate,
          author: article.authorName ? { '@type': 'Person', name: article.authorName } : { '@id': `${PUBLIC_ORIGIN}/#organization` },
          publisher: { '@id': `${PUBLIC_ORIGIN}/#organization` },
          articleSection: article.category,
          isPartOf: { '@id': `${PUBLIC_ORIGIN}/#website` },
        },
        breadcrumbs([[SITE_NAME, '/'], ['Blog', '/blog'], [article.title, path]]),
      ],
    },
  };
}

export const HOME_PAGE: PublicPage = {
  path: '/',
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
  robots: 'index, follow',
  ogType: 'website',
  jsonLd: {
    '@context': 'https://schema.org',
    '@graph': [
      ORGANIZATION,
      WEBSITE,
      webPage('/', HOME_TITLE, HOME_DESCRIPTION, { about: { '@id': `${PUBLIC_ORIGIN}/#organization` } }),
      {
        '@type': 'Service',
        name: 'Non-medical in-home senior and child care matching',
        serviceType: 'Non-medical in-home care',
        provider: { '@id': `${PUBLIC_ORIGIN}/#organization` },
        areaServed: { '@type': 'AdministrativeArea', name: 'Santa Clara County, California' },
      },
    ],
  },
};

export const BLOG_INDEX_PAGE: PublicPage = {
  path: '/blog',
  title: BLOG_TITLE,
  description: BLOG_DESCRIPTION,
  robots: 'index, follow',
  ogType: 'website',
  jsonLd: {
    '@context': 'https://schema.org',
    '@graph': [
      ORGANIZATION,
      WEBSITE,
      { ...webPage('/blog', BLOG_TITLE, BLOG_DESCRIPTION), '@type': 'CollectionPage' },
      breadcrumbs([[SITE_NAME, '/'], ['Blog', '/blog']]),
    ],
  },
};

export const PRIVACY_PAGE: PublicPage = {
  path: '/privacy',
  title: `Privacy Policy | ${SITE_NAME}`,
  description: PRIVACY_DESCRIPTION,
  robots: 'index, follow',
  ogType: 'website',
  jsonLd: { '@context': 'https://schema.org', '@graph': [ORGANIZATION, WEBSITE, webPage('/privacy', 'Privacy Policy', PRIVACY_DESCRIPTION)] },
};

export const TERMS_PAGE: PublicPage = {
  path: '/terms',
  title: `Terms of Service | ${SITE_NAME}`,
  description: TERMS_DESCRIPTION,
  robots: 'index, follow',
  ogType: 'website',
  jsonLd: { '@context': 'https://schema.org', '@graph': [ORGANIZATION, WEBSITE, webPage('/terms', 'Terms of Service', TERMS_DESCRIPTION)] },
};

/** The app's own screens (forms, dashboards, recovery, errors): reachable, never indexed, no canonical, no schema. */
export function appPage(title: string): PublicPage {
  return { path: '', title, description: HOME_DESCRIPTION, robots: 'noindex, follow', ogType: 'website', jsonLd: null };
}

/** The indexable pages, in sitemap order; the guides come from the article source so a sixth one joins automatically. */
export function indexablePages(): PublicPage[] {
  return [HOME_PAGE, BLOG_INDEX_PAGE, ...blogArticles.map(articlePage), PRIVACY_PAGE, TERMS_PAGE];
}

export const sitemapPaths = (): string[] => indexablePages().map(p => p.path);

/** The public page for a path, or null for an app screen. Trailing slashes, queries and fragments are ignored. */
export function publicPageFor(pathname: string): PublicPage | null {
  const path = canonicalPath(pathname);
  for (const page of indexablePages()) if (page.path === path) return page;
  return null;
}

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** sitemap.xml: exactly one entry per indexable page, no lastmod (no verified change dates to claim). */
export function renderSitemapXml(): string {
  const urls = sitemapPaths().map(p => `  <url>\n    <loc>${escapeXml(`${PUBLIC_ORIGIN}${p}`)}</loc>\n  </url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
