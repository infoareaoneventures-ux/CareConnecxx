// Characterization tests for handleInbound's routing SPINE (webhooks.ts).
//
// These pin the ORDER of the top-level guards — opt-out before crisis,
// onboarding before rate-limit, pending approvals before the shift-offer
// interception, degraded-classifier handling — because that order IS the
// product behavior. They exist so the planned decomposition of handleInbound
// can prove, branch by branch, that nothing moved. If one of these fails
// after a refactor, the refactor changed Evia's behavior.
//
// Every collaborator module is mocked; assertions are "which handler fired"
// (and which did NOT), not message wording.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const hoisted = vi.hoisted(() => {
  const docState  = new Map<string, any>();
  const collState = new Map<string, any[]>();
  const updates: Array<{ path: string; data: any }> = [];

  // Real Firestore's `{merge: true}` merges nested maps field-by-field rather than
  // replacing them wholesale (e.g. .set({onboardingData: {seniorName: "X"}}, {merge:
  // true}) adds seniorName into the existing onboardingData map instead of dropping
  // its other keys). A shallow {...prev, ...data} spread doesn't reproduce that for
  // nested-object values, so deep-merge plain objects one level of recursion at a
  // time — matching the semantics the persistence net (webhooks.ts) actually relies on.
  function deepMergePlainObjects(prev: any, data: any): any {
    const out: any = { ...(prev ?? {}) };
    for (const [k, v] of Object.entries(data ?? {})) {
      const prevVal = out[k];
      const bothPlainObjects =
        v !== null && typeof v === "object" && !Array.isArray(v) &&
        prevVal !== null && typeof prevVal === "object" && !Array.isArray(prevVal);
      out[k] = bothPlainObjects ? deepMergePlainObjects(prevVal, v) : v;
    }
    return out;
  }

  const makeDocRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: vi.fn(async () => ({
      exists: docState.has(path),
      data:   () => docState.get(path),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      docState.set(path, opts?.merge ? deepMergePlainObjects(docState.get(path), data) : data);
    }),
    update: vi.fn(async (data: any) => {
      updates.push({ path, data });
      docState.set(path, { ...(docState.get(path) ?? {}), ...data });
    }),
    collection: (sub: string) => makeCollRef(`${path}/${sub}`),
  });

  const makeCollRef = (path: string): any => {
    const ref: any = {};
    ref.doc     = (id?: string) => makeDocRef(`${path}/${id ?? "auto"}`);
    ref.where   = (..._a: any[]) => ref;
    ref.orderBy = (..._a: any[]) => ref;
    ref.limit   = (..._a: any[]) => ref;
    ref.get = vi.fn(async () => {
      const items = collState.get(path) ?? [];
      return {
        empty: items.length === 0,
        size:  items.length,
        docs:  items.map((d: any, i: number) => ({
          id: d.id ?? `doc-${i}`, data: () => d, ref: makeDocRef(`${path}/${d.id ?? `doc-${i}`}`),
        })),
      };
    });
    ref.add = vi.fn(async (data: any) => {
      docState.set(`${path}/auto-add`, data);
      return { id: "auto-add" };
    });
    return ref;
  };

  const collection = vi.fn((name: string) => makeCollRef(name));

  const firestoreFn: any = Object.assign(() => ({ collection }), {
    FieldValue: {
      delete:     () => ({ __delete: true }),
      arrayUnion: (...v: any[]) => ({ __arrayUnion: v }),
      increment:  (n: number) => ({ __increment: n }),
      serverTimestamp: () => ({ __serverTimestamp: true }),
    },
    Timestamp: {
      now:      () => ({ __ts: "now" }),
      fromDate: (d: Date) => ({ __ts: d }),
    },
  });

  return {
    docState, collState, updates, collection, firestoreFn,
    reset: () => { docState.clear(); collState.clear(); updates.length = 0; },
  };
});

vi.mock("firebase-admin", () => ({
  __esModule: true,
  default: { apps: [{}], initializeApp: vi.fn(), firestore: hoisted.firestoreFn },
  apps: [{}],
  initializeApp: vi.fn(),
  firestore: hoisted.firestoreFn,
}));

// Private-beta gate (functions/src/config/phoneAllowlist.ts) — these tests pin
// routing behavior, not the beta allowlist, so every fixture phone passes it.
vi.mock("../../config/phoneAllowlist", () => ({ isPhoneAllowed: vi.fn(() => true) }));

// ── Linq client + messaging ──────────────────────────────────────────────────
const sendMessage = vi.fn(async (..._a: any[]) => ({ message_id: "m1" }));
const sendToPhone = vi.fn(async (..._a: any[]) => ({ message_id: "m2" }));
vi.mock("../client", () => ({
  sendMessage:      (...a: any[]) => sendMessage(...a),
  sendToPhone:      (...a: any[]) => sendToPhone(...a),
  startTyping:      vi.fn(async () => {}),
  stopTyping:       vi.fn(async () => {}),
  shareContactCard: vi.fn(async () => {}),
  checkCapability:  vi.fn(async () => true),
  markChatRead:     vi.fn(async () => {}),
}));
vi.mock("../threadMirror", () => ({
  mirrorToWebThread: vi.fn(async () => {}),
  extractMirrorText: vi.fn(() => ""),
}));

// ── Routing collaborators (the spine asserts on these) ──────────────────────
const classifyIntentDetailed = vi.fn(async (..._a: any[]) => ({ intent: "QUESTION", degraded: false }));
vi.mock("../../agents/intentClassifier", () => ({
  classifyIntentDetailed: (...a: any[]) => classifyIntentDetailed(...a),
  classifyIntent: vi.fn(async () => "QUESTION"),
  // Real (pure, no side effects) implementation — routeIntent.ts's
  // FIND_CAREGIVER branch calls this directly as a safety net.
  isCaregiverSearchMisroutedAsProviderSearch: (intent: string, text: string) =>
    intent === "FIND_NEARBY_PROVIDER" && /\bcaregivers?\b/i.test(text),
}));

const runQaAgent          = vi.fn(async (..._a: any[]) => "qa reply");
const runQuickReply       = vi.fn(async (..._a: any[]) => "quick reply");
const isTrivialQuickReply = vi.fn((..._a: any[]) => false);
vi.mock("../../agents/qaAgent", () => ({
  runQaAgent:          (...a: any[]) => runQaAgent(...a),
  runQuickReply:       (...a: any[]) => runQuickReply(...a),
  isTrivialQuickReply: (...a: any[]) => isTrivialQuickReply(...a),
}));

const getAllPending          = vi.fn(async (..._a: any[]): Promise<any[]> => []);
const handlePendingApprovals = vi.fn(
  async (..._a: any[]): Promise<{ outcome: "handled" | "fallthrough" }> => ({ outcome: "fallthrough" })
);
vi.mock("../../agents/pendingActions", () => ({
  getAllPending: (...a: any[]) => getAllPending(...a),
}));
vi.mock("../../agents/approvalHandler", () => ({
  handlePendingApprovals: (...a: any[]) => handlePendingApprovals(...a),
}));

const optOutPhoneNumber = vi.fn(async (..._a: any[]) => {});
const optInPhoneNumber  = vi.fn(async (..._a: any[]) => {});
vi.mock("../../sms", () => ({
  optOutPhoneNumber:   (...a: any[]) => optOutPhoneNumber(...a),
  optInPhoneNumber:    (...a: any[]) => optInPhoneNumber(...a),
  setupCaraContactCard: vi.fn(async () => {}),
}));

const handleOnboardingStep   = vi.fn(async (..._a: any[]) => {});
const continueAfterClientCollection = vi.fn(async (..._a: any[]) => {});
const absorbClientFields     = vi.fn(async (..._a: any[]) => ({}));
const drivePostCollectionHandoff = vi.fn(async (..._a: any[]) => {});
// Cold-consent bare account creation — defaults to null (no uid resolved) so
// existing cold-inbound consent-gate tests assert on onboardingStep/optedIn
// without depending on a real Firebase Auth mock. Hoisted (unlike the others
// above) so a test can override it with mockResolvedValueOnce to simulate
// resolving an EXISTING account for the phone.
const createFirebaseAuthAccount = vi.fn(async (..._a: any[]) => null as string | null);
vi.mock("../../agents/onboardingConversation", () => ({
  handleOnboardingStep:   (...a: any[]) => handleOnboardingStep(...a),
  // The family intake script (2026-10-20): the openings ask the site's first question.
  familyFirstQuestion:    vi.fn(async () => "How often do you need care — occasional, part-time, or full-time?"),
  runFamilyIntake:        vi.fn(async () => {}),
  continueAfterClientCollection: (...a: any[]) => continueAfterClientCollection(...a),
  absorbClientFields:     (...a: any[]) => absorbClientFields(...a),
  drivePostCollectionHandoff: (...a: any[]) => drivePostCollectionHandoff(...a),
  // Gate-handoff caregiver doc pre-create (P0-C). null = no uid resolved, so
  // the handoff proceeds without patching session.caregiverId - the __RESUME__
  // routing under test is unaffected.
  ensureCaregiverDocForOnboarding: vi.fn(async () => null),
  createFirebaseAuthAccount: (...a: any[]) => createFirebaseAuthAccount(...a),
  // The absorber nets write through mergeOnboardingData (it mirrors the draft
  // onto caregivers/{uid}); here it just merges into the harness session doc.
  mergeOnboardingData: vi.fn(async (phone: string, data: Record<string, unknown>) => {
    const path = `agent_sessions/${phone}`;
    const cur = (hoisted.docState.get(path) ?? {}) as Record<string, any>;
    hoisted.docState.set(path, { ...cur, onboardingData: { ...(cur.onboardingData ?? {}), ...data } });
  }),
  // Deterministic upload-link backstop — never blocked in these routing tests.
  sendUploadLinkIfBlocked: vi.fn(async () => false),
  // The website's wizard-finished stamp the stuck-signup net now writes.
  stampCaregiverProfileComplete: vi.fn(async () => {}),
}));

