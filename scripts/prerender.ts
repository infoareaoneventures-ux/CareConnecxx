// Build step (public search fix, 2027-01-02): after `vite build`, write one static HTML file per public
// page into dist/, plus the neutral app shell, the 404 page and sitemap.xml. Firebase Hosting serves an
// exact static file before any rewrite, so a crawler gets each page's own head without a function —
// this project's Google Cloud organization policy blocks new public Cloud Functions.
//
// Bundled and run by scripts/build.mjs (esbuild → dist/.prerender.mjs → node). Fails the build when the
// template has lost its head markers or its empty root.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { blogArticles } from '../utils/blogData';
import { HOME_PAGE, BLOG_INDEX_PAGE, PRIVACY_PAGE, TERMS_PAGE, articlePage, renderSitemapXml } from '../utils/publicPages';
import {
  APP_SHELL_PAGE, NOT_FOUND_BODY, NOT_FOUND_PAGE, renderArticleHtml, renderBlogIndexHtml, renderDocument,
} from '../utils/publicHtml';

const dist = path.resolve(process.argv[2] || 'dist');
const templatePath = path.join(dist, 'index.html');
const template = fs.readFileSync(templatePath, 'utf8');

/** Write a file and keep its compressed siblings in step (vite-plugin-compression made .gz/.br for index.html). */
function writeWithSiblings(rel: string, content: string): void {
  const full = path.join(dist, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const buf = Buffer.from(content);
  if (buf.length >= 1024) {
    fs.writeFileSync(`${full}.gz`, zlib.gzipSync(buf));
    fs.writeFileSync(`${full}.br`, zlib.brotliCompressSync(buf));
  } else {
    for (const ext of ['.gz', '.br']) if (fs.existsSync(full + ext)) fs.unlinkSync(full + ext);
  }
}

const written: string[] = [];
const out = (rel: string, content: string) => { writeWithSiblings(rel, content); written.push(rel); };

// 1. The home page: the same template, with its own head regenerated from the one source of truth.
out('index.html', renderDocument(template, HOME_PAGE));

// 2. The neutral app shell for every app screen (the hosting fallback): noindex, no canonical, no schema.
out('app.html', renderDocument(template, APP_SHELL_PAGE));

// 3. A real 404 document (served with status 404 wherever no rewrite matches).
out('404.html', renderDocument(template, NOT_FOUND_PAGE, NOT_FOUND_BODY));

// 4. The blog index and every built-in guide, with their text in the initial HTML.
out('blog/index.html', renderDocument(template, BLOG_INDEX_PAGE, renderBlogIndexHtml(blogArticles)));
for (const article of blogArticles) {
  out(`blog/${article.slug}/index.html`, renderDocument(template, articlePage(article), renderArticleHtml(article, blogArticles)));
}

// 5. The legal pages: their own head; the policy text itself stays React-rendered and untouched.
out('privacy/index.html', renderDocument(template, PRIVACY_PAGE));
out('terms/index.html', renderDocument(template, TERMS_PAGE));

// 6. The sitemap, generated from the same page list (the static public/sitemap.xml is gone).
out('sitemap.xml', renderSitemapXml());

console.log(`prerender: wrote ${written.length} files → ${written.join(', ')}`);
