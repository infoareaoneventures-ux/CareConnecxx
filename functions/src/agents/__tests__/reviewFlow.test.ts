// The Leave a Review modal in text — same fields, same limits, same document.
import { describe, it, expect, vi } from "vitest";

vi.mock("firebase-admin", () => ({ firestore: Object.assign(() => ({ collection: () => ({ doc: () => ({ collection: () => ({}) }) }) }), { FieldValue: { delete: () => "__del__", serverTimestamp: () => "__ts__" } }) }));
vi.mock("../../linq/client", () => ({ sendMessage: vi.fn() }));
vi.mock("../../utils/openaiClient", () => ({ quickComplete: vi.fn() }));
vi.mock("../stepHandler", () => ({ isBackOutRequest: vi.fn(), TRIVIAL_CONFIRM_WORDS: new Set(["YES"]), isQuestionOrOther: vi.fn(), answerMidFlow: vi.fn() }));
vi.mock("../caregiverProfilePage", () => ({ readCaregiverProfilePage: vi.fn() }));
vi.mock("../../config/appUrl", () => ({ getAppUrl: () => "https://rosalycares.com" }));

import { validateComment, isValidRating, buildReviewRecap, reviewDocFor, REVIEW_COMMENT_MAX, RATING_QUESTION, RECOMMEND_QUESTION } from "../reviewFlow";
import { firstVisitReviewPromptLine, firstVisitReviewNotification, freshReviewPromptCaregiver, classifyReviewPromptReply, handleReviewPromptReply } from "../reviewPrompt";

describe("the modal's field rules", () => {
  it("rating is an integer 1–5", () => {
    expect(isValidRating(5)).toBe(true);
    expect(isValidRating(0)).toBe(false);
    expect(isValidRating(6)).toBe(false);
    expect(isValidRating(4.5)).toBe(false);
    expect(isValidRating("5")).toBe(false);
  });
  it("comment needs 10 characters and caps at 250 (the modal's counter and maxLength)", () => {
    expect(validateComment("  Great!  ")).toEqual({ ok: false, reason: "too_short" });
    expect(validateComment("Great with my dad")).toEqual({ ok: true, comment: "Great with my dad" });
    expect(validateComment("x".repeat(REVIEW_COMMENT_MAX + 1))).toEqual({ ok: false, reason: "too_long" });
  });
  it("questions follow the modal's order and use the first name", () => {
    expect(RATING_QUESTION("Basra Ali")).toBe("How was your experience with Basra? Overall rating, 1 to 5 stars.");
    expect(RECOMMEND_QUESTION("Basra Ali")).toBe("Would you recommend Basra?");
  });
});

describe("recap + document", () => {
  const data = { caregiverId: "cg1", caregiverName: "Basra Ali", rating: 5, categories: { punctuality: 5, professionalism: 4, communication: 0, careQuality: 5 }, comment: "Kind and always on time", wouldRecommend: true };
  it("recap shows every field the modal has, skipped categories as Skipped", () => {
    const r = buildReviewRecap(data);
    expect(r).toContain("Overall: ★★★★★ (5/5)");
    expect(r).toContain("By category: Punctuality 5 · Professionalism 4 · Quality of Care 5");
    expect(r).toContain('Your review: "Kind and always on time"');
    expect(r).toContain("Would recommend: Yes");
    expect(buildReviewRecap({ ...data, categories: undefined })).toContain("By category: Skipped");
  });
  it("writes exactly LeaveReviewModal's document", () => {
    const doc = reviewDocFor({ clientId: "c1", clientName: "Hamse M", clientPhotoURL: null, caregiverId: "cg1", caregiverName: "Basra Ali", rating: 5, comment: "Kind and always on time", categories: data.categories, wouldRecommend: true, nowIso: "2026-09-19T10:00:00.000Z", serverTimestamp: "__ts__" });
    expect(Object.keys(doc)).toEqual(["clientId", "clientName", "clientPhotoURL", "caregiverId", "caregiverName", "rating", "comment", "categories", "wouldRecommend", "wouldRehire", "isPublic", "createdAt", "timestamp"]);
    expect(doc).toMatchObject({ wouldRehire: true, isPublic: true, createdAt: "2026-09-19T10:00:00.000Z", timestamp: "__ts__" });
    // No Evia-only markers (the old tool stamped source: cara_sms and appointmentId).
    expect(doc).not.toHaveProperty("source");
    expect(doc).not.toHaveProperty("appointmentId");
  });
});