const absorbCaregiverFields = vi.fn(async (..._a: any[]) => ({}));
vi.mock("../../agents/caregiverFieldAbsorber", () => ({
  absorbCaregiverFields: (...a: any[]) => absorbCaregiverFields(...a),
}));

const detectCrisis      = vi.fn((..._a: any[]): string | null => null);
const isLikelyRealCrisis = vi.fn(async (..._a: any[]) => true);
const classifyEmergency = vi.fn(async (..._a: any[]): Promise<{ kind: string; aboutSelf: boolean } | null> => null);
vi.mock("../../safety/crisisDetector", () => ({
  detectCrisis:       (...a: any[]) => detectCrisis(...a),
  isLikelyRealCrisis: (...a: any[]) => isLikelyRealCrisis(...a),
  classifyEmergency: (...a: any[]) => classifyEmergency(...a),
}));

const quickComplete = vi.fn(async (..._a: any[]) => "NONE");
vi.mock("../../utils/openaiClient", () => ({
  quickComplete: (...a: any[]) => quickComplete(...a),
}));

// The real assessment (over the crisisDetector mocks above); the paging / texting side is its own suite (safety/emergency.test.ts).
const escalateEmergency = vi.fn(async (..._a: any[]) => ({ notified: [] as string[], teamAlerted: true }));
vi.mock("../../safety/emergency", async (orig) => ({
  ...(await (orig as any)()),
  escalateEmergency: (...a: any[]) => escalateEmergency(...a),
}));

const parseWithClaude = vi.fn(async (..._a: any[]) => "none");
vi.mock("../../utils/parseWithClaude", () => ({
  parseWithClaude: (...a: any[]) => parseWithClaude(...a),
}));

const isQuestionOrOther = vi.fn(async (..._a: any[]) => false);
vi.mock("../../agents/stepHandler", () => ({
  isQuestionOrOther: (...a: any[]) => isQuestionOrOther(...a),
}));

const handleToolCall = vi.fn(async (..._a: any[]) => ({ success: true, notification: { sent: true } }));
vi.mock("../../mcp/server", () => ({
  handleToolCall: (...a: any[]) => handleToolCall(...a),
}));

// ── Inert collaborators (must load, never fire in these scenarios) ──────────
vi.mock("../../triggers/triggerEngine", () => ({ cancelTriggerIfUserReplied: vi.fn(async () => {}) }));
vi.mock("../../observability/auditLog", () => ({ logCrisisDetected: vi.fn(async () => {}) }));
vi.mock("../../agents/caraAgent", () => ({ sendViaInteractionAgent: vi.fn(async () => {}) }));
vi.mock("../../agents/profileCompleteness", () => ({
  classifyCompleteness: vi.fn(() => "ONBOARDED"),
  classifyOfferReply:   vi.fn(async () => "question"),
  markOfferAccepted:    vi.fn(async () => {}),
  markOfferDeclined:    vi.fn(async () => {}),
  sendOnboardingOffer:  vi.fn(async () => {}),
  shouldReoffer:        vi.fn(() => false),
}));
vi.mock("../../agents/jobPostingFlow", () => ({
  handleJobPostingStep: vi.fn(async () => {}),
  startJobPostingFlow:  vi.fn(async () => {}),
}));
vi.mock("../../agents/availabilityHandler", () => ({ handleAvailabilityUpdate: vi.fn(async () => {}) }));
vi.mock("../../agents/caregiverCancelShiftHandler", () => ({ handleCaregiverCancelShift: vi.fn(async () => {}) }));
vi.mock("../../agents/caregiverProfileHandler", () => ({
  handleCaregiverProfileUpdate: vi.fn(async () => {}),
  profileFieldFromIntent:       vi.fn(() => null),
}));
// 2026-09-04: gates the trivial quick-reply bypass — default to "no active
// flow" so existing routing assertions are unaffected; overridden per-test.
const hasActiveSmsFlow = vi.fn((..._a: any[]) => false);
vi.mock("../../utils/sessionState", () => ({
  STATE_MACHINE_FLAGS: ["stateExpiresAt"],
  clearAllStateFlags:  vi.fn(async () => {}),
  claimInboundProcessing:   vi.fn(async () => true),
  releaseInboundProcessing: vi.fn(async () => {}),
  INBOUND_LOCK_TTL_MS: 90_000,
  // Merged in from cara-100: routeIntent now sweeps stale high-stakes confirm
  // flags. Default to none stale so existing routing assertions are unaffected.
  staleConfirmFlags: vi.fn(() => []),
  HIGH_STAKES_CONFIRM_FLAGS: [],
  CONFIRM_FLAG_TTL_MS: 60 * 60 * 1000,
  isFlowStale: vi.fn(() => false),
  MULTI_STEP_FLOW_TTL_MS: 24 * 60 * 60 * 1000,
  CREDENTIAL_FLOW_TTL_MS: 30 * 60 * 1000,
  hasActiveSmsFlow: (...a: any[]) => hasActiveSmsFlow(...a),
}));
vi.mock("../../utils/caraMessage", () => ({
  generateCaraMessage: vi.fn(async ({ fallback }: any) => fallback ?? "msg"),
}));
vi.mock("../../memory/zepClient", () => ({
  initializeZepOnFirstContact: vi.fn(async () => {}),
  addUserMessageToZep:         vi.fn(async () => {}),
  addAssistantMessageToZep:    vi.fn(async () => {}),
  addBusinessDataToZep:        vi.fn(async () => {}),
  searchZepMemory:             vi.fn(async () => []),
  getZepUserId:                vi.fn(() => "zep-1"),
}));
vi.mock("../../memory/learnedFacts", () => ({
  extractAndStoreFacts:     vi.fn(async () => {}),
  detectAndStageFactChange: vi.fn(async () => ({ kind: "not_correction" })),
  factChangeAckCopy: vi.fn(() => null),
  findTombstonedRestatement: vi.fn(async () => null),
  classifyReRememberReply: vi.fn(async () => "other"),
  confirmReRemember: vi.fn(async () => ({ ok: false, reason: "not_found" })),
}));
vi.mock("../../utils/voiceTranscription", () => ({
  extractVoiceMemoPart: vi.fn(() => null),
  transcribeVoiceMemo:  vi.fn(async () => ""),
}));
const extractLocationPart = vi.fn((..._a: any[]): any => null);
const reverseGeocode      = vi.fn(async (..._a: any[]): Promise<any> => null);
vi.mock("../../utils/locationShare", () => ({
  extractLocationPart: (...a: any[]) => extractLocationPart(...a),
  reverseGeocode:      (...a: any[]) => reverseGeocode(...a),
}));
const extractMediaPart = vi.fn((..._a: any[]): any => null);
vi.mock("../../utils/mediaIntake", () => ({
  extractMediaPart:  (...a: any[]) => extractMediaPart(...a),
  downloadMedia:     vi.fn(async () => null),
  storeInboundMedia: vi.fn(async () => null),
}));
vi.mock("../../utils/visionVerify", () => ({ classifyMedia: vi.fn(async () => null) }));
vi.mock("../../utils/knownNames", () => ({ collectKnownNames: vi.fn(async () => []) }));
vi.mock("../../utils/language", () => ({
  detectLanguage:      vi.fn(async () => "en"),
  languageFromSession: vi.fn(() => "en"),
  flowLabel:           vi.fn((x: unknown) => String(x)),
  t: new Proxy({}, { get: (_t, prop) => () => `[${String(prop)}]` }),
}));

import { handleInbound, userHasRealOnboardingProgress, resolvePrimarySeniorId, runSerializedByPhone } from "../webhooks";

