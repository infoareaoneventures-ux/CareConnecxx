import { describe, it, expect, beforeEach } from "vitest";
import { applyPageHead, safeJsonForScript } from "./headManager";
import { BLOG_INDEX_PAGE, HOME_PAGE, JSONLD_SCRIPT_ID, PRIVACY_PAGE, appPage, articlePage } from "./publicPages";
import { blogArticles } from "./blogData";

// Public search fix (2027-01-02): the one head writer reconciles idempotently — the click path
// guide → guide → blog → privacy → app screen leaves nothing of the previous page behind.

const canonicals = () => Array.from(document.head.querySelectorAll('link[rel="canonical"]')).map(l => l.getAttribute("href"));
const meta = (sel: string) => document.head.querySelector(sel)?.getAttribute("content") ?? null;
const jsonLd = () => Array.from(document.head.querySelectorAll('script[type="application/ld+json"]')).map(s => s.textContent ?? "");

beforeEach(() => {
  // A head as the built home page ships it — plus a stray second canonical to prove de-duplication.
  document.head.innerHTML = `
    <meta charset="UTF-8" />
    <meta name="description" content="home" />
    <meta name="robots" content="index, follow" />
    <link rel="canonical" href="https://www.rosalycares.com/" />
    <link rel="canonical" href="https://www.rosalycares.com/stray" />
    <meta property="og:url" content="https://www.rosalycares.com/" />
    <meta name="twitter:site" content="@Eviacares" />
    <script type="application/ld+json" id="${JSONLD_SCRIPT_ID}">{"@type":"WebPage"}</script>
    <script type="application/ld+json" id="someone-elses">{"@type":"Other"}</script>
    <link rel="manifest" href="/manifest.json">
    <title>Find a Care Provider in Santa Clara County | RosalyCares</title>`;
});

describe("applyPageHead", () => {
  it("a guide: one canonical, its own title, og:type article, a BlogPosting — and the stray canonical is gone", () => {
    const respite = blogArticles.find(a => a.slug === "respite-care-santa-clara-county")!;
    applyPageHead(articlePage(respite));
    expect(canonicals()).toEqual(["https://www.rosalycares.com/blog/respite-care-santa-clara-county"]);
    expect(document.title).toBe("Respite Care in Santa Clara County: A Guide for Family Caregivers | RosalyCares");
    expect(meta('meta[property="og:type"]')).toBe("article");
    expect(meta('meta[property="og:url"]')).toBe("https://www.rosalycares.com/blog/respite-care-santa-clara-county");
    expect(meta('meta[name="robots"]')).toBe("index, follow");
    expect(document.getElementById(JSONLD_SCRIPT_ID)?.textContent).toContain('"BlogPosting"');
  });

  it("guide → dementia guide → blog index → privacy: each step owns the head, no stale article schema", () => {
    const [respite, dementia] = ["respite-care-santa-clara-county", "dementia-care-guide"].map(s => blogArticles.find(a => a.slug === s)!);
    applyPageHead(articlePage(respite));
    applyPageHead(articlePage(dementia));
    expect(document.title).toMatch(/^The Complete Guide to Dementia Care at Home \| RosalyCares$/);
    expect(canonicals()).toEqual(["https://www.rosalycares.com/blog/dementia-care-guide"]);

    applyPageHead(BLOG_INDEX_PAGE);
    expect(document.title).toBe("Senior Care Resources & Guides | RosalyCares");
    expect(canonicals()).toEqual(["https://www.rosalycares.com/blog"]);
    expect(jsonLd().join(" ")).not.toMatch(/"@type":"(BlogPosting|Article)"/);
    expect(jsonLd().join(" ")).toContain('"CollectionPage"');

    applyPageHead(PRIVACY_PAGE);
    expect(canonicals()).toEqual(["https://www.rosalycares.com/privacy"]);
    expect(meta('meta[property="og:url"]')).toBe("https://www.rosalycares.com/privacy");
    expect(meta('meta[name="description"]')).toMatch(/collects, uses and protects/);
    expect(jsonLd().join(" ")).not.toMatch(/BlogPosting|CollectionPage/);
  });

  it("an app screen (login): noindex, NO canonical, NO og:url, NO owned schema — the tab title still works", () => {
    applyPageHead(HOME_PAGE);
    applyPageHead(appPage("Log in · RosalyCares"));
    expect(document.title).toBe("Log in · RosalyCares");
    expect(meta('meta[name="robots"]')).toBe("noindex, follow");
    expect(canonicals()).toEqual([]);
    expect(meta('meta[property="og:url"]')).toBeNull();
    expect(document.getElementById(JSONLD_SCRIPT_ID)).toBeNull();
  });

  it("never touches what it does not own: the manifest link and another script stay; the unverified handle is removed", () => {
    applyPageHead(appPage("x"));
    expect(document.head.querySelector('link[rel="manifest"]')).not.toBeNull();
    expect(document.getElementById("someone-elses")).not.toBeNull();
    expect(meta('meta[name="twitter:site"]')).toBeNull();
  });

  it("is idempotent: applying the same page twice leaves exactly one of each managed tag", () => {
    applyPageHead(HOME_PAGE);
    applyPageHead(HOME_PAGE);
    expect(canonicals()).toHaveLength(1);
    expect(document.head.querySelectorAll('meta[property="og:title"]')).toHaveLength(1);
    expect(document.head.querySelectorAll(`#${JSONLD_SCRIPT_ID}`)).toHaveLength(1);
  });
});

describe("safeJsonForScript", () => {
  it("cannot close the script tag early", () => {
    const out = safeJsonForScript({ t: "</script><script>alert(1)</script>" });
    expect(out).not.toContain("</script");
    expect(JSON.parse(out).t).toBe("</script><script>alert(1)</script>");
  });
});
