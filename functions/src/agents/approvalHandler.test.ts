import { describe, it, expect, beforeEach, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  quickCompleteMock:    vi.fn(),
  sendMessageMock:      vi.fn(async () => undefined),
  handleToolCallMock:   vi.fn(async (_n: string, _i: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true })),
  handleToolCallForCaregiverMock: vi.fn(async (_n: string, _i: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true })),
  resolvePendingMock:   vi.fn(async () => undefined),
  claimPendingMock:     vi.fn(async () => "claimed"),
  logHealthcareAuditMock: vi.fn(),
  logAgentActionMock:   vi.fn(async () => undefined),
  createCaraOpsAlertMock: vi.fn(async () => true),
}));

vi.mock("../utils/openaiClient", () => ({ quickComplete: hoisted.quickCompleteMock }));
vi.mock("../linq/client", () => ({ sendMessage: hoisted.sendMessageMock }));
vi.mock("../mcp/server", () => ({
  handleToolCall: hoisted.handleToolCallMock,
  handleToolCallForCaregiver: hoisted.handleToolCallForCaregiverMock,
}));
vi.mock("./pendingActions", () => ({
  resolvePendingAction: hoisted.resolvePendingMock,
  claimPendingAction:   hoisted.claimPendingMock,
  logHealthcareAudit:   hoisted.logHealthcareAuditMock,
}));
vi.mock("../observability/actionLedger", () => ({ logAgentAction: hoisted.logAgentActionMock }));
vi.mock("../observability/caraOpsAlerts", () => ({ createCaraOpsAlert: hoisted.createCaraOpsAlertMock }));

import { classifyApproval, handlePendingApproval, handlePendingApprovals, isDeleteAccountPhrase, DELETE_ACCOUNT_PROMPT, DELETE_ACCOUNT_DECLINED, DELETE_ACCOUNT_DONE } from "./approvalHandler";

const makePending = (overrides: Record<string, unknown> = {}) => ({
  id:         "pa_42",
  phone:      "+15550001111",
  toolName:   "cancel_appointment",
  toolInput:  { appointmentId: "appt_123" },
  preview:    "Cancel appointment appt_123",
  proposedAt: new Date().toISOString(),
  expiresAt:  new Date(Date.now() + 15 * 60_000).toISOString(),
  status:     "awaiting" as const,
  ...overrides,
});

beforeEach(() => {
  hoisted.quickCompleteMock.mockReset();
  hoisted.sendMessageMock.mockClear();
  hoisted.handleToolCallMock.mockReset();
  hoisted.handleToolCallMock.mockResolvedValue({ success: true });
  hoisted.handleToolCallForCaregiverMock.mockReset();
  hoisted.handleToolCallForCaregiverMock.mockResolvedValue({ success: true });
  hoisted.resolvePendingMock.mockClear();
  hoisted.claimPendingMock.mockClear();
  hoisted.claimPendingMock.mockResolvedValue("claimed");
  hoisted.logAgentActionMock.mockClear();
  hoisted.createCaraOpsAlertMock.mockClear();
});

describe("classifyApproval", () => {
  it("classifies trivial YES words without an LLM call", async () => {
    for (const w of ["yes", "Y", "yeah", "go ahead", "do it", "confirm"]) {
      const got = await classifyApproval(w, "Cancel appointment");
      expect(got).toBe("YES");
    }
    expect(hoisted.quickCompleteMock).not.toHaveBeenCalled();
  });

  it("classifies trivial NO words without an LLM call", async () => {
    for (const w of ["no", "nope", "wait", "actually no", "never mind"]) {
      const got = await classifyApproval(w, "Cancel appointment");
      expect(got).toBe("NO");
    }
    expect(hoisted.quickCompleteMock).not.toHaveBeenCalled();
  });

  it("falls through to LLM for ambiguous replies and respects its decision", async () => {
    hoisted.quickCompleteMock.mockResolvedValueOnce("YES");
    expect(await classifyApproval("sounds right, let's do it", "Cancel appointment")).toBe("YES");

    hoisted.quickCompleteMock.mockResolvedValueOnce("NO");
    expect(await classifyApproval("actually I changed my mind", "Cancel appointment")).toBe("NO");

    hoisted.quickCompleteMock.mockResolvedValueOnce("QUESTION");
    expect(await classifyApproval("what time was that again?", "Cancel appointment")).toBe("QUESTION");
  });

  it("defaults to QUESTION on classifier failure (fail-safe — never auto-execute)", async () => {
    hoisted.quickCompleteMock.mockRejectedValueOnce(new Error("openai down"));
    expect(await classifyApproval("something ambiguous", "Cancel appointment")).toBe("QUESTION");
  });

  it("defaults to QUESTION on malformed LLM output", async () => {
    hoisted.quickCompleteMock.mockResolvedValueOnce("MAYBE_PROBABLY");
    expect(await classifyApproval("hmm", "Cancel appointment")).toBe("QUESTION");
  });
});