describe("first-visit prompt", () => {
  it("recap line and bell copy name the care provider by first name", () => {
    expect(firstVisitReviewPromptLine("Basra Ali")).toContain("This was your first visit with Basra — want to leave a review? Reply with 1 to 5 stars");
    expect(firstVisitReviewNotification("Basra Ali", "cg1", "s1")).toEqual({ type: "review_prompt", title: "How was your first visit?", body: "Leave a review for Basra — it helps other families choose.", data: { caregiverId: "cg1", shiftId: "s1" } });
  });
  it("the anchor is fresh for 24h", () => {
    const now = Date.parse("2026-09-19T12:00:00Z");
    const s = { pendingReviewPromptCaregiverId: "cg1", pendingReviewPromptCaregiverName: "Basra Ali", pendingReviewPromptSetAt: "2026-09-19T00:00:00Z" };
    expect(freshReviewPromptCaregiver(s, now)).toEqual({ caregiverId: "cg1", caregiverName: "Basra Ali" });
    expect(freshReviewPromptCaregiver({ ...s, pendingReviewPromptSetAt: "2026-09-17T00:00:00Z" }, now)).toBeNull();
    expect(freshReviewPromptCaregiver({}, now)).toBeNull();
  });
  it("classifies through the model, never regex: a star count starts with the rating, no thanks declines, anything else passes through", async () => {
    const complete = async (_s: string, u: string) => u === "5" ? '{"action":"start","rating":5}' : u === "no thanks" ? '{"action":"decline","rating":null}' : '{"action":"other","rating":null}';
    expect(await classifyReviewPromptReply("5", complete)).toEqual({ kind: "start", rating: 5 });
    expect(await classifyReviewPromptReply("no thanks", complete)).toEqual({ kind: "decline" });
    expect(await classifyReviewPromptReply("when is the next visit", complete)).toEqual({ kind: "other" });
    // 2026-10-12 live: "Also decline Imran" was swallowed by the review prompt as a decline of the review.
    let system = "";
    await classifyReviewPromptReply("Also decline Imran", async (sys, _u) => { system = sys; return '{"action":"other","rating":null}'; });
    expect(system).toContain('"decline" = ONLY a reply about the review itself');
    expect(system).toContain("ANY reply that names a person or asks to decline, cancel, book, interview or change something");
  });
  it("a newer pending confirmation owns a YES: the review prompt steps aside (live 2026-11-18, a payment approval's YES started a review)", async () => {
    const session = { userId: "c1", pendingReviewPromptCaregiverId: "cg1", pendingReviewPromptCaregiverName: "Basra Ali", pendingReviewPromptSetAt: new Date().toISOString() };
    const deps = { startReviewFlow: vi.fn(async () => ({ started: true })), sendMessage: vi.fn(async () => undefined), clearAnchor: vi.fn(async () => undefined), classify: vi.fn(), hasNewerPendingConfirmation: vi.fn(async () => true) };
    deps.classify.mockResolvedValue({ kind: "start", rating: null });
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "YES", session }, deps)).toBe(false);
    expect(deps.startReviewFlow).not.toHaveBeenCalled();
    expect(deps.classify).not.toHaveBeenCalled();
    deps.hasNewerPendingConfirmation.mockResolvedValueOnce(false);
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "YES", session }, deps)).toBe(true);
    expect(deps.startReviewFlow).toHaveBeenCalledTimes(1);
  });
  it("a star reply starts the review flow with the rating prefilled; a decline clears the anchor; other turns are not consumed", async () => {
    const session = { userId: "c1", pendingReviewPromptCaregiverId: "cg1", pendingReviewPromptCaregiverName: "Basra Ali", pendingReviewPromptSetAt: new Date().toISOString() };
    const deps = { startReviewFlow: vi.fn(async () => ({ started: true })), sendMessage: vi.fn(async () => undefined), clearAnchor: vi.fn(async () => undefined), classify: vi.fn() };
    deps.classify.mockResolvedValueOnce({ kind: "start", rating: 4 });
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "4", session }, deps)).toBe(true);
    expect(deps.startReviewFlow).toHaveBeenCalledWith("+1", "ch", session, { caregiverId: "cg1", rating: 4 });
    deps.classify.mockResolvedValueOnce({ kind: "decline" });
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "not now", session }, deps)).toBe(true);
    expect(deps.clearAnchor).toHaveBeenCalledWith("+1");
    expect(deps.sendMessage).toHaveBeenCalledWith("ch", expect.stringContaining("Basra's profile"));
    deps.classify.mockResolvedValueOnce({ kind: "other" });
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "what time tomorrow", session }, deps)).toBe(false);
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "5", session: {} }, deps)).toBe(false);
  });
  it("a NEWER decision notice owns the reply (live 2026-10-07: 'Decline' to an applicant notice was taken as declining the review)", async () => {
    const setAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const session = { userId: "c1", pendingReviewPromptCaregiverId: "cg1", pendingReviewPromptCaregiverName: "Basra Ali", pendingReviewPromptSetAt: setAt, pendingDecision: { kind: "job_application", recordId: "app1", parkedAt: new Date().toISOString() } };
    const deps = { startReviewFlow: vi.fn(), sendMessage: vi.fn(), clearAnchor: vi.fn(), classify: vi.fn() };
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "Decline", session }, deps)).toBe(false);
    expect(deps.classify).not.toHaveBeenCalled();
    // An OLDER parked decision does not block the prompt.
    const older = { ...session, pendingDecision: { ...session.pendingDecision, parkedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() } };
    deps.classify.mockResolvedValueOnce({ kind: "other" });
    await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "Decline", session: older }, deps);
    expect(deps.classify).toHaveBeenCalled();
  });
  it("declining by text is the dashboard card's Not now (users.dismissedReviewPrompts); Not now on the site ends the prompt here too", async () => {
    const session = { userId: "c1", pendingReviewPromptCaregiverId: "cg1", pendingReviewPromptCaregiverName: "Basra Ali", pendingReviewPromptSetAt: new Date().toISOString() };
    const deps = { startReviewFlow: vi.fn(), sendMessage: vi.fn(async () => undefined), clearAnchor: vi.fn(async () => undefined), classify: vi.fn(), dismissOnSite: vi.fn(async () => undefined), isDismissedOnSite: vi.fn(async () => false) };
    deps.classify.mockResolvedValueOnce({ kind: "decline" });
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "no thanks", session }, deps)).toBe(true);
    expect(deps.dismissOnSite).toHaveBeenCalledWith("c1", "cg1");
    deps.isDismissedOnSite.mockResolvedValueOnce(true);
    deps.classify.mockClear();
    expect(await handleReviewPromptReply({ phone: "+1", chatId: "ch", text: "5", session }, deps)).toBe(false);
    expect(deps.clearAnchor).toHaveBeenCalledTimes(2);
    expect(deps.classify).not.toHaveBeenCalled();
  });
});
