import { test, expect } from '@playwright/test';

// Public search fix (2027-01-02). Runs against the BUILT site served by the Firebase Hosting emulator
// (the real hosting rules: static files first, then rewrites), never against production:
//   npm run build && ./node_modules/.bin/firebase emulators:start --only hosting
//   TEST_URL=http://127.0.0.1:5000 npx playwright test e2e/public-seo.spec.ts --project=chromium
// A Vite dev server cannot verify the rewrites, so the suite refuses anything but a loopback origin.

const site = 'https://www.rosalycares.com';
const respite = '/blog/respite-care-santa-clara-county';
const dementia = '/blog/dementia-care-guide';
const canonical = 'head link[rel="canonical"]';

test.beforeEach(({ baseURL }) => {
  const host = baseURL ? new URL(baseURL).hostname : '';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error('Use the isolated local Hosting fixture (TEST_URL=http://127.0.0.1:5000)');
});

const headOf = (html: string) => html.slice(0, html.indexOf('</head>'));
const canonicalsIn = (html: string) => [...headOf(html).matchAll(/<link rel="canonical" href="([^"]+)"/g)].map(m => m[1]);
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const titleIn = (html: string) => { const t = headOf(html).match(/<title>([^<]*)<\/title>/)?.[1]; return t === undefined ? t : decode(t); };
const robotsIn = (html: string) => headOf(html).match(/<meta name="robots" content="([^"]+)"/)?.[1];

test('the nine public pages arrive with their own head before JavaScript runs', async ({ request }) => {
  const pages: Array<[path: string, title: RegExp]> = [
    ['/', /^Find a Care Provider in Santa Clara County \| RosalyCares$/],
    ['/blog', /^Senior Care Resources & Guides \| RosalyCares$/],
    [respite, /^Respite Care in Santa Clara County/],
    [dementia, /^The Complete Guide to Dementia Care at Home/],
    ['/blog/senior-care-cost-san-jose-2026', /^How Much Does Senior In-Home Care Cost/],
    ['/blog/signs-parent-needs-in-home-care', /^10 Signs/],
    ['/blog/caregiver-interview-questions', /^15 Essential Questions/],
    ['/privacy', /^Privacy Policy \| RosalyCares$/],
    ['/terms', /^Terms of Service \| RosalyCares$/],
  ];
  for (const [path, title] of pages) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(200);
    expect(res.headers()['x-robots-tag'] ?? '', path).not.toMatch(/noindex/i);
    const html = await res.text();
    expect(canonicalsIn(html), path).toEqual([site + path]);
    expect(titleIn(html), path).toMatch(title);
    expect(robotsIn(html), path).toBe('index, follow');
    expect(headOf(html).match(/property="og:url"/g), path).toHaveLength(1);
  }
});

test('a guide carries its heading and body in the initial HTML, with the other guides linked', async ({ request }) => {
  const html = await (await request.get(respite)).text();
  expect(html).toContain('<h1>Respite Care in Santa Clara County: A Guide for Family Caregivers</h1>');
  expect(html).toContain('What Is Respite Care?');
  expect(html).toContain(`href="${dementia}"`);
  expect(html.match(/"@type":"BlogPosting"/g)).toHaveLength(1);
});

test('trailing slashes redirect once to the canonical address', async ({ request }) => {
  for (const path of [respite, '/blog', '/privacy']) {
    const res = await request.get(path + '/', { maxRedirects: 0 });
    expect([301, 302], path).toContain(res.status());
    expect(res.headers()['location'], path).toMatch(new RegExp(`${path.replace(/[/]/g, '\\/')}$`));
  }
});

test('app screens load the neutral shell: reachable, noindex, no canonical, no share URL, no schema', async ({ request }) => {
  for (const path of ['/login', '/start?role=client', '/start?role=care-provider', '/start?role=caregiver', '/client/dashboard', '/care-provider/dashboard']) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(200);
    const head = headOf(await res.text());
    expect(robotsIn(head), path).toBe('noindex, follow');
    expect(head, path).not.toContain('rel="canonical"');
    expect(head, path).not.toContain('property="og:url"');
    expect(head, path).not.toContain('application/ld+json');
  }
});

test('an unknown guide address gets the noindex shell (soft 404, reported), never a guide head', async ({ request }) => {
  const res = await request.get('/blog/not-a-real-guide', { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  const head = headOf(await res.text());
  expect(robotsIn(head)).toBe('noindex, follow');
  expect(head).not.toContain('rel="canonical"');
});

test('sitemap.xml is XML with exactly the nine pages, no forms', async ({ request }) => {
  const res = await request.get('/sitemap.xml');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/xml/);
  const xml = await res.text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  expect(locs).toHaveLength(9);
  expect(new Set(locs).size).toBe(9);
  expect(locs).toContain(site + respite);
  expect(xml).not.toMatch(/\/login|\/start/);
});

test('guide → dementia guide → blog → privacy: the head follows every click, then survives a reload', async ({ page }) => {
  const res = await page.goto(respite);
  const initialTitle = titleIn(await res!.text());
  await expect(page.locator(canonical)).toHaveAttribute('href', site + respite);
  await expect(page).toHaveTitle(initialTitle!);

  await page.getByRole('link', { name: /The Complete Guide to Dementia Care at Home/ }).first().click();
  await expect(page).toHaveURL(new RegExp(dementia + '$'));
  await expect(page.locator(canonical)).toHaveAttribute('href', site + dementia);
  await expect(page).toHaveTitle(/^The Complete Guide to Dementia Care at Home \| RosalyCares$/);
  await expect(page.locator(canonical)).toHaveCount(1);

  await page.getByRole('link', { name: 'Blog', exact: true }).first().click();
  await expect(page).toHaveTitle(/^Senior Care Resources & Guides \| RosalyCares$/);
  await expect(page.locator(canonical)).toHaveAttribute('href', site + '/blog');
  const ld = page.locator('script[type="application/ld+json"]');
  await expect.poll(async () => (await ld.allTextContents()).join(' ')).not.toMatch(/"@type":"(BlogPosting|Article)"/);

  await page.getByRole('link', { name: 'Privacy', exact: true }).first().click();
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(page).toHaveTitle(/^Privacy Policy \| RosalyCares$/);
    await expect(page.locator(canonical)).toHaveCount(1);
    await expect(page.locator(canonical)).toHaveAttribute('href', site + '/privacy');
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', site + '/privacy');
    await expect.poll(async () => (await ld.allTextContents()).join(' ')).not.toMatch(/"@type":"(BlogPosting|Article|CollectionPage)"/);
  }

  await page.goBack(); // back to the blog index
  await expect(page.locator(canonical)).toHaveAttribute('href', site + '/blog');
  await page.goForward();
  await expect(page.locator(canonical)).toHaveAttribute('href', site + '/privacy');
});

test('home keeps one canonical and its own title after the app mounts; login has none', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/^Find a Care Provider in Santa Clara County \| RosalyCares$/);
  await expect(page.locator(canonical)).toHaveCount(1);
  await expect(page.locator(canonical)).toHaveAttribute('href', site + '/');
  await page.goto('/login');
  await expect(page).toHaveTitle(/^Log in · RosalyCares$/);
  await expect(page.locator(canonical)).toHaveCount(0);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, follow');
});