describe("handlePendingApproval", () => {
  it("YES path: executes the tool with _confirmedActionId, marks executed, and ACKs", async () => {
    hoisted.handleToolCallMock.mockResolvedValueOnce({ success: true, results: "ok" });
    const result = await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "yes",
      userId:  "user-1",
      pending: makePending(),
    });

    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).toHaveBeenCalledTimes(1);
    const [toolName, calledInput] = hoisted.handleToolCallMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(toolName).toBe("cancel_appointment");
    expect(calledInput._confirmedActionId).toBe("pa_42");
    expect(calledInput.phone).toBe("+15550001111");
    expect(calledInput.userId).toBe("user-1");
    expect(calledInput.appointmentId).toBe("appt_123");

    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_42", "executed", expect.objectContaining({
      executionPreview: expect.any(String),
    }));
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", "Done.");
  });

  it("YES path: marks failed and sends recovery ACK when the tool errors", async () => {
    hoisted.handleToolCallMock.mockResolvedValueOnce({ _toolError: true, message: "boom" });
    await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "go ahead",
      pending: makePending(),
    });
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_42", "failed", expect.any(Object));
    expect(hoisted.createCaraOpsAlertMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "cara_pending_action_failed",
      actionId: "pa_42",
      toolName: "cancel_appointment",
    }));
    expect(hoisted.logAgentActionMock).toHaveBeenCalledWith(expect.objectContaining({
      actionType: "pending_action",
      status: "failed",
      targetDocId: "pa_42",
    }));
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", expect.stringContaining("flagged it for review"));
  });

  it("NO path (trivial fast match): marks rejected, sends reassurance, does NOT execute", async () => {
    // "nevermind" is in the trivial fast-match set — no LLM call needed.
    const result = await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "nevermind",
      pending: makePending(),
    });
    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_42", "rejected");
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", expect.stringContaining("Got it"));
    expect(hoisted.quickCompleteMock).not.toHaveBeenCalled();
  });

  it("NO path (LLM-classified natural language): marks rejected without executing", async () => {
    // Compound phrases like "actually never mind" intentionally fall through
    // to the LLM rather than expanding the trivial set into ambiguous territory
    // (e.g. "never gonna give up", "no way you can find a caregiver" should NOT
    // match). The LLM is the safer arbiter for anything beyond bare keywords.
    hoisted.quickCompleteMock.mockResolvedValueOnce("NO");
    const result = await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "actually never mind, I changed my mind",
      pending: makePending(),
    });
    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_42", "rejected");
  });

  it("QUESTION path: falls through without resolving or executing", async () => {
    hoisted.quickCompleteMock.mockResolvedValueOnce("QUESTION");
    const result = await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "wait, what time was the original appointment?",
      pending: makePending(),
    });
    expect(result).toEqual({ outcome: "fallthrough", reason: "question" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).not.toHaveBeenCalled();
    expect(hoisted.sendMessageMock).not.toHaveBeenCalled();
  });

  it("routes care provider pendings through the care provider dispatcher", async () => {
    await handlePendingApproval({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "yes",
      userType: "caregiver",
      pending:  makePending({ toolName: "delete_reminder", toolInput: { reminderId: "r1" } }),
    });
    expect(hoisted.handleToolCallForCaregiverMock).toHaveBeenCalledTimes(1);
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
  });

  it("treats a tool throw as a failed execution rather than crashing", async () => {
    hoisted.handleToolCallMock.mockRejectedValueOnce(new Error("network"));
    const result = await handlePendingApproval({
      phone:   "+15550001111",
      chatId:  "chat_1",
      text:    "yes",
      pending: makePending(),
    });
    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_42", "failed", expect.any(Object));
  });
});

