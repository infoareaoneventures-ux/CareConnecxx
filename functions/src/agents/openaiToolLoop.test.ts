import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { __test__, callOpenAiAgentTurn } from "./openaiToolLoop";

describe("openaiToolLoop", () => {
  it("converts Anthropic tool results into OpenAI tool messages", () => {
    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: "Book care" },
      {
        role: "assistant",
        content: [{
          type: "tool_use",
          id: "call_1",
          name: "get_caregiver_booking_rate",
          input: { caregiverId: "cg1" },
        }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call_1",
          content: "Rate is $30/hr",
        }],
      },
    ];

    expect(__test__.convertAnthropicMessages(messages)).toEqual([
      { role: "user", content: "Book care" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: {
            name: "get_caregiver_booking_rate",
            arguments: "{\"caregiverId\":\"cg1\"}",
          },
        }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Rate is $30/hr" },
    ]);
  });

  it("returns Anthropic-shaped tool_use blocks for the existing RosalyCares loop", async () => {
    const create = vi.fn(async () => ({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{
            id: "call_abc",
            type: "function",
            function: {
              name: "get_care_plan",
              arguments: "{\"seniorId\":\"senior-1\"}",
            },
          }],
        },
      }],
    }));

    const result = await callOpenAiAgentTurn({
      client: { chat: { completions: { create } } } as any,
      model: "gpt-4o",
      maxTokens: 200,
      system: "You are RosalyCares.",
      tools: [{
        name: "get_care_plan",
        description: "Read care plan",
        input_schema: { type: "object", properties: { seniorId: { type: "string" } } },
      } as any],
      toolChoice: "auto",
      messages: [{ role: "user", content: "How is mom?" }],
    });

    expect(result.stop_reason).toBe("tool_use");
    expect(result.content).toEqual([{
      type: "tool_use",
      id: "call_abc",
      name: "get_care_plan",
      input: { seniorId: "senior-1" },
    }]);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-4o",
      max_tokens: 200,
      tool_choice: "auto",
    }), expect.any(Object));
  });

  it("uses max_completion_tokens for GPT-5-family agent models", async () => {
    const create = vi.fn(async (..._args: unknown[]) => ({
      choices: [{
        finish_reason: "stop",
        message: { content: "Done.", tool_calls: [] },
      }],
    }));

    await callOpenAiAgentTurn({
      client: { chat: { completions: { create } } } as any,
      model: "gpt-5.4",
      maxTokens: 300,
      system: "You are RosalyCares.",
      tools: [],
      toolChoice: "auto",
      messages: [{ role: "user", content: "Hi" }],
    });

    expect(create.mock.calls[0][0]).toMatchObject({
      model: "gpt-5.4",
      max_completion_tokens: 300,
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty("max_tokens");
  });

  it("caps the tool array at OpenAI's 128-tool limit, keeping core tools", () => {
    const makeTool = (name: string) => ({
      name,
      description: `d-${name}`,
      input_schema: { type: "object", properties: {} },
    }) as any;
    // 150 filler tools with send_onboarding_link (core) buried at the END —
    // naive truncation would drop it.
    const tools = [
      ...Array.from({ length: 149 }, (_, i) => makeTool(`filler_tool_${i}`)),
      makeTool("send_onboarding_link"),
    ];

    const capped = __test__.capToolsForOpenAi(tools);
    expect(capped.length).toBe(__test__.OPENAI_MAX_TOOLS);
    expect(capped.map((t: any) => t.name)).toContain("send_onboarding_link");
  });

  it("leaves tool arrays at or under the cap untouched", () => {
    const tools = Array.from({ length: 128 }, (_, i) => ({
      name: `t${i}`,
      description: "d",
      input_schema: { type: "object", properties: {} },
    })) as any[];
    expect(__test__.capToolsForOpenAi(tools)).toBe(tools);
  });

  it("omits OpenAI tools fields when no active tools are available", async () => {
    const create = vi.fn(async (..._args: unknown[]) => ({
      choices: [{
        finish_reason: "stop",
        message: { content: "I can help with that.", tool_calls: [] },
      }],
    }));

    await callOpenAiAgentTurn({
      client: { chat: { completions: { create } } } as any,
      model: "gpt-4o",
      maxTokens: 200,
      system: "You are RosalyCares.",
      tools: [],
      toolChoice: "auto",
      messages: [{ role: "user", content: "Hi" }],
    });

    expect(create.mock.calls[0][0]).not.toHaveProperty("tools");
    expect(create.mock.calls[0][0]).not.toHaveProperty("tool_choice");
  });
});
