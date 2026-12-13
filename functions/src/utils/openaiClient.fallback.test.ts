import { describe, it, expect, vi, beforeEach } from "vitest";

// Control the OpenAI client's create() and the Anthropic retry helper so we can
// drive each provider's success/failure independently.
const openaiCreate = vi.fn();
vi.mock("openai", () => ({
  default: class FakeOpenAI {
    chat = { completions: { create: (...args: unknown[]) => openaiCreate(...args) } };
  },
}));

// langsmith wraps the OpenAI client for tracing — pass it through unchanged so
// the FakeOpenAI mock's chat.completions.create remains intact.
vi.mock("langsmith/wrappers/openai", () => ({ wrapOpenAI: (client: unknown) => client }));

const callClaudeWithRetry = vi.fn();
vi.mock("./claudeRetry", () => ({
  callClaudeWithRetry: (...args: unknown[]) => callClaudeWithRetry(...args),
}));

// quickComplete is imported lazily inside beforeEach (after vi.resetModules)
// so the _sharedClient singleton in openaiClient.ts is rebuilt fresh each test.
let quickComplete: (s: string, u: string, o?: { maxTokens?: number; model?: string; signal?: AbortSignal }) => Promise<string>;

const OK_OPENAI = { choices: [{ message: { content: "  openai-result  " } }] };
const OK_ANTHROPIC = { content: [{ type: "text", text: "anthropic-result" }] };

describe("quickComplete cross-provider fallback", () => {
  beforeEach(async () => {
    openaiCreate.mockReset();
    callClaudeWithRetry.mockReset();
    // Set both so getOpenAIClient never logs its missing-key warning, keeping
    // the fallback-log assertion below clean.
    process.env.OPENAI_API_KEY = "test-openai";
    process.env.ANTHROPIC_API_KEY = "test-anthropic";
    // Reset module registry so _sharedClient singleton is re-created with the
    // current mock each test (avoids cross-test singleton contamination).
    vi.resetModules();
    ({ quickComplete } = await import("./openaiClient"));
  });

  it("returns the OpenAI result and never calls Anthropic on success", async () => {
    openaiCreate.mockResolvedValue(OK_OPENAI);
    const out = await quickComplete("sys", "user");
    expect(out).toBe("openai-result");
    expect(callClaudeWithRetry).not.toHaveBeenCalled();
  });

  it("falls back to Anthropic Haiku when OpenAI throws", async () => {
    openaiCreate.mockRejectedValue(new Error("openai down"));
    callClaudeWithRetry.mockResolvedValue(OK_ANTHROPIC);

    const out = await quickComplete("sys", "user", { maxTokens: 5 });

    expect(out).toBe("anthropic-result");
    expect(callClaudeWithRetry).toHaveBeenCalledTimes(1);
    const params = callClaudeWithRetry.mock.calls[0][1] as {
      model: string; system: string; max_tokens: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(params.model).toContain("haiku");
    expect(params.system).toBe("sys");
    expect(params.max_tokens).toBe(32); // a tiny allowance is raised so a fenced answer still fits
    expect(params.messages[0]).toMatchObject({ role: "user", content: "user" });
  });

  // Live 2026-12-12 (OpenAI out of credits): the backup wraps one-value answers in a code fence, which the flows'
  // exact-value parsers ("13:08") cannot read.
  it.each([
    ["```\n13:08\n```", "13:08"],
    ['```json\n{"end": "1:08"}\n```', '{"end": "1:08"}'],
    ["YES", "YES"],
    ["Use ```a``` here", "Use ```a``` here"],
  ])("gives callers the bare value from the backup: %j", async (reply, expected) => {
    openaiCreate.mockRejectedValue(new Error("429 no credits remaining"));
    callClaudeWithRetry.mockResolvedValue({ content: [{ type: "text", text: reply }] });
    expect(await quickComplete("sys", "user")).toBe(expected);
  });

  it("propagates the original error when ANTHROPIC_API_KEY is unset", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    openaiCreate.mockRejectedValue(new Error("openai down"));
    await expect(quickComplete("sys", "user")).rejects.toThrow("openai down");
    expect(callClaudeWithRetry).not.toHaveBeenCalled();
  });

  it("propagates when both providers fail so the caller fail-safe triggers", async () => {
    openaiCreate.mockRejectedValue(new Error("openai down"));
    callClaudeWithRetry.mockRejectedValue(new Error("anthropic down"));
    await expect(quickComplete("sys", "user")).rejects.toThrow("anthropic down");
  });

  it("does not fall back when the caller aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    openaiCreate.mockRejectedValue(new Error("aborted"));
    await expect(
      quickComplete("sys", "user", { signal: ctrl.signal })
    ).rejects.toThrow();
    expect(callClaudeWithRetry).not.toHaveBeenCalled();
  });

  it("logs the cara.llm.fallback activation marker exactly once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openaiCreate.mockRejectedValue(new Error("openai down"));
    callClaudeWithRetry.mockResolvedValue(OK_ANTHROPIC);

    await quickComplete("sys", "user");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("cara.llm.fallback");
    warn.mockRestore();
  });
});
