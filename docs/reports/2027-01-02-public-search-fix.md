# Public search fix — review report

**For:** Imran (the 1 January 2027 implementation brief "Fix public search indexing")
**Branch:** `fix/public-seo` · **Base:** `a449056e` (main, 26 Dec 2026) · **State:** two reviewable diffs, local only. Nothing pushed, merged, deployed, no cloud setting changed, no sitemap submitted, no recrawl requested.

## One departure from the brief, and why

The brief's work package 1.3 / 2 serves the blog and the sitemap from a **new** Cloud Function (`v1-publicContent`). This Firebase project sits under a Google Cloud organization policy that **refuses to make a newly created function publicly invokable** (`Failed to set the IAM Policy … organization policy that restricts Network Access`). It was hit in August 2026 (the site-password function) and again in September (six account callables) — both times the feature had to be rebuilt another way. A new public HTTP function would fail at deploy.

The replacement reaches the brief's acceptance criteria without a function: the build writes **one static HTML file per public page** (`scripts/prerender.ts`), and Firebase Hosting serves an exact static file before any rewrite. The five guides are built in (the Firestore-backed editor cannot save, as the brief notes), so nothing is dynamic. No new runtime dependency, no new function, no database read.

## Diff 1 — correct pages, navigation, sitemap (work packages 1, 2, 4)

| File | Change |
|---|---|
| `utils/publicPages.ts` (new) | The one page description: path, title, description, robots, og:type, JSON-LD for home, `/blog`, the five guides (derived from `utils/blogData.ts`), `/privacy`, `/terms`; `canonicalPath()` (trailing slash, query, fragment dropped); `appPage()` for every app screen (noindex, no canonical, no schema); `renderSitemapXml()`. |
| `utils/headManager.ts` (new) | The only runtime head writer: idempotent reconciliation of title, description, robots, canonical (always exactly one or none), og:*, twitter:*, and the owned `script#rosaly-page-jsonld`. Other scripts, styles, icons, manifest untouched. |
| `utils/publicHtml.ts` (new) | Static renderer: replaces the marked head block of the compiled template, fails on missing/duplicate markers or a non-empty root, renders guide and index HTML with escaping, JSON-LD serialized so it cannot close the script tag. |
| `utils/blogFormat.ts` (new) | One paragraph parser shared by the React article view and the static HTML (labeled lines, no stray `**`, no double colons). |
| `scripts/prerender.ts` (new), `scripts/build.mjs` | After `vite build`: `index.html` (home head regenerated), `app.html` (neutral shell), `404.html`, `blog/index.html`, `blog/<slug>/index.html` ×5, `privacy/index.html`, `terms/index.html`, `sitemap.xml`; `.gz`/`.br` siblings regenerated. Bundled with esbuild (already a dependency); the bundle is deleted after the run. |
| `index.html` | Head fields moved inside `<!-- rosaly:head:start/end -->`; unverified `@Eviacares` handle and the signup-as-search `SearchAction` removed; a test pins the block to the generator. |
| `firebase.json` | The six function rewrites kept in place and order. Fallback `**` → `/app.html` (was `/index.html`). `trailingSlash: false`. No-cache headers for the generated HTML and the sitemap. |
| `App.tsx` | One head owner per route change: public page → `applyPageHead(publicPageFor(path))`; app screen → `appPage(pageTitleFor(path))`. `HOME_TITLE` snapshot removed. `pageTitleFor` kept for app tabs. |
| `components/pages/BlogPage.tsx` | Built-ins resolve synchronously; other slugs have pending / ready / confirmed-missing / failed states with retry; stale responses ignored; no false "Article not found" while loading; shared parser. |
| `components/LandingView.tsx`, `components/NotFound.tsx`, `components/SEO.tsx` (deleted) | The three competing head writers removed. |
| `public/sitemap.xml` (deleted) | Replaced by the generated file; login and both signup variants no longer listed. |
| Tests | `utils/publicPages.test.ts`, `utils/headManager.test.ts`, `utils/publicHtml.test.ts` (new); `tests/publicCopyWording.test.ts` now asserts on the generator; `e2e/public-seo.spec.ts` (new, hosting emulator only). |

**Not done from the brief, on purpose:** the dynamic Firestore catalog (publication windows, caching, `/public-blog.json`) — nothing publishes to it today. The static shell is the fallback for unknown `/blog/*` addresses, so those are a **soft 404 (HTTP 200, noindex, no canonical)**, not a real 404: a hosting rewrite cannot return 404, and route coverage for a scoped fallback was not proven — reported per the brief. `dist/404.html` exists for any path no rewrite covers.

