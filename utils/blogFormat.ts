// How a guide's section body turns into paragraphs — ONE parser for the React article view and the
// static HTML the build writes (public search fix, 2027-01-02), so both render the same text.
//
// A section body is paragraphs separated by blank lines. A paragraph whose lines start with
// "**Label:**" is a labeled list: each line becomes "Label: rest". Everything else is a plain paragraph.
// Stray Markdown markers never reach the reader.

export type ArticleBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'labeled'; items: Array<{ label: string; text: string }> };

const LABELED_LINE = /^\*\*(.+?)\*\*:?\s*(.*)$/;

export function parseArticleBody(body: string): ArticleBlock[] {
  const blocks: ArticleBlock[] = [];
  for (const para of body.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('**') && trimmed.includes(':**')) {
      const items: Array<{ label: string; text: string }> = [];
      for (const line of trimmed.split('\n')) {
        const m = line.match(LABELED_LINE);
        if (m) items.push({ label: m[1].replace(/:$/, ''), text: m[2] });
        else if (line.trim()) items.push({ label: '', text: line.trim() });
      }
      blocks.push({ kind: 'labeled', items });
    } else {
      blocks.push({ kind: 'paragraph', text: trimmed.replace(/\*\*/g, '') });
    }
  }
  return blocks;
}