describe("handlePendingApprovals — batch confirmation", () => {
  // Newest-first, exactly as getAllPending returns: pa_2 was proposed after pa_1.
  const makeTwoPendings = () => [
    makePending({
      id:        "pa_2",
      toolName:  "cancel_subscription",
      toolInput: {},
      preview:   "Cancel RosalyCares subscription",
      proposedAt: new Date(Date.now() - 1_000).toISOString(),
    }),
    makePending({
      id:        "pa_1",
      toolName:  "cancel_appointment",
      toolInput: { appointmentId: "appt_1" },
      preview:   "Cancel appointment appt_1",
      proposedAt: new Date(Date.now() - 2_000).toISOString(),
    }),
  ];

  it("YES executes ALL pending actions sequentially, oldest first, each single-fire", async () => {
    const result = await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "yes",
      userId:   "user-1",
      pendings: makeTwoPendings(),
    });

    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).toHaveBeenCalledTimes(2);

    // Proposal order: pa_1 (cancel_appointment) before pa_2 (cancel_subscription).
    const calls = hoisted.handleToolCallMock.mock.calls as Array<[string, Record<string, unknown>]>;
    expect(calls[0][0]).toBe("cancel_appointment");
    expect(calls[0][1]._confirmedActionId).toBe("pa_1");
    expect(calls[1][0]).toBe("cancel_subscription");
    expect(calls[1][1]._confirmedActionId).toBe("pa_2");

    // Each action resolved through the single-fire transactional resolver —
    // a duplicate YES finds no awaiting docs and can't double-execute.
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_1", "executed", expect.any(Object));
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_2", "executed", expect.any(Object));
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", expect.stringContaining("Done"));
  });

  it("classifies the reply against a combined numbered preview of all actions", async () => {
    hoisted.quickCompleteMock.mockResolvedValueOnce("YES");
    await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "sounds right, do both of those",
      pendings: makeTwoPendings(),
    });
    const [systemPrompt] = hoisted.quickCompleteMock.mock.calls[0] as [string];
    expect(systemPrompt).toContain("1. Cancel appointment appt_1");
    expect(systemPrompt).toContain("2. Cancel RosalyCares subscription");
  });

  it("NO rejects ALL pending actions without executing any", async () => {
    const result = await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "no",
      pendings: makeTwoPendings(),
    });

    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_1", "rejected");
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_2", "rejected");
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", expect.stringContaining("Got it"));
  });

  it("QUESTION falls through without resolving or executing anything", async () => {
    hoisted.quickCompleteMock.mockResolvedValueOnce("QUESTION");
    const result = await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "wait, which appointment was that?",
      pendings: makeTwoPendings(),
    });

    expect(result).toEqual({ outcome: "fallthrough", reason: "question" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).not.toHaveBeenCalled();
    expect(hoisted.sendMessageMock).not.toHaveBeenCalled();
  });

  it("partial failure: still executes the rest and sends the recovery ACK", async () => {
    hoisted.handleToolCallMock
      .mockResolvedValueOnce({ _toolError: true, message: "boom" })
      .mockResolvedValueOnce({ success: true });
    await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "yes",
      pendings: makeTwoPendings(),
    });
    expect(hoisted.handleToolCallMock).toHaveBeenCalledTimes(2);
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_1", "failed",   expect.any(Object));
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_2", "executed", expect.any(Object));
    expect(hoisted.createCaraOpsAlertMock).toHaveBeenCalledTimes(1);
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", expect.stringContaining("flagged it for review"));
  });

  it("delegates to single-action handling when only one action is pending", async () => {
    const result = await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "yes",
      pendings: [makePending()],
    });
    expect(result).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).toHaveBeenCalledTimes(1);
    expect(hoisted.sendMessageMock).toHaveBeenCalledWith("chat_1", "Done."); // single-action ACK
  });

  it("falls through (expired) on an empty pendings array", async () => {
    const result = await handlePendingApprovals({
      phone:    "+15550001111",
      chatId:   "chat_1",
      text:     "yes",
      pendings: [],
    });
    expect(result).toEqual({ outcome: "fallthrough", reason: "expired" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
  });
});