const PHONE = "+15550001111";
const CHAT  = "chat-1";

function makeEvent(text: string, opts: { health?: string; parts?: any[]; phone?: string | null } = {}) {
  return {
    data: {
      sender_handle: opts.phone === null ? {} : { handle: opts.phone ?? PHONE },
      chat: { id: CHAT, service: "SMS", health_status: { status: opts.health ?? "HEALTHY" } },
      service: "SMS",
      parts: opts.parts ?? [{ type: "text", value: text }],
    },
  };
}

function seedSession(overrides: Record<string, unknown> = {}) {
  hoisted.docState.set(`agent_sessions/${PHONE}`, {
    chatId: CHAT,
    userType: "client",
    onboardingStep: "complete",
    userId: "u1",
    optedOut: false,
    ...overrides,
  });
}

beforeEach(() => {
  hoisted.reset();
  vi.clearAllMocks();
  // Re-arm defaults cleared by clearAllMocks
  classifyIntentDetailed.mockResolvedValue({ intent: "QUESTION", degraded: false });
  runQaAgent.mockResolvedValue("qa reply");
  runQuickReply.mockResolvedValue("quick reply");
  isTrivialQuickReply.mockReturnValue(false);
  hasActiveSmsFlow.mockReturnValue(false);
  getAllPending.mockResolvedValue([]);
  handlePendingApprovals.mockResolvedValue({ outcome: "fallthrough" });
  detectCrisis.mockReturnValue(null);
  isLikelyRealCrisis.mockResolvedValue(true);
  classifyEmergency.mockResolvedValue(null);
  quickComplete.mockResolvedValue("NONE");
  parseWithClaude.mockResolvedValue("none");
  handleToolCall.mockResolvedValue({ success: true, notification: { sent: true } });
  sendMessage.mockResolvedValue({ message_id: "m1" });
  extractLocationPart.mockReturnValue(null);
  reverseGeocode.mockResolvedValue(null);
  extractMediaPart.mockReturnValue(null);
});