## Diff 2 — links Rosaly sends (work package 3)

| File | Change |
|---|---|
| `functions/src/caregiverProfileMeta.ts` | Template is now `/app.html` (the neutral shell; `/index.html` fallback). `injectProfileMeta` sets `noindex, follow`, strips any canonical and JSON-LD, takes og:type (`profile` / `website`). Preview data only when the record is not hidden **and** `isCaregiverClearedForFamilies()` — the same criteria the profile page uses; eligibility rules unchanged. `Cache-Control: private, no-store` (no stale personal previews in shared caches). |
| `functions/src/uploadPageMeta.ts` | og:type `website`; the extra appended robots tag is gone (exactly one). Token-free URLs and the `/upload-direct/*`, `/bgcheck-direct` fallbacks with their query strings unchanged. |
| Tests | `caregiverProfileMeta.test.ts` +2, `uploadPageMeta.test.ts` extended. |

What did not change: where any texted link goes, `/verify/**`, `/pay/**`, `/stripe-refresh`, any prompt, tool, model, memory, web chat, auth guard, onboarding, billing, booking or background-check code. The `/p/{id}` share URL and the `/care-provider/:id` alias both still work; no namespace redirect.

## Evidence

Hosting emulator on the built site (`firebase emulators:start --only hosting`, the real hosting rules):

| Request | Status | Canonical | Robots |
|---|---|---|---|
| `/` | 200 | `https://www.rosalycares.com/` | index, follow |
| `/blog` | 200 | `…/blog` | index, follow |
| `/blog/respite-care-santa-clara-county` | 200 | `…/blog/respite-care-santa-clara-county` | index, follow |
| `/blog/respite-care-santa-clara-county/` | 301 → no slash | | |
| `/privacy`, `/terms` | 200 | own | index, follow |
| `/login`, `/start?role=client`, `/client/dashboard`, `/nope` | 200 (shell) | none | noindex, follow |
| `/blog/unknown-guide` | 200 (shell, soft 404) | none | noindex, follow |
| `/sitemap.xml` | 200, `application/xml`, 9 URLs | | |

Raw HTML of the respite guide (before JavaScript): one canonical, its own title, `<h1>` and "What Is Respite Care?" in the body, the other guides linked, one `BlogPosting`. Before this change the same request carried the home page's canonical and title (verified against production on 26 Dec).

Browser click path (Playwright, emulator): guide → dementia guide → Blog → Privacy, reload, back, forward — title, single canonical, og:url and JSON-LD follow every step; home keeps one canonical; login has none. **8/8.**

## Commands run (clean checks, project-local tools, Node 24 locally / 22 in CI)

```
npm run lint                                   # 0 errors (382 pre-existing warnings, allowed)
npm run typecheck                              # clean
node scripts/guard-no-agent-native-runtime.mjs # passed
npm test -- --run                              # 6190 passed, 8 skipped, 1 flake (a backend source-scan test that passes alone under both runners; untouched by this diff)
npm run build                                  # prerender: wrote 12 files
npm --prefix functions run typecheck           # clean
git diff --check                               # clean
TEST_URL=http://127.0.0.1:5000 npx --no-install playwright test e2e/public-seo.spec.ts --project=chromium   # 8 passed
```

Unit: `publicPages` / `headManager` / `publicHtml` / `publicCopyWording` / `pageTitle` — 95 passed. Functions: `caregiverProfileMeta` / `uploadPageMeta` / `linq/*` — 324 passed.

## Owner decisions (separate from the canonical fix)

1. Login and both signup forms: **noindex, no canonical, not in the sitemap** (implemented as proposed; reversible by listing them in `utils/publicPages.ts`).
2. Profile share links and upload/consent cards: **noindex, no home canonical** (implemented as proposed).
3. The admin blog editor cannot save (no `blog_posts` rules) — unchanged, reported separately.
4. Article claims (2026 prices, "$700–$1,200" savings) are unverified copy — left as-is for fact-checking.

## Rollback

One deploy ships hosting + the two existing functions. Roll back by checking out `main` and deploying hosting and those two functions again; Firebase Hosting can also restore the previous release from the console. `firebase.json` and the functions are in the same commit as the site, so a revert restores routes, shell and previews together. The old static `public/sitemap.xml` comes back with the revert.

## After a separately approved release

Recheck the live source HTML and redirects; confirm the sitemap URL; inspect the respite URL in Search Console and request a recrawl if authorized; compare the user-declared and Google-selected canonicals after the next crawl. Indexing and rankings are not guaranteed.