// ── Account deletion (founder, 2026-10-03): only the exact phrase executes ──────
describe("delete_account — the exact phrase, never a casual yes", () => {
  const deletion = () => makePending({ id: "pa_del", toolName: "delete_account", toolInput: { userId: "u1" }, preview: "Permanently delete this RosalyCares account" });
  const sent = () => hoisted.sendMessageMock.mock.calls.map((c: any[]) => c[1]);

  it("isDeleteAccountPhrase accepts the phrase in any casing / punctuation and nothing else", () => {
    expect(isDeleteAccountPhrase("DELETE MY ACCOUNT")).toBe(true);
    expect(isDeleteAccountPhrase("  delete my account! ")).toBe(true);
    expect(isDeleteAccountPhrase("Delete  my account.")).toBe(true);
    expect(isDeleteAccountPhrase("yes")).toBe(false);
    expect(isDeleteAccountPhrase("delete my photo")).toBe(false);
    expect(isDeleteAccountPhrase("please delete my account")).toBe(false);
  });

  it("a casual yes does NOT delete: the account stays parked and the phrase + way out are texted", async () => {
    for (const word of ["yes", "ok", "sure", "go ahead"]) {
      const r = await handlePendingApproval({ phone: "+15550001111", chatId: "chat", text: word, userId: "u1", pending: deletion() });
      expect(r).toEqual({ outcome: "handled" });
    }
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
    expect(hoisted.handleToolCallForCaregiverMock).not.toHaveBeenCalled();
    expect(hoisted.resolvePendingMock).not.toHaveBeenCalled();
    expect(sent().every((m: string) => m === DELETE_ACCOUNT_PROMPT)).toBe(true);
    expect(DELETE_ACCOUNT_PROMPT).toContain("If you meant something else (a photo, a message, a job post), just tell me.");
  });

  it("a NO rejects it with the 'nothing was deleted' line; a question falls through to the agent", async () => {
    expect(await handlePendingApproval({ phone: "+15550001111", chatId: "chat", text: "no", userId: "u1", pending: deletion() })).toEqual({ outcome: "handled" });
    expect(hoisted.resolvePendingMock).toHaveBeenCalledWith("pa_del", "rejected");
    expect(sent().at(-1)).toBe(DELETE_ACCOUNT_DECLINED);
    hoisted.quickCompleteMock.mockResolvedValueOnce("QUESTION");
    expect(await handlePendingApproval({ phone: "+15550001111", chatId: "chat", text: "what happens to my bookings?", userId: "u1", pending: deletion() })).toEqual({ outcome: "fallthrough", reason: "question" });
    expect(hoisted.handleToolCallMock).not.toHaveBeenCalled();
  });

  it("the exact phrase executes the deletion and acks with the deletion line", async () => {
    const r = await handlePendingApproval({ phone: "+15550001111", chatId: "chat", text: "DELETE MY ACCOUNT", userId: "u1", pending: deletion() });
    expect(r).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock).toHaveBeenCalledTimes(1);
    expect(hoisted.handleToolCallMock.mock.calls[0][0]).toBe("delete_account");
    expect(sent().at(-1)).toBe(DELETE_ACCOUNT_DONE);
  });

  it("with other actions pending, a batch yes runs the others and leaves the deletion parked; the phrase runs only the deletion", async () => {
    const other = makePending({ id: "pa_other", toolName: "cancel_appointment", preview: "Cancel appointment appt_123" });
    const r = await handlePendingApprovals({ phone: "+15550001111", chatId: "chat", text: "yes", userId: "u1", pendings: [other, deletion()] });
    expect(r).toEqual({ outcome: "handled" });
    expect(hoisted.handleToolCallMock.mock.calls.map((c: any[]) => c[0])).toEqual(["cancel_appointment"]);
    expect(sent().at(-1)).toBe(DELETE_ACCOUNT_PROMPT);
    hoisted.handleToolCallMock.mockClear(); hoisted.sendMessageMock.mockClear();
    await handlePendingApprovals({ phone: "+15550001111", chatId: "chat", text: "delete my account", userId: "u1", pendings: [other, deletion()] });
    expect(hoisted.handleToolCallMock.mock.calls.map((c: any[]) => c[0])).toEqual(["delete_account"]);
    expect(sent().at(-1)).toBe(DELETE_ACCOUNT_DONE);
  });
});