describe("pre-checks", () => {
  it("drops events with no sender phone before touching anything", async () => {
    await handleInbound(makeEvent("hello", { phone: null }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(hoisted.collection).not.toHaveBeenCalled();
  });

  it("media-only message (sticker) gets a warm ack and never reaches routing", async () => {
    seedSession();
    await handleInbound(makeEvent("", { parts: [{ type: "sticker" }] }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][1])).toContain("Love it");
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
  });
});

describe("opt-out protocol (order: health gate -> START re-opt-in -> STOP)", () => {
  it("Linq OPTED_OUT health marks the session opted out and stays silent", async () => {
    seedSession();
    await handleInbound(makeEvent("hello", { health: "OPTED_OUT" }));
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedOut: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("opted-out + START opts back in (terminal)", async () => {
    seedSession({ optedOut: true });
    await handleInbound(makeEvent("START"));
    expect(optInPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("opted-out + anything else stays completely silent", async () => {
    seedSession({ optedOut: true });
    await handleInbound(makeEvent("hello are you there?"));
    expect(optInPhoneNumber).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("STOP opts out and terminates (never reaches intent routing)", async () => {
    seedSession();
    await handleInbound(makeEvent("STOP"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
  });
});

// Sessions seeded by the onUserCreated auth trigger (web signup) carry
// optedIn:false and no onboardingStep — the reply to the TCPA consent ask must
// be handled BEFORE any other routing, or consent is never recorded and every
// proactive sender skips the user forever.
describe("pending TCPA consent (optedIn:false, web-signup auth trigger)", () => {
  function seedPendingConsentSession(overrides: Record<string, unknown> = {}) {
    hoisted.docState.set(`agent_sessions/${PHONE}`, {
      chatId:   CHAT,
      userId:   "u1",
      seniorId: "u1",
      service:  "SMS",
      optedOut: false,
      optedIn:  false,
      ...overrides,
    });
  }

  it("YES records consent and starts a fresh family on the scripted intake at the site's first question (2026-10-20)", async () => {
    seedPendingConsentSession();
    hoisted.docState.set("users/u1", { firstName: "Basra Yousuf", userType: "client" });
    parseWithClaude.mockResolvedValueOnce("yes");

    await handleInbound(makeEvent("Yes please"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      userType:       "client",
      onboardingStep: "family_ask_frequency",
      onboardingData: { firstName: "Basra" },
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][1])).toContain("Basra");
    expect(String(sendMessage.mock.calls[0][1])).toContain("How often do you need care");
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("YES from a client with real progress marks the session complete and greets them", async () => {
    seedPendingConsentSession();
    hoisted.docState.set("users/u1", { firstName: "Basra", userType: "client", seniorId: "senior-1" });
    parseWithClaude.mockResolvedValueOnce("yes");

    await handleInbound(makeEvent("YES"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      onboardingStep: "complete",
      seniorId:       "senior-1",
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("STOP during pending consent opts out (carrier protocol wins)", async () => {
    seedPendingConsentSession();
    await handleInbound(makeEvent("STOP"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedIn: false });
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("refusal opts out instead of silently staying pending", async () => {
    seedPendingConsentSession();
    parseWithClaude.mockResolvedValueOnce("no");
    await handleInbound(makeEvent("no thanks"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("non-answer gets ONE re-ask, then goes quiet (deny-by-default)", async () => {
    seedPendingConsentSession();
    parseWithClaude.mockResolvedValueOnce("other");
    await handleInbound(makeEvent("when is the care provider coming?"));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ consentReaskCount: 1 });

    sendMessage.mockClear();
    parseWithClaude.mockResolvedValueOnce("other");
    await handleInbound(makeEvent("hello?"));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedIn: false });
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("a later YES after going quiet still opts them in", async () => {
    seedPendingConsentSession({ consentReaskCount: 1 });
    hoisted.docState.set("users/u1", { firstName: "Basra", userType: "client" });
    parseWithClaude.mockResolvedValueOnce("yes");
    await handleInbound(makeEvent("YES"));
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedIn: true });
  });
});

// A truly cold text — no agent_sessions doc, no web_onboarding_sessions bridge
// — starts at once since 2026-12-18 (the tests below the first three cover sessions
// already parked at the old YES step). Before that it gated behind explicit consent (Terms/Privacy + SMS) before anything
// else happens, mirroring the website's "I agree to the terms" checkbox.
// Role is never known at this point, so YES hands off to ask_role rather than
// assuming a role the way the web-signup consent handler does.
describe("cold inbound (no prior session) — consent gate", () => {
  function seedColdConsentSession(overrides: Record<string, unknown> = {}) {
    hoisted.docState.set(`agent_sessions/${PHONE}`, {
      chatId: CHAT,
      service: "SMS",
      userType: null,
      onboardingStep: "cold_awaiting_consent",
      optedOut: false,
      optedIn: false,
      ...overrides,
    });
  }

  // Founders, 2026-12-18: no YES step and no Terms line. The first reply is their hello and the role question, and
  // the number is opted in at once.
  it("a truly cold text gets ONE reply: the hello and the role question, no YES and no Terms line", async () => {
    await handleInbound(makeEvent("Hey Rosaly"));
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      onboardingStep: "ask_role",
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const sent = String(sendMessage.mock.calls[0][1]);
    expect(sent).toBe("Hi, I'm Rosaly, your care coordinator.\n\nAre you looking for care for a loved one, or are you a care provider yourself?");
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("the next text answers the role question (no consent reply in between)", async () => {
    await handleInbound(makeEvent("Hey Rosaly"));
    sendMessage.mockClear();
    parseWithClaude.mockClear();
    await handleInbound(makeEvent("Care for my mom"));
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)?.onboardingStep).not.toBe("cold_awaiting_consent");
    expect(optOutPhoneNumber).not.toHaveBeenCalled();
  });

  it("STOP right after the first reply still opts out", async () => {
    await handleInbound(makeEvent("Hey Rosaly"));
    await handleInbound(makeEvent("STOP"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
  });

  it("YES opts in and asks role (not a hardcoded client assumption)", async () => {
    seedColdConsentSession();
    parseWithClaude.mockResolvedValueOnce("yes");
    await handleInbound(makeEvent("Yes please"));
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      onboardingStep: "ask_role",
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][1])).toContain("care provider yourself");
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("STOP during cold consent opts out (carrier protocol wins)", async () => {
    seedColdConsentSession();
    await handleInbound(makeEvent("STOP"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedIn: false });
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  // 2026-09-11 (live-caught): createFirebaseAuthAccount resolves the EXISTING
  // uid (not null) when this phone already has a real account — e.g. one
  // created directly, or a caregiver profile that predates this first SMS
  // contact. Previously that uid was stamped as session.userId with no
  // userType check at all, permanently routing an already-known caregiver
  // through client-only conversation logic (they were even shown their own
  // profile as a hireable candidate). Skip straight to "complete" and the
  // correct userType instead of asking a role question Evia already knows.
  it("YES for an existing CARE PROVIDER account skips the role question and stamps userType", async () => {
    seedColdConsentSession();
    createFirebaseAuthAccount.mockResolvedValueOnce("cg-uid-1");
    hoisted.docState.set("users/cg-uid-1", { phone: PHONE, userType: "caregiver" });
    // A pre-existing caregiver profile carries real progress (here: an
    // approved account) — a bare status-less doc is the in-progress wizard
    // shell the web bridge pre-creates and is NOT a returning user (2026-09-26).
    hoisted.docState.set("caregivers/cg-uid-1", { name: "Test Care Provider", status: "active" });
    parseWithClaude.mockResolvedValueOnce("yes");

    await handleInbound(makeEvent("Yes please"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      userId:         "cg-uid-1",
      userType:       "caregiver",
      onboardingStep: "complete",
    });
    expect(String(sendMessage.mock.calls[0][1])).not.toContain("care provider yourself");
    expect(String(sendMessage.mock.calls[0][1])).toContain("jobs, bookings, or your schedule");
  });

  it("YES for an existing CLIENT account (jobPostingCompleted, no care providers doc) also skips the role question", async () => {
    seedColdConsentSession();
    createFirebaseAuthAccount.mockResolvedValueOnce("cl-uid-1");
    hoisted.docState.set("users/cl-uid-1", { phone: PHONE, userType: "client", jobPostingCompleted: true });
    parseWithClaude.mockResolvedValueOnce("yes");

    await handleInbound(makeEvent("Yes please"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      userId:         "cl-uid-1",
      userType:       "client",
      onboardingStep: "complete",
    });
    expect(String(sendMessage.mock.calls[0][1])).not.toContain("care provider yourself");
    expect(String(sendMessage.mock.calls[0][1])).toContain("book care");
  });

  it("YES for a resolved uid with no real onboarding progress still asks the role question (unchanged)", async () => {
    seedColdConsentSession();
    createFirebaseAuthAccount.mockResolvedValueOnce("stub-uid-1");
    hoisted.docState.set("users/stub-uid-1", { phone: PHONE }); // no userType, no jobPostingCompleted, no caregivers doc
    parseWithClaude.mockResolvedValueOnce("yes");

    await handleInbound(makeEvent("Yes please"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({
      optedIn:        true,
      userId:         "stub-uid-1",
      onboardingStep: "ask_role",
    });
    // Unchanged from the cold_awaiting_consent seed — this code path never sets it.
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`).userType).toBeNull();
    expect(String(sendMessage.mock.calls[0][1])).toContain("care provider yourself");
  });

  it("refusal opts out instead of silently staying pending", async () => {
    seedColdConsentSession();
    parseWithClaude.mockResolvedValueOnce("no");
    await handleInbound(makeEvent("no thanks"));
    expect(optOutPhoneNumber).toHaveBeenCalledWith(PHONE);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("non-answer gets ONE re-ask, then goes quiet (deny-by-default)", async () => {
    seedColdConsentSession();
    parseWithClaude.mockResolvedValueOnce("other");
    await handleInbound(makeEvent("who is this?"));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ consentReaskCount: 1 });

    sendMessage.mockClear();
    parseWithClaude.mockResolvedValueOnce("other");
    await handleInbound(makeEvent("hello?"));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)).toMatchObject({ optedIn: false });
    expect(runQaAgent).not.toHaveBeenCalled();
  });
});

describe("safety + account gates", () => {
  it("verified crisis is terminal: fixed 911 reply, escalation, QA never runs", async () => {
    seedSession();
    detectCrisis.mockReturnValue("medical");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("he fell and is not breathing"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_medical");
    expect(escalateEmergency.mock.calls[0][0]).toMatchObject({ assessment: { kind: "medical" }, channel: "text" });
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  // Founders' screenshot, 2026-11-26: after "I need help" the team held the thread, and "I feel suicidal" got no reply.
  it("a thread the team holds still answers an emergency", async () => {
    seedSession({ humanMode: { on: true, reason: "asked_for_human" } });
    detectCrisis.mockReturnValue("emotional");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("I feel suicidal"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_emotional");
    expect(escalateEmergency).toHaveBeenCalledTimes(1);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("an English message with no keyword is read by the model: 'The client fell' → 911", async () => {
    seedSession();
    classifyEmergency.mockResolvedValue({ kind: "medical", aboutSelf: false });
    await handleInbound(makeEvent("The client fell"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_medical");
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("an unexplained 'I need help' asks whether it is an emergency — no follow-up claim, no model turn", async () => {
    seedSession();
    classifyEmergency.mockResolvedValue({ kind: "help", aboutSelf: true });
    await handleInbound(makeEvent("I need help"));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_help");
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("a bare protocol reply costs no emergency model call", async () => {
    seedSession();
    await handleInbound(makeEvent("yes"));
    expect(classifyEmergency).not.toHaveBeenCalled();
  });

  // 2026-11-09 (Wave 1): the crisis check used to sit AFTER the branches that return on their own
  // (first-ever text, cold consent reply, web-signup consent reply), so an emergency sent there was
  // never looked at. It now runs from each of those entry points.
  it("an emergency from a number with NO session is answered (crisis text + support alert), not treated as a first hello", async () => {
    detectCrisis.mockReturnValue("medical");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("my mom fell and she is not breathing"));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_medical");
    expect(escalateEmergency.mock.calls[0][0]).toMatchObject({ session: null }); // no account: team only
    // No session record is created (it would turn the person's next hello into a returning-user turn).
    expect(hoisted.docState.has(`agent_sessions/${PHONE}`)).toBe(false);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("an emergency sent while the cold consent question is pending is answered, not read as a consent reply", async () => {
    hoisted.docState.set(`agent_sessions/${PHONE}`, { chatId: CHAT, service: "SMS", userType: null, onboardingStep: "cold_awaiting_consent", optedOut: false, optedIn: false });
    detectCrisis.mockReturnValue("medical");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("my dad collapsed, he is not responding"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_medical");
    expect(parseWithClaude).not.toHaveBeenCalled(); // never classified as a consent answer
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`).optedIn).toBe(false); // consent untouched
  });

  it("an emergency sent while the web-signup consent question is pending is answered first", async () => {
    hoisted.docState.set(`agent_sessions/${PHONE}`, { chatId: CHAT, userId: "u1", seniorId: "u1", service: "SMS", optedOut: false, optedIn: false });
    detectCrisis.mockReturnValue("medical");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("she is having a stroke"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_medical");
    expect(parseWithClaude).not.toHaveBeenCalled();
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`).optedIn).toBe(false);
  });

  it("a number that opted out gets no crisis text (the STOP is honoured first)", async () => {
    seedSession({ optedOut: true });
    detectCrisis.mockReturnValue("medical");
    await handleInbound(makeEvent("he is not breathing"));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("crisis keyword judged NOT real falls through to the QA agent", async () => {
    seedSession();
    detectCrisis.mockReturnValue("medical");
    isLikelyRealCrisis.mockResolvedValue(false);
    await handleInbound(makeEvent("the movie was to die for"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
  });

  it("verified emotional crisis sends the fixed 911 / 988 reply and escalates", async () => {
    seedSession();
    detectCrisis.mockReturnValue("emotional");
    isLikelyRealCrisis.mockResolvedValue(true);
    await handleInbound(makeEvent("I don't want to be here anymore"));
    expect(String(sendMessage.mock.calls[0][1])).toContain("crisis_emotional");
    expect(escalateEmergency.mock.calls[0][0]).toMatchObject({ assessment: { kind: "emotional", aboutSelf: true } });
    expect(runQaAgent).not.toHaveBeenCalled();
  });

});

describe("onboarding + rate limit", () => {
  it("mid-onboarding messages route to handleOnboardingStep, not intent routing", async () => {
    seedSession({ onboardingStep: "caregiver_name" });
    await handleInbound(makeEvent("Jane Doe"));
    expect(handleOnboardingStep).toHaveBeenCalled();
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
  });

  // ── Gate-awaiting step routing (characterization, 2026-07-17) ─────────────
  // The gate-link resend cooldown lives entirely in the SCRIPTED handler
  // (handleOnboardingStep → handleGateLinkKeyword/resendGateLink). These pin
  // the assumption that makes that sufficient: an inbound text while parked at
  // ANY gate-awaiting step routes to the scripted handler and NEVER reaches
  // runQaAgent / runQuickReply / intent classification — so no LLM loop can
  // resend a gate link (or improvise "just resent it") around the cooldown.
  // If a refactor ever routes these turns to the loop, the cooldown gains a
  // bypass and this test is the tripwire.
  describe.each([
    ["caregiver_awaiting_membership", "caregiver"], // representative checkout gate
    ["caregiver_awaiting_mvr",        "caregiver"],
    ["caregiver_awaiting_photo",      "caregiver"],
    ["caregiver_awaiting_documents",  "caregiver"],
    ["caregiver_awaiting_bgcheck",    "caregiver"],
    ["caregiver_awaiting_bgcheck_consent", "caregiver"],
    ["caregiver_awaiting_stripe",     "caregiver"],
    ["client_awaiting_payment",       "client"],
    ["client_awaiting_identity",      "client"],
  ])("gate-awaiting step %s", (step, userType) => {
    it("routes inbound text to the scripted handler — never the QA agent loop", async () => {
      seedSession({
        userType,
        onboardingStep: step,
        ...(userType === "caregiver" ? { caregiverId: "cg1" } : {}),
      });

      await handleInbound(makeEvent("hm ok but where is it"));

      expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
      expect(handleOnboardingStep.mock.calls[0][0]).toBe(PHONE);
      expect(runQaAgent).not.toHaveBeenCalled();
      expect(runQuickReply).not.toHaveBeenCalled();
      expect(classifyIntentDetailed).not.toHaveBeenCalled();
    });
  });

  it("rate-limited phones are dropped silently (completed accounts)", async () => {
    seedSession();
    hoisted.docState.set(`agent_rate/${PHONE}`, {
      calls: Array.from({ length: 120 }, () => Date.now()),
    });
    await handleInbound(makeEvent("hello"));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(runQaAgent).not.toHaveBeenCalled();
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`).lastMessageAt).toBeUndefined();
  });

  // 2026-11-09 (Wave 2, "no spending limit during sign-up"): the hourly abuse limit and the daily turn caps
  // used to sit AFTER the onboarding branch, so sign-up turns (up to ~10 model steps each) were never limited.
  it("a mid-sign-up phone over the hourly abuse limit is dropped silently BEFORE the onboarding handler runs", async () => {
    seedSession({ onboardingStep: "caregiver_name" });
    hoisted.docState.set(`agent_rate/${PHONE}`, { calls: Array.from({ length: 120 }, () => Date.now()) });
    await handleInbound(makeEvent("Jane Doe"));
    expect(handleOnboardingStep).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("a mid-sign-up phone past its DAILY cap gets one notice and the onboarding handler does not run", async () => {
    vi.doMock("../../rateLimit", () => ({
      checkDailyTurnCap: vi.fn(async () => ({ allowed: false, count: 151, justBreached: true })),
      checkGlobalDailyTurnBudget: vi.fn(async () => ({ allowed: true, count: 1, justBreached: false })),
    }));
    try {
      seedSession({ onboardingStep: "caregiver_name" });
      await handleInbound(makeEvent("Jane Doe"));
      expect(handleOnboardingStep).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(String(sendMessage.mock.calls[0][1])).toMatch(/daily limit/i);
    } finally {
      vi.doUnmock("../../rateLimit");
    }
  });

  it("accepted verified SMS stamps lastMessageAt after the rate-limit guard", async () => {
    seedSession();

    await handleInbound(makeEvent("hello"));

    expect(hoisted.docState.get(`agent_sessions/${PHONE}`).lastMessageAt).toEqual({ __serverTimestamp: true });
  });
});

// 2026-11-09 (Wave 2, "two quick texts in a row can get lost"): the second text waits out the first (the lock's
// own lease is 90s) instead of failing after ~3 seconds, then runs in turn.
describe("runSerializedByPhone — a second message waits for the first", () => {
  it("claims immediately when the lock is free, runs the work, and releases", async () => {
    const { claimInboundProcessing, releaseInboundProcessing } = await import("../../utils/sessionState");
    (claimInboundProcessing as any).mockClear(); (releaseInboundProcessing as any).mockClear();
    const work = vi.fn(async () => {});
    await runSerializedByPhone(PHONE, work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(releaseInboundProcessing).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting well past the old 3 seconds while another turn holds the lock, then runs", async () => {
    const { claimInboundProcessing } = await import("../../utils/sessionState");
    // The lock is busy for 12 polls (~ longer than the old 6 x 500ms budget), then frees.
    let busy = 12;
    (claimInboundProcessing as any).mockImplementation(async () => (busy-- > 0 ? false : true));
    const work = vi.fn(async () => {});
    await runSerializedByPhone(PHONE, work, { waitMs: 5_000, pollMs: 1 });
    expect(work).toHaveBeenCalledTimes(1);
    expect(busy).toBeLessThan(0);
    (claimInboundProcessing as any).mockImplementation(async () => true);
  });

  it("gives up with an error only after the whole wait budget, and never runs the work or releases a lock it does not hold", async () => {
    const { claimInboundProcessing, releaseInboundProcessing } = await import("../../utils/sessionState");
    (releaseInboundProcessing as any).mockClear();
    (claimInboundProcessing as any).mockImplementation(async () => false);
    const work = vi.fn(async () => {});
    await expect(runSerializedByPhone(PHONE, work, { waitMs: 30, pollMs: 5 })).rejects.toThrow(/lock unavailable/);
    expect(work).not.toHaveBeenCalled();
    expect(releaseInboundProcessing).not.toHaveBeenCalled();
    (claimInboundProcessing as any).mockImplementation(async () => true);
  });

  it("the default wait outlasts the lock's 90s lease, so a crashed turn can never block the next message forever", async () => {
    const mod = await import("../webhooks");
    expect(mod.INBOUND_WAIT_MS).toBeGreaterThan(90_000);
  });
});

describe("pending-approval gate and shift-offer interception (order-critical)", () => {
  it("a pending approval handled = terminal (no intent classification)", async () => {
    seedSession();
    getAllPending.mockResolvedValue([{ id: "pa1" }]);
    handlePendingApprovals.mockResolvedValue({ outcome: "handled" });
    await handleInbound(makeEvent("yes go ahead"));
    expect(handlePendingApprovals).toHaveBeenCalled();
    expect(classifyIntentDetailed).not.toHaveBeenCalled();
  });

  it("a question during a pending approval falls through so RosalyCares can answer it", async () => {
    seedSession();
    getAllPending.mockResolvedValue([{ id: "pa1" }]);
    handlePendingApprovals.mockResolvedValue({ outcome: "fallthrough" });
    await handleInbound(makeEvent("wait, which appointment is this for?"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
  });

});

describe("QA tail (quick-reply bypass vs full agent)", () => {
  it("trivial QUESTION takes the quick-reply bypass, not the full agent", async () => {
    seedSession();
    classifyIntentDetailed.mockResolvedValue({ intent: "QUESTION", degraded: false });
    isTrivialQuickReply.mockReturnValue(true);
    await handleInbound(makeEvent("thanks!"));
    expect(runQuickReply).toHaveBeenCalledTimes(1);
    expect(runQaAgent).not.toHaveBeenCalled();
  });

  it("a DEGRADED classification never takes the bypass — full QA agent is the fail-safe", async () => {
    seedSession();
    classifyIntentDetailed.mockResolvedValue({ intent: "QUESTION", degraded: true });
    isTrivialQuickReply.mockReturnValue(true);
    await handleInbound(makeEvent("thanks!"));
    expect(runQuickReply).not.toHaveBeenCalled();
    expect(runQaAgent).toHaveBeenCalledTimes(1);
  });

  it("ordinary client message lands on the full QA agent", async () => {
    seedSession();
    await handleInbound(makeEvent("how do I add my sister to the account?"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
  });

  // 2026-09-04: found live — a short in-flow reply ("anyone else", "Amina")
  // mid a caregiver-matching flow (pendingMatches active) passed
  // isTrivialQuickReply and hit the no-tool fast path, which then fabricated
  // caregiver names/details from chat history alone. Any active state-machine
  // flow must force the full (tool-grounded) agent, regardless of how
  // trivial the text looks in isolation.
  it("a trivial-looking QUESTION mid an active SMS flow (e.g. pendingMatches) skips the quick-reply bypass", async () => {
    seedSession();
    classifyIntentDetailed.mockResolvedValue({ intent: "QUESTION", degraded: false });
    isTrivialQuickReply.mockReturnValue(true);
    hasActiveSmsFlow.mockReturnValue(true);
    await handleInbound(makeEvent("Amina"));
    expect(runQuickReply).not.toHaveBeenCalled();
    expect(runQaAgent).toHaveBeenCalledTimes(1);
  });
});

// ── Web-onboarding bridge: name capture from /start (U2/U3) ──────────────────
// When the user typed their name on /start, the createWebOnboardingSession
// callable stored it on the web_onboarding_sessions bridge doc. The FIRST inbound
// "Hey Evia" must seed that name into the new agent_sessions doc, route to the
// FIRST real question (not *_ask_name, and no "do you go by" step since 2026-10-03), and greet by name. No name → ask-name path.
describe("web-onboarding name bridge", () => {
  // Seed a bridge doc + leave agent_sessions empty so the first-contact branch fires.
  function seedWebSession(data: Record<string, unknown>) {
    hoisted.docState.set(`web_onboarding_sessions/${PHONE}`, {
      status: "awaiting_inbound",
      uid: "web-uid",
      ...data,
    });
  }
  const session = () => hoisted.docState.get(`agent_sessions/${PHONE}`);
  const greeting = () => (sendMessage.mock.calls.find((c) => typeof c[1] === "string")?.[1] ?? "") as string;

  // The site pre-fills "Hey Rosaly" (founders, 2026-12-17); "Hey RosalyCares" from older links still works below.
  it("client with a name → the site's first question (fixed text), seeded firstName, greeted by name, account linked", async () => {
    seedWebSession({ role: "client", name: "Sarah" });
    await handleInbound(makeEvent("Hey Rosaly"));
    expect(session()?.onboardingStep).toBe("family_ask_frequency");
    expect(session()?.userId).toBe("web-uid");
    expect(session()?.onboardingData?.firstName).toBe("Sarah");
    expect(greeting()).toContain("Hi Sarah, I'm Rosaly");
    expect(greeting()).toContain("How often do you need care");
  });

  it("care provider with a name → first real question (address), seeded FULL name, greeted by FIRST name, account linked", async () => {
    seedWebSession({ role: "caregiver", name: "Maria Lopez", firstName: "Maria", lastName: "Lopez" });
    await handleInbound(makeEvent("Hey Rosaly"));
    expect(session()?.onboardingStep).toBe("caregiver_ask_location");
    expect(session()?.onboardingData?.name).toBe("Maria Lopez");
    expect(session()?.userId).toBe("web-uid");
    expect(greeting()).toContain("Maria");
    expect(greeting()).not.toContain("go by");
  });

  it("no name on the bridge doc → the script's name step, no seeded onboardingData", async () => {
    seedWebSession({ role: "client" });
    await handleInbound(makeEvent("Hey RosalyCares"));
    expect(session()?.onboardingStep).toBe("family_ask_name");
    expect(session()?.onboardingData).toBeUndefined();
  });

  // 2026-09-06: /start now also collects a recovery email up front (parity
  // with Evia's SMS loop, which already requires one for both roles) —
  // seeded the same way name already was, so the loop never asks again.
  describe("recovery email seeding (2026-09-06)", () => {
    it("client with a name AND email → both seeded onto onboardingData", async () => {
      seedWebSession({ role: "client", name: "Sarah", email: "sarah@example.com" });
      await handleInbound(makeEvent("Hey RosalyCares"));
      expect(session()?.onboardingStep).toBe("family_ask_frequency");
      expect(session()?.onboardingData?.firstName).toBe("Sarah");
      expect(session()?.onboardingData?.email).toBe("sarah@example.com");
    });

    it("care provider with a name AND email → both seeded onto onboardingData", async () => {
      seedWebSession({ role: "caregiver", name: "Maria", email: "maria@example.com" });
      await handleInbound(makeEvent("Hey RosalyCares"));
      expect(session()?.onboardingStep).toBe("caregiver_ask_location");
      expect(session()?.onboardingData?.name).toBe("Maria");
      expect(session()?.onboardingData?.email).toBe("maria@example.com");
    });

    it("email present but NO name → still seeds email, routes to the script's name step (not confirm)", async () => {
      seedWebSession({ role: "client", email: "noname@example.com" });
      await handleInbound(makeEvent("Hey RosalyCares"));
      expect(session()?.onboardingStep).toBe("family_ask_name");
      expect(session()?.onboardingData?.email).toBe("noname@example.com");
      expect(session()?.onboardingData?.firstName).toBeUndefined();
    });
  });
});

// ── Onboarding-loop flag routing (pre-flip gate: both-flags interaction) ─────
// ONBOARDING_AGENT_LOOP=client (this loop) and CONVERGENCE_FLIPPED=onboarding
// (the dispatcher's next-field selector) are INDEPENDENT switches. The invariant:
// when the loop flag is on for a client collection step, the turn routes to the
// qaAgent loop and RETURNS before handleOnboardingStep — so the dispatcher never
// also runs and the cursor is never double-resolved. shouldRouteOnboardingToLoop
// + featureFlags are the REAL modules here (not mocked), so env drives routing.
describe("onboarding agent-loop flag routing", () => {
  afterEach(() => {
    delete process.env.ONBOARDING_AGENT_LOOP;
    delete process.env.CONVERGENCE_FLIPPED;
  });

  // The family intake is ONE scripted process that follows the site (2026-10-20,
  // familyIntakeScript.ts): a family collection step NEVER routes to the loop —
  // the step handler runs the script. A legacy loop cursor (client_ask_*) goes
  // the same way; the script recomputes the next unanswered step itself.
  it("a family collection step routes to the scripted intake (handleOnboardingStep), never the loop", async () => {
    seedSession({ onboardingStep: "family_ask_frequency", onboardingData: { firstName: "Sarah" } });
    await handleInbound(makeEvent("part time"));
    expect(runQaAgent).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("part time");
  });

  it("a legacy family cursor (client_ask_senior) also routes to the scripted intake, never the loop", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client";
    process.env.CONVERGENCE_FLIPPED   = "onboarding";
    seedSession({ onboardingStep: "client_ask_senior" });
    await handleInbound(makeEvent("My mom Jane"));
    expect(runQaAgent).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
  });

  // Persistence safety net: the live bug — the loop chats an answer but the model
  // never calls save_onboarding_field, so the field is lost and the cursor sticks.
  // The deterministic extractor must capture it server-side regardless.
  // (The family persistence net is gone with the family loop — the scripted intake
  // saves every answer itself; see familyIntakeScript.test.ts.)

  // U6 (review-validated partial-save gap): the model saved ONE of the three
  // fields present in a front-loaded message (e.g. it called
  // save_onboarding_field for firstName only). The old gate compared
  // Object.keys(curData).length to preData and skipped the net entirely because
  // SOME keys grew — dropping seniorName/age silently. The net must now run
  // whenever required fields are still missing after the turn, regardless of
  // whether the model saved zero or some fields, and absorbClientFields already
  // returns only fields not already in curData, so the model-saved field is
  // never touched/double-written by the net.

  // §0.2 pre-turn service-area gate: at the location step, an unrecognized city
  // with no zip (evaluateServiceArea → "need_zip") must ask for the ZIP and
  // return BEFORE the model turn — so the model can't first compose a "great,
  // that works!" acknowledgment that the gate then contradicts. runQaAgent must
  // therefore NOT run, and the cursor must not advance past collection on an
  // unconfirmed service area.

  // 2d (loop-only): the scripted collection runner no longer exists, so a loop
  // that throws before replying is RETRIED once. On retry success the turn is
  // handled entirely by the loop — the scripted runner is never called.


  // 2a: a location PIN at a collection step is reverse-geocoded to text and fed to
  // the loop as a normal text turn (works at ANY collection step). The scripted
  // location handler is not involved.
  it("location pin at a care provider collection step is converted to text and routed to the loop", async () => {
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_experience", onboardingData: { name: "Maria" } });
    extractLocationPart.mockReturnValue({ lat: 37.33, lng: -121.88 });
    reverseGeocode.mockResolvedValue({ city: "San Jose", zipCode: "95112", region: "CA" });

    await handleInbound(makeEvent("", { parts: [{ type: "location", lat: 37.33, lng: -121.88 }] }));

    expect(runQaAgent).toHaveBeenCalledTimes(1);
    expect(String(runQaAgent.mock.calls[0][0].text)).toContain("San Jose");
    expect(handleOnboardingStep).not.toHaveBeenCalled();
  });

  // 2c: a truly empty turn (no text, no parts) at a collection step gets a
  // deterministic "type it out" nudge — the loop never runs on nothing and the
  // scripted runner is not called.
  it("empty turn at a care provider collection step gets a type-it-out nudge, not the loop", async () => {
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_experience", onboardingData: { name: "Maria" } });

    await handleInbound(makeEvent("", { parts: [] }));

    expect(runQaAgent).not.toHaveBeenCalled();
    expect(handleOnboardingStep).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(CHAT, expect.stringContaining("couldn't read that"));
  });

  // 2a-media: a photo/document sent WITH a caption at a collection step routes the
  // caption to the loop (the attachment is set aside) instead of falling to the
  // media handler and dropping the caption. Without the fix the caption's fields
  // are lost and the user gets the defensive "I lost that" nudge.
  it("captioned media at a collection step routes the caption text to the loop", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "caregiver";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_experience", onboardingData: { name: "Maria" } });
    extractMediaPart.mockReturnValue({ url: "https://x/img.jpg", type: "image" });

    await handleInbound(makeEvent("6 years, mostly dementia", { parts: [{ type: "image", value: "https://x/img.jpg" }, { type: "text", value: "6 years, mostly dementia" }] }));

    expect(runQaAgent).toHaveBeenCalledTimes(1);
    expect(String(runQaAgent.mock.calls[0][0].text)).toContain("6 years");
    expect(handleOnboardingStep).not.toHaveBeenCalled();
  });
});

// ── Caregiver onboarding agent-loop routing (dark: flag-gated off) ──────────
// The caregiver mirror of the block above. DEFAULT MUST NOT CHANGE: with
// ONBOARDING_AGENT_LOOP unset (or naming only "client"), a caregiver mid-
// signup always runs the scripted runner. Only "caregiver" in the role list
// routes caregiver collection turns to the loop.
describe("care provider onboarding agent-loop flag routing", () => {
  // = the site wizard's fields (2026-09-25): address, photo, job type, availability,
  // services + experience bucket, rate + travel distance, email, 150+ char bio.
  const FULL_CAREGIVER_DATA = {
    name: "Maria", street: "12 Oak St", zipCode: "95134", city: "San Jose", state: "CA", profilePhoto: "https://x/p.jpg",
    jobType: "part_time", availability: { days: ["Monday"], hours: "9am-5pm" },
    specialties: ["dementia"], yearsExperience: "5-10 years",
    hourlyRate: 25, serviceRadius: 10, email: "maria@example.com", bio: "I treat every client like family. ".repeat(6),
  };

  afterEach(() => { delete process.env.ONBOARDING_AGENT_LOOP; });

  // Loop-only: a caregiver collection step ALWAYS routes to the loop as role
  // caregiver (no flag; scripted collection deleted).
  it("care provider collection step routes to the loop as role care provider", async () => {
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_experience", onboardingData: { name: "Maria" } });
    await handleInbound(makeEvent("6 years, mostly dementia"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
    expect(runQaAgent.mock.calls[0][0]).toMatchObject({
      onboardingMode: true,
      onboardingRole: "caregiver",
      userType: "caregiver",
    });
    expect(handleOnboardingStep).not.toHaveBeenCalled();
  });

  it("flag on: a care provider GATE step (awaiting photo) never routes to the loop", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client,care provider";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_awaiting_photo" });
    await handleInbound(makeEvent("did you get my photo?"));
    expect(runQaAgent).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
  });

  it("care provider persistence net: loop saves nothing → the CARE PROVIDER absorber captures the answer", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client,care provider";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_experience", onboardingData: { name: "Maria" } });
    absorbCaregiverFields.mockResolvedValueOnce({ yearsExperience: 6, specialties: ["dementia"] });
    await handleInbound(makeEvent("6 years, mostly dementia"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
    expect(absorbCaregiverFields).toHaveBeenCalled();
    expect(absorbClientFields).not.toHaveBeenCalled();
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)?.onboardingData)
      .toMatchObject({ yearsExperience: 6, specialties: ["dementia"] });
  });

  it("collection completes → drives the membership gate via the scripted runner's __RESUME__ sentinel", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client,care provider";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_bio", onboardingData: { ...FULL_CAREGIVER_DATA, bio: "" } });
    // Simulate the model saving the bio and complete_collection advancing the
    // cursor to the first gate step (what mcp/server.ts does on complete:true).
    runQaAgent.mockImplementationOnce(async (..._a: any[]) => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, {
        ...hoisted.docState.get(`agent_sessions/${PHONE}`),
        onboardingStep: "caregiver_send_membership",
        onboardingData: FULL_CAREGIVER_DATA,
      });
      return "qa reply";
    });
    await handleInbound(makeEvent("I treat every client like family."));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
    // The proactive handoff drives the membership step exactly once, with the
    // no-user-text resume sentinel — and the client handoff never fires.
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
    expect(handleOnboardingStep.mock.calls[0][3]).toMatchObject({ onboardingStep: "caregiver_send_membership" });
    expect(continueAfterClientCollection).not.toHaveBeenCalled();
  });

  it("stuck-signup net: all care provider fields present but the model never called complete_collection → cursor advances to the membership gate", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client,care provider";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_bio", onboardingData: FULL_CAREGIVER_DATA });
    // Loop replies but writes nothing; data is already complete.
    await handleInbound(makeEvent("anything else you need?"));
    expect(runQaAgent).toHaveBeenCalledTimes(1);
    expect(hoisted.docState.get(`agent_sessions/${PHONE}`)?.onboardingStep).toBe("caregiver_send_membership");
    // And the gate is driven in the same turn (no dead-end silence).
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
  });

  it("loop throws before replying: care provider loop is retried once (no scripted fallback)", async () => {
    process.env.ONBOARDING_AGENT_LOOP = "client,care provider";
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_name" });
    runQaAgent.mockRejectedValueOnce(new Error("sonnet timeout")); // retry succeeds
    await handleInbound(makeEvent("Maria"));
    expect(runQaAgent).toHaveBeenCalledTimes(2);
    expect(handleOnboardingStep).not.toHaveBeenCalled();
  });
});

// ── Onboarding checkpoint RESUME (2f, loop-only) ─────────────────────────────
// A paused signup carries an onboardingCheckpoint; on RESUME the loop owns
// conversational collection, so a checkpoint parked on a COLLECTION step must
// not call the (deleted) scripted collection handler. Two sub-cases:
//   - still-missing fields → a warm "here's the next thing" nudge, cursor left
//     on the collection step so the next inbound routes to the loop;
//   - everything already collected → DRIVE the post-collection handoff now (do
//     not just promise "I'll take it from here" and stall on a webhook-passive
//     gate the flow won't advance on its own).
// A checkpoint on a GATE step still resumes through the scripted runner.
describe("onboarding checkpoint RESUME (2f, loop-only)", () => {
  const COMPLETE_CLIENT = {
    firstName: "Sarah", seniorName: "Dorothy", age: 82, relationship: "daughter", careKinds: ["senior"], // required at signup since 2026-10-18
    careNeeds: ["companionship"], homeStreet: "1 Main St", homeZipCode: "95110", sameAsHomeAddress: true,
    city: "San Jose", zipCode: "95110", timeOfDay: "mornings",
    careFrequency: "part_time", startDate: "2026-08-01", selectedDays: ["Mon", "Wed", "Fri"],
    emergencyContactName: "Jane Doe", emergencyContactPhone: "+15551230000", rate: 25,
    email: "sarah@example.com",
  };

  function seedCheckpoint(step: string, data: Record<string, unknown>, userType = "client") {
    seedSession({
      userType,
      onboardingStep: step,
      onboardingCheckpoint: { step, onboardingData: data, savedAt: "2026-07-01T00:00:00.000Z" },
    });
  }

  // The family intake script (2026-10-20) re-asks the first unanswered question
  // itself: a family checkpoint resumes through the step handler's __RESUME__.
  it("RESUME at a family collection step (everything collected) → the script resumes; no nudge, no direct handoff", async () => {
    seedCheckpoint("client_ask_schedule", COMPLETE_CLIENT, "client");
    await handleInbound(makeEvent("RESUME"));
    expect(drivePostCollectionHandoff).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
  });

  it("RESUME at a family collection step with fields still missing → the script resumes (re-asks the next question)", async () => {
    seedCheckpoint("family_ask_days", { firstName: "Sarah", seniorName: "Dorothy" }, "client");
    await handleInbound(makeEvent("RESUME"));
    expect(drivePostCollectionHandoff).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
  });

  // 2026-11-09 (Wave 2, "stuck on Reply resume"): the exact words were the only way out. Now the reply is
  // read with the model — "yes", "continue please" resume; "start over" restarts; anything else is answered
  // normally and the saved checkpoint is kept.
  it("a natural reply ('yes, let's continue please') resumes, read by the model rather than matched as a keyword", async () => {
    seedCheckpoint("caregiver_awaiting_photo", { name: "Maria" }, "caregiver");
    parseWithClaude.mockResolvedValueOnce("resume");
    await handleInbound(makeEvent("yes, let's continue please"));
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
  });

  it("'begin again from the top' is read as start over", async () => {
    seedCheckpoint("family_ask_days", { firstName: "Sarah" }, "client");
    parseWithClaude.mockResolvedValueOnce("restart");
    await handleInbound(makeEvent("can we begin again from the top"));
    expect(handleOnboardingStep).not.toHaveBeenCalled();
    expect(String(sendMessage.mock.calls.at(-1)?.[1])).toContain("Starting fresh");
  });

  it("a question is NOT answered with the resume prompt again — it is handled like any normal message, checkpoint kept", async () => {
    seedCheckpoint("family_ask_days", { firstName: "Sarah" }, "client");
    parseWithClaude.mockResolvedValueOnce("other");
    await handleInbound(makeEvent("what does RosalyCares cost?"));
    const texts = sendMessage.mock.calls.map((c) => String(c[1]));
    expect(texts.some((t) => /saved session from before/i.test(t))).toBe(false);
    expect(handleOnboardingStep.mock.calls.some((c) => c[2] === "__RESUME__")).toBe(false);
    expect((hoisted.docState.get(`agent_sessions/${PHONE}`) as any).onboardingCheckpoint).toBeTruthy();
  });

  it("RESUME at a GATE step still resumes through the scripted runner", async () => {
    seedCheckpoint("caregiver_awaiting_photo", { name: "Maria" }, "caregiver");
    await handleInbound(makeEvent("RESUME"));
    expect(drivePostCollectionHandoff).not.toHaveBeenCalled();
    expect(handleOnboardingStep).toHaveBeenCalledTimes(1);
    expect(handleOnboardingStep.mock.calls[0][2]).toBe("__RESUME__");
  });
});

// ── Double-reply fall-through guard (U9) ─────────────────────────────────────
// Validated bug: runQaAgent sends its own reply, then a post-send write
// (persistence net / cursor update / Zep push) could throw into a shared catch
// that fell through to handleOnboardingStep — sending a SECOND, contradictory
// reply from stale pre-turn state. Fix: a loopReplied flag gates the catch.
describe("onboarding agent-loop double-send guard (U9)", () => {
  const defaultCollectionImpl = hoisted.collection.getMockImplementation();
  afterEach(() => {
    delete process.env.ONBOARDING_AGENT_LOOP;
    // Restore the plain collection() implementation — the first test in this
    // block installs a stateful override that must not leak into later tests.
    if (defaultCollectionImpl) hoisted.collection.mockImplementation(defaultCollectionImpl);
  });

  it("persistence-net write throws after runQaAgent resolves → exactly one send, admin_alerts written, handleOnboardingStep NOT called", async () => {
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_name", onboardingData: {} });

    // runQaAgent resolves — its own reply already went out via the mocked
    // client — then the FIRST post-send read (`db.collection("agent_sessions")
    // .doc(phone).get()`, used to re-check the cursor/onboardingData) throws.
    // This simulates the validated failure mode: a post-send write/read fails
    // after the loop has already replied. Only calls to agent_sessions/{phone}
    // .get() made AFTER runQaAgent resolves should throw — earlier calls (the
    // session lookup at the top of the turn) must behave normally, so gate the
    // throw on a flag flipped inside the runQaAgent mock itself.
    let afterLoopReplied = false;
    runQaAgent.mockImplementationOnce(async (..._a: any[]) => {
      afterLoopReplied = true;
      return "qa reply";
    });
    const realCollection = hoisted.collection.getMockImplementation()!;
    hoisted.collection.mockImplementation((name: string) => {
      const ref = realCollection(name);
      if (name === "agent_sessions") {
        const realDoc = ref.doc;
        ref.doc = (id?: string) => {
          const docRef = realDoc(id);
          if (id === PHONE) {
            const realGet = docRef.get;
            docRef.get = vi.fn(async () => {
              if (afterLoopReplied) throw new Error("firestore unavailable");
              return realGet();
            });
          }
          return docRef;
        };
      }
      return ref;
    });

    await handleInbound(makeEvent("Sarah"));

    // Loop's own reply already went out; the guarded catch must record the
    // failure and STOP — never fall through to a second, contradictory reply
    // from the scripted runner.
    expect(handleOnboardingStep).not.toHaveBeenCalled();
    expect(hoisted.docState.get("admin_alerts/auto-add")).toMatchObject({
      type: "onboarding_loop_post_send_write_failed",
    });
  });

  it("agent loop throws before replying → loop is retried, handleOnboardingStep is NOT called (2d)", async () => {
    seedSession({ userType: "caregiver", onboardingStep: "caregiver_ask_name" });
    runQaAgent.mockRejectedValueOnce(new Error("sonnet timeout")); // retry succeeds

    await handleInbound(makeEvent("Sarah"));

    expect(runQaAgent).toHaveBeenCalledTimes(2);
    expect(handleOnboardingStep).not.toHaveBeenCalled();
  });
});

// ── userHasRealOnboardingProgress — the "seeded users doc ≠ returning user" guard ──
// createWebOnboardingSession seeds users/{uid} at /start OTP time, seconds before
// the first inbound. Treating bare doc-existence as "returning" marked every fresh
// web signup onboardingStep:"complete" and skipped onboarding entirely (2026-07-08
// live bug: new caregiver greeted "Good to hear from you again!").
describe("userHasRealOnboardingProgress", () => {
  beforeEach(() => hoisted.reset());

  it("seeded stub (uid/phone/userType/name only) → false", async () => {
    expect(await userHasRealOnboardingProgress("uid-1", {
      uid: "uid-1", phone: PHONE, userType: "caregiver", name: "Imran",
    })).toBe(false);
  });

  it("client with seniorIds → true", async () => {
    expect(await userHasRealOnboardingProgress("uid-2", {
      uid: "uid-2", phone: PHONE, userType: "client", seniorIds: ["s1"],
    })).toBe(true);
  });

  it("client with legacy singular seniorId → true", async () => {
    expect(await userHasRealOnboardingProgress("uid-3", {
      uid: "uid-3", userType: "client", seniorId: "s1",
    })).toBe(true);
  });

  it("care provider with a caregivers/{uid} doc that progressed (pending_review) → true", async () => {
    hoisted.docState.set("caregivers/uid-4", { phone: PHONE, status: "pending_review" });
    expect(await userHasRealOnboardingProgress("uid-4", {
      uid: "uid-4", userType: "caregiver", name: "Imran",
    })).toBe(true);
  });

  // 2026-09-26 live: the web bridge pre-creates caregivers/{uid} on the first
  // "Hey Evia" (status onboarding / in_progress), so a bare doc is NOT progress —
  // treating it as such marked a brand-new caregiver "complete" on their second
  // text and skipped the whole questionnaire.
  it("care provider whose caregivers/{uid} doc is still the in-progress wizard shell → false", async () => {
    hoisted.docState.set("caregivers/uid-7", {
      phone: PHONE, uid: "uid-7", name: "Hamse Mahad", status: "onboarding",
      onboardingStatus: "in_progress", wizardStep: "location", emailVerified: true,
    });
    expect(await userHasRealOnboardingProgress("uid-7", {
      uid: "uid-7", userType: "caregiver", name: "Hamse Mahad",
    })).toBe(false);
  });

  it.each([
    ["wizard finished", { onboardingStatus: "profile_complete", status: "onboarding" }],
    ["membership paid", { onboardingStatus: "profile_complete", membershipPaid: true }],
    ["background check submitted", { verificationStatus: "submitted" }],
    ["active", { status: "active" }],
  ])("care provider doc past the wizard (%s) → true", async (_label, doc) => {
    hoisted.docState.set("caregivers/uid-8", { phone: PHONE, uid: "uid-8", ...doc });
    expect(await userHasRealOnboardingProgress("uid-8", {
      uid: "uid-8", userType: "caregiver", name: "Imran",
    })).toBe(true);
  });

  // 2026-08-24 fix: a client who finished the website wizard has
  // jobPostingCompleted:true but no seniorId/seniorIds for the PRIMARY
  // recipient (only additional household recipients append to seniorIds) —
  // without this, texting Evia for the first time after finishing the wizard
  // looked identical to a brand-new signup and restarted the whole conversation.
  it("client with jobPostingCompleted:true (website wizard finished, no seniorId yet) → true", async () => {
    expect(await userHasRealOnboardingProgress("uid-5", {
      uid: "uid-5", userType: "client", jobPostingCompleted: true,
    })).toBe(true);
  });

  it("client with jobPostingCompleted:false → false", async () => {
    expect(await userHasRealOnboardingProgress("uid-6", {
      uid: "uid-6", userType: "client", jobPostingCompleted: false,
    })).toBe(false);
  });
});

// resolvePrimarySeniorId — getSeniorProfile("") returns null with zero
// context, so this must never resolve to "" for a client with real progress.
describe("resolvePrimarySeniorId", () => {
  it("prefers the explicit seniorId when set", () => {
    expect(resolvePrimarySeniorId("uid-1", { seniorId: "s1", seniorIds: ["s2"] })).toBe("s1");
  });

  it("falls back to the first seniorIds entry", () => {
    expect(resolvePrimarySeniorId("uid-1", { seniorIds: ["s2", "s3"] })).toBe("s2");
  });

  it("falls back to the client's own uid for a wizard-only client (senior_profiles/{uid})", () => {
    expect(resolvePrimarySeniorId("uid-1", { jobPostingCompleted: true })).toBe("uid-1");
  });

  it("resolves to empty string when there's genuinely no progress at all", () => {
    expect(resolvePrimarySeniorId("uid-1", {})).toBe("");
  });
});
