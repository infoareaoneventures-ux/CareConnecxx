import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { blogArticles } from "./blogData";
import {
  HOME_PAGE, BLOG_INDEX_PAGE, PRIVACY_PAGE, TERMS_PAGE, PUBLIC_ORIGIN, appPage, articlePage, canonicalPath, canonicalUrl,
  indexablePages, publicPageFor, renderSitemapXml, sitemapPaths,
} from "./publicPages";
import { HEAD_END, HEAD_START, renderHeadBlock } from "./publicHtml";

// Public search fix (2027-01-02): one owner of every public page's head, read by the build and the app.

describe("canonical paths", () => {
  it.each([
    ["/", "/"], ["", "/"], ["/blog/", "/blog"], ["/blog?x=1#y", "/blog"], ["//blog//", "/blog"],
    ["/blog/respite-care-santa-clara-county/", "/blog/respite-care-santa-clara-county"], ["/privacy/?utm=1", "/privacy"],
  ])("%s → %s", (input, expected) => {
    expect(canonicalPath(input)).toBe(expected);
    expect(canonicalUrl(input)).toBe(PUBLIC_ORIGIN + expected);
  });
});

describe("the nine indexable pages", () => {
  const expected = [
    "/", "/blog",
    "/blog/senior-care-cost-san-jose-2026", "/blog/signs-parent-needs-in-home-care", "/blog/caregiver-interview-questions",
    "/blog/dementia-care-guide", "/blog/respite-care-santa-clara-county",
    "/privacy", "/terms",
  ];

  it("are exactly these, in sitemap order, the guides derived from the article source", () => {
    expect(sitemapPaths()).toEqual(expected);
    expect(indexablePages().filter(p => p.article)).toHaveLength(blogArticles.length);
  });

  it.each(expected)("%s resolves to itself, with or without a trailing slash or query", (p) => {
    const page = publicPageFor(p);
    expect(page?.path).toBe(p);
    expect(publicPageFor(p + "/")?.path).toBe(p);
    expect(publicPageFor(p + "?ref=x")?.path).toBe(p);
    expect(page?.robots).toBe("index, follow");
    expect(page?.title.endsWith("| RosalyCares")).toBe(true);
    expect(page?.jsonLd).toBeTruthy();
  });

  it.each(["/login", "/start", "/start?role=client", "/client/dashboard", "/blog/not-a-guide", "/p/abc", "/nope"])(
    "%s is an app screen (no public page)", (p) => { expect(publicPageFor(p)).toBeNull(); });

  it("an app screen is noindex with no canonical and no schema", () => {
    const page = appPage("Log in · RosalyCares");
    expect(page.path).toBe("");
    expect(page.robots).toBe("noindex, follow");
    expect(page.jsonLd).toBeNull();
  });
});

describe("a guide's page", () => {
  const respite = blogArticles.find(a => a.slug === "respite-care-santa-clara-county")!;
  const page = articlePage(respite);
  const graph = (page.jsonLd as { "@graph": Array<Record<string, unknown>> })["@graph"];
  const posting = graph.find(n => n["@type"] === "BlogPosting")!;

  it("uses the exact title plus one brand suffix and og:type article", () => {
    expect(page.title).toBe("Respite Care in Santa Clara County: A Guide for Family Caregivers | RosalyCares");
    expect(page.ogType).toBe("article");
    expect(page.description).toBe(respite.metaDescription);
  });

  it("the BlogPosting's url, mainEntityOfPage and the canonical are the same address; dates are the real publish date only", () => {
    const url = `${PUBLIC_ORIGIN}/blog/respite-care-santa-clara-county`;
    expect(posting.url).toBe(url);
    expect((posting.mainEntityOfPage as { "@id": string })["@id"]).toBe(url);
    expect(canonicalUrl(page.path)).toBe(url);
    expect(posting.datePublished).toBe(respite.publishDate);
    expect(posting).not.toHaveProperty("dateModified"); // no invented update dates
    expect(graph.some(n => n["@type"] === "BreadcrumbList")).toBe(true);
  });
});

describe("home, blog index and legal", () => {
  it("home has Organization + WebSite + WebPage and no SearchAction pointing at signup", () => {
    const types = (HOME_PAGE.jsonLd as { "@graph": Array<{ "@type": string }> })["@graph"].map(n => n["@type"]);
    expect(types).toEqual(expect.arrayContaining(["Organization", "WebSite", "WebPage"]));
    expect(JSON.stringify(HOME_PAGE.jsonLd)).not.toContain("SearchAction");
  });
  it("the blog index is a CollectionPage; legal pages carry a WebPage and their own description", () => {
    expect(JSON.stringify(BLOG_INDEX_PAGE.jsonLd)).toContain('"CollectionPage"');
    expect(PRIVACY_PAGE.description).toMatch(/collects, uses and protects/);
    expect(TERMS_PAGE.description).toMatch(/bookings, payments, cancellations/);
  });
});

describe("sitemap.xml", () => {
  const xml = renderSitemapXml();
  it("is well-formed, namespaced, and lists each indexable page exactly once — nothing else", () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    expect(locs).toEqual(sitemapPaths().map(p => PUBLIC_ORIGIN + p));
    expect(new Set(locs).size).toBe(locs.length);
    expect(xml).not.toMatch(/lastmod/);
  });
});

describe("index.html carries the generated home head between the markers", () => {
  it("so the template in the repo, the dev server and the built home page all agree", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8").replace(/\r\n/g, "\n");
    const start = html.indexOf(HEAD_START);
    const end = html.indexOf(HEAD_END);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const inTemplate = html.slice(start, end + HEAD_END.length).replace(/^\s+/gm, "");
    const generated = renderHeadBlock(HOME_PAGE).replace(/^\s+/gm, "");
    expect(inTemplate).toBe(generated);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).not.toContain("@Eviacares");
  });
});
