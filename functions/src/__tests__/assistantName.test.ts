import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { CARE_PROVIDER_TERM_RULE } from "../agents/terminology";

// Founders, 2026-12-18: the assistant's own name is "Rosaly". RosalyCares stays the company and the website, so
// "RosalyCares:" notice prefixes, page titles and links are untouched; only the places it names ITSELF change.
const SRC = path.resolve(__dirname, "..");
const SELF_NAMED = /\b(?:I'm|I am|It's|Soy|soy|this is|This is|You are|You ARE|you are|named|introduce yourself as) RosalyCares\b/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "node_modules" ? [] : sources(full);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [full] : [];
  });
}

describe("the assistant calls itself Rosaly", () => {
  it("no fixed text or prompt names it RosalyCares", () => {
    const offenders = sources(SRC).flatMap((f) =>
      fs.readFileSync(f, "utf8").split("\n").map((line, i) => (SELF_NAMED.test(line) ? `${path.relative(SRC, f)}:${i + 1}` : null)).filter(Boolean));
    expect(offenders).toEqual([]);
  });

  it("every user-facing prompt is told its name", () => {
    expect(CARE_PROVIDER_TERM_RULE).toContain("Your name is Rosaly");
    expect(CARE_PROVIDER_TERM_RULE).toContain("RosalyCares is the company");
  });
});
