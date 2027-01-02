import { describe, it, expect } from "vitest";
import { blogArticles } from "./blogData";
import { parseArticleBody } from "./blogFormat";
import { HOME_PAGE, PRIVACY_PAGE, articlePage } from "./publicPages";
import {
  APP_SHELL_PAGE, HEAD_END, HEAD_START, NOT_FOUND_BODY, NOT_FOUND_PAGE, escapeHtml, renderArticleHtml, renderBlogIndexHtml,
  renderDocument, renderHeadBlock,
} from "./publicHtml";

// Public search fix (2027-01-02): the static HTML the build writes for each public page.

const TEMPLATE = `<!DOCTYPE html><html><head><meta charset="UTF-8" />
${HEAD_START}
    <meta name="description" content="old" />
    <title>old</title>
${HEAD_END}
<link rel="manifest" href="/manifest.json"><script type="module" src="/assets/index-abc.js"></script></head>
<body><div id="root"></div></body></html>`;

const respite = blogArticles.find(a => a.slug === "respite-care-santa-clara-county")!;
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

describe("renderDocument", () => {
  it("replaces only the managed block and keeps the hashed script, the manifest and the charset", () => {
    const doc = renderDocument(TEMPLATE, articlePage(respite));
    expect(doc).toContain('src="/assets/index-abc.js"');
    expect(doc).toContain('rel="manifest"');
    expect(doc).toContain('<meta charset="UTF-8" />');
    expect(doc).not.toContain("<title>old</title>");
    expect(count(doc, /rel="canonical"/g)).toBe(1);
    expect(doc).toContain('<link rel="canonical" href="https://www.rosalycares.com/blog/respite-care-santa-clara-county" />');
    expect(doc).toContain("<title>Respite Care in Santa Clara County: A Guide for Family Caregivers | RosalyCares</title>");
    expect(count(doc, /<title>/g)).toBe(1);
    expect(count(doc, /name="description"/g)).toBe(1);
    expect(count(doc, /property="og:url"/g)).toBe(1);
  });

  it("puts the guide's text inside the root so the heading and body arrive before JavaScript runs", () => {
    const doc = renderDocument(TEMPLATE, articlePage(respite), renderArticleHtml(respite, blogArticles));
    expect(doc).toContain("<h1>Respite Care in Santa Clara County: A Guide for Family Caregivers</h1>");
    expect(doc).toContain("What Is Respite Care?");
    expect(count(doc, /<h1>/g)).toBe(1);
    expect(doc).toContain('href="/blog/dementia-care-guide"'); // the other guides are linked without JS
  });

  it("refuses a template that lost a marker, has it twice, or has no empty root", () => {
    expect(() => renderDocument(TEMPLATE.replace(HEAD_END, ""), HOME_PAGE)).toThrow(/missing/);
    expect(() => renderDocument(TEMPLATE + HEAD_START, HOME_PAGE)).toThrow(/more than once/);
    expect(() => renderDocument(TEMPLATE.replace('<div id="root"></div>', '<div id="root">x</div>'), HOME_PAGE, "<p>b</p>")).toThrow(/empty/);
  });

  it("the app shell: noindex, follow, no canonical, no og:url, no schema; the 404 page likewise, with its message", () => {
    const shell = renderDocument(TEMPLATE, APP_SHELL_PAGE);
    expect(shell).toContain('<meta name="robots" content="noindex, follow" />');
    expect(shell).not.toContain('rel="canonical"');
    expect(shell).not.toContain('property="og:url"');
    expect(shell).not.toContain("application/ld+json");
    const notFound = renderDocument(TEMPLATE, NOT_FOUND_PAGE, NOT_FOUND_BODY);
    expect(notFound).toContain("<h1>Page not found</h1>");
    expect(notFound).toContain('content="noindex, follow"');
  });

  it("a legal page carries its own head and an empty root (the policy text stays React-rendered)", () => {
    const doc = renderDocument(TEMPLATE, PRIVACY_PAGE);
    expect(doc).toContain('href="https://www.rosalycares.com/privacy"');
    expect(doc).toContain('<div id="root"></div>');
  });
});

describe("escaping", () => {
  it("HTML text and attributes", () => {
    expect(escapeHtml(`Tom & Jerry <b>"hi" 'there' $5`)).toBe("Tom &amp; Jerry &lt;b&gt;&quot;hi&quot; &#39;there&#39; $5");
  });
  it("JSON-LD inside the head block cannot close the script tag", () => {
    const page = { ...HOME_PAGE, jsonLd: { "@type": "WebPage", name: "</script><script>x" } };
    const block = renderHeadBlock(page);
    expect(count(block, /<\/script>/g)).toBe(1);
  });
  it("article text with quotes, ampersands and angle brackets survives as text", () => {
    const article = { ...respite, title: `Mom & Dad's "care" <plan>`, intro: "a < b & c", sections: [{ heading: "H <1>", body: "**Label:** x & y\n\nplain <p>" }] };
    const html = renderArticleHtml(article, [article]);
    expect(html).toContain("Mom &amp; Dad&#39;s &quot;care&quot; &lt;plan&gt;");
    expect(html).toContain("<h2>H &lt;1&gt;</h2>");
    expect(html).toContain("<strong>Label:</strong> x &amp; y");
    expect(html).toContain("<p>plain &lt;p&gt;</p>");
    expect(html).not.toContain("<plan>");
  });
});

describe("the blog index HTML", () => {
  it("lists every guide, newest first, with its link", () => {
    const html = renderBlogIndexHtml(blogArticles);
    for (const a of blogArticles) expect(html).toContain(`href="/blog/${a.slug}"`);
    expect(html.indexOf("respite-care-santa-clara-county")).toBeLessThan(html.indexOf("senior-care-cost-san-jose-2026"));
    expect(html).toContain("<h1>Senior Care Guides</h1>");
  });
});

describe("parseArticleBody (shared with the React view)", () => {
  it("labeled lines become label + text, plain paragraphs keep no Markdown markers", () => {
    const blocks = parseArticleBody("Intro **bold** text.\n\n**Companion/Basic Care:** $22–$27/hr\n**Personal Care:** $26/hr\n\nLast.");
    expect(blocks).toEqual([
      { kind: "paragraph", text: "Intro bold text." },
      { kind: "labeled", items: [{ label: "Companion/Basic Care", text: "$22–$27/hr" }, { label: "Personal Care", text: "$26/hr" }] },
      { kind: "paragraph", text: "Last." },
    ]);
  });
  it("no guide paragraph ends up with a double colon or a literal ** marker", () => {
    for (const a of blogArticles) for (const s of a.sections) for (const b of parseArticleBody(s.body)) {
      if (b.kind === "paragraph") { expect(b.text).not.toContain("**"); }
      else for (const i of b.items) { expect(i.label).not.toMatch(/:$/); expect(i.text).not.toContain("**"); }
    }
  });
});
