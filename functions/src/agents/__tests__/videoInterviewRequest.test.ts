import { describe, it, expect, vi, beforeEach } from "vitest";

// Shared implementation (2026-09-06) behind BOTH the website's
// ScheduleInterviewModal (via createVideoInterviewRequest.ts) and Evia's
// schedule_interview / respond_to_job_application MCP tools. Before this,
// Evia had its own independent write with no caregiver-eligibility check and
// no rate limit — these tests lock in parity with the site's real rules.

const hoisted = vi.hoisted(() => {
  const docState = new Map<string, any>();

  const makeDocRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: vi.fn(async () => ({ id: path.split("/").pop(), exists: docState.has(path), data: () => docState.get(path) })),
    set: vi.fn(async (data: any, opts?: any) => {
      const prev = docState.get(path) ?? {};
      docState.set(path, opts?.merge ? { ...prev, ...data } : data);
    }),
    update: vi.fn(async (data: any) => {
      const prev = docState.get(path) ?? {};
      docState.set(path, { ...prev, ...data });
    }),
  });
  const DOC_ID_SENTINEL = "__id__";
  // Minimal .where(...).limit(n).get() — filters docState entries whose path
  // starts with this collection's path. Supports one equality clause
  // (field, "==", value) or one document-id membership clause
  // (DOC_ID_SENTINEL, "in", string[]) — whichever the caller applies last —
  // only what the name-fallback lookup needs.
  const makeQuery = (path: string, clause?: { field: string; op: string; value: unknown }) => ({
    where: (f: string, op: string, v: unknown) => makeQuery(path, { field: f, op, value: v }),
    limit: (_n: number) => makeQuery(path, clause),
    get: async () => {
      const prefix = `${path}/`;
      const docs = [...docState.entries()]
        .filter(([p, data]) => {
          if (!p.startsWith(prefix) || p.slice(prefix.length).includes("/")) return false;
          if (!clause) return true;
          if (clause.field === DOC_ID_SENTINEL) {
            return clause.op === "in" && (clause.value as string[]).includes(p.slice(prefix.length));
          }
          return data?.[clause.field] === clause.value;
        })
        .map(([p, data]) => ({ id: p.slice(prefix.length), exists: true, data: () => data }));
      return { empty: docs.length === 0, docs };
    },
  });
  const makeCollRef = (path: string): any => ({
    doc: (id?: string) => makeDocRef(`${path}/${id ?? `auto_${Math.random().toString(36).slice(2)}`}`),
    where: (field: string, op: string, value: unknown) => makeQuery(path, { field, op, value }),
  });

  const runTransactionMock = async (fn: (t: any) => Promise<any>) => {
    const t = {
      get:    (ref: any) => ref.get(),
      set:    (ref: any, data: any, opts?: any) => ref.set(data, opts),
      update: (ref: any, data: any) => ref.update(data),
      create: (ref: any, data: any) => ref.set(data),
    };
    return fn(t);
  };

  return {
    docState,
    collectionMock: vi.fn((p: string) => makeCollRef(p)),
    runTransactionMock,
    reset: () => docState.clear(),
    DOC_ID_SENTINEL,
  };
});

vi.mock("firebase-admin", () => {
  const firestoreFn = Object.assign(
    () => ({ collection: hoisted.collectionMock, runTransaction: hoisted.runTransactionMock }),
    {
      Timestamp: {
        now: () => {
          const ms = Date.now();
          return { toMillis: () => ms, toDate: () => new Date(ms) };
        },
      },
      FieldPath: {
        documentId: () => hoisted.DOC_ID_SENTINEL,
      },
    },
  );
  const stub = { apps: [{}], initializeApp: () => ({}), firestore: firestoreFn };
  return { __esModule: true, default: stub, ...stub };
});

vi.mock("../../observability/auditLog", () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

import { requestVideoInterview, VideoInterviewRequestError } from "../videoInterviewRequest";

const CLIENT = "client_1";
const CAREGIVER = "cg_1";
const FUTURE_ISO = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const PAST_ISO = new Date(Date.now() - 60 * 60 * 1000).toISOString();

beforeEach(() => {
  hoisted.reset();
  hoisted.docState.set(`publicCaregiverProfiles/${CAREGIVER}`, { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "Alice Rivera", photoURL: "https://x/alice.jpg" });
  hoisted.docState.set(`users/${CLIENT}`, { name: "A Family", photoURL: "https://x/family.jpg" });
});

describe("requestVideoInterview", () => {
  it("creates nothing when the care provider has blocked the family, and never says why (2026-12-12)", async () => {
    hoisted.docState.set(`users/${CAREGIVER}`, { blockedUsers: [CLIENT] });
    await expect(requestVideoInterview({ clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test" }))
      .rejects.toMatchObject({ code: "failed-precondition", message: "This person isn't available." });
    expect([...hoisted.docState.keys()].some((k) => k.startsWith("video_interviews/"))).toBe(false);
  });

  it("creates a video_interviews doc with resolved names/photos, status requested", async () => {
    const result = await requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test",
    });
    expect(result.status).toBe("requested");
    expect(result.clientId).toBe(CLIENT);
    expect(result.caregiverId).toBe(CAREGIVER);
    expect(result.caregiverName).toBe("Alice Rivera");
    expect(result.clientName).toBe("A Family");
    expect(result.caregiverPhoto).toBe("https://x/alice.jpg");
    expect(result.clientPhotoURL).toBe("https://x/family.jpg");
    const stored = hoisted.docState.get(`video_interviews/${result.id}`);
    expect(stored).toMatchObject({ status: "requested", clientId: CLIENT, caregiverId: CAREGIVER });
  });

  it("rejects a care provider who isn't in publicCaregiverProfiles (not bookable) — the site's own eligibility gate", async () => {
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: "not_bookable", scheduledTime: FUTURE_ISO, source: "test",
    })).rejects.toMatchObject({ code: "failed-precondition" } satisfies Partial<VideoInterviewRequestError>);
  });

  it("rejects a scheduledTime in the past", async () => {
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: PAST_ISO, source: "test",
    })).rejects.toMatchObject({ code: "invalid-argument" });
  });

  it("rejects a jobId that doesn't belong to this client", async () => {
    hoisted.docState.set("job_posts/job_1", { clientId: "someone_else" });
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, jobId: "job_1", source: "test",
    })).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("accepts a jobId that does belong to this client, and falls back to a caller-supplied jobTitle when the job doc has none", async () => {
    hoisted.docState.set("job_posts/job_1", { clientId: CLIENT });
    const result = await requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO,
      jobId: "job_1", jobTitle: "Overnight care", source: "test",
    });
    expect(result.jobId).toBe("job_1");
    expect(result.jobTitle).toBe("Overnight care");
  });

  // 2026-09-06: Evia's schedule_interview tool only ever has a jobId to work
  // with, no reason to already know the post's title — auto-deriving from
  // the job doc itself means the tool doesn't need a redundant jobTitle input.
  it("derives jobTitle from the job doc itself when present, overriding any caller-supplied value", async () => {
    hoisted.docState.set("job_posts/job_1", { clientId: CLIENT, title: "Senior care in San Jose" });
    const result = await requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO,
      jobId: "job_1", jobTitle: "stale caller-supplied title", source: "test",
    });
    expect(result.jobTitle).toBe("Senior care in San Jose");
  });

  it("stores notes when provided", async () => {
    const result = await requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO,
      notes: "Ask about weekend availability", source: "test",
    });
    expect(result.notes).toBe("Ask about weekend availability");
  });

  it("links applicationId to job_applications (RosalyCares' job-application-accept flow) without touching the site's clientName/caregiverName resolution", async () => {
    hoisted.docState.set("job_applications/app_1", { status: "pending" });
    const result = await requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO,
      applicationId: "app_1", source: "test",
    });
    expect(hoisted.docState.get("job_applications/app_1")).toMatchObject({ interviewId: result.id });
  });

  it("enforces the same 5-per-day cap the site's callable enforces, across 5 DIFFERENT care providers", async () => {
    for (let i = 0; i < 5; i++) {
      hoisted.docState.set(`publicCaregiverProfiles/cg_new_${i}`, { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: `New Care Provider ${i}` });
      await requestVideoInterview({ clientId: CLIENT, caregiverId: `cg_new_${i}`, scheduledTime: FUTURE_ISO, source: "test" });
    }
    hoisted.docState.set("publicCaregiverProfiles/cg_new_6", { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "One Too Many" });
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: "cg_new_6", scheduledTime: FUTURE_ISO, source: "test",
    })).rejects.toMatchObject({ code: "resource-exhausted" });
  });

  // 2026-09-06 (Hamse): the cap is meant to stop spamming many DIFFERENT
  // caregivers in one day, not to cap legitimate back-and-forth scheduling
  // with a caregiver the family is already talking to (e.g. Evia relaying a
  // counter-proposed time and re-submitting once they agree) — every round of
  // that negotiation used to burn the same daily quota as contacting a
  // stranger.
  it("does NOT cap repeated requests to the SAME care provider (rescheduling/counter-proposal negotiation)", async () => {
    for (let i = 0; i < 8; i++) {
      await requestVideoInterview({ clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test" });
    }
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test",
    })).resolves.toMatchObject({ caregiverId: CAREGIVER });
  });

  it("still caps at 5 distinct care providers even when some requests are repeats of an already-contacted one", async () => {
    // Contact CAREGIVER (already-seeded) 3 times, then 4 NEW distinct caregivers —
    // 5 distinct caregivers total, the repeats to CAREGIVER shouldn't count.
    for (let i = 0; i < 3; i++) {
      await requestVideoInterview({ clientId: CLIENT, caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test" });
    }
    for (let i = 0; i < 4; i++) {
      hoisted.docState.set(`publicCaregiverProfiles/cg_extra_${i}`, { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: `Extra ${i}` });
      await requestVideoInterview({ clientId: CLIENT, caregiverId: `cg_extra_${i}`, scheduledTime: FUTURE_ISO, source: "test" });
    }
    hoisted.docState.set("publicCaregiverProfiles/cg_extra_5", { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "Sixth Distinct" });
    await expect(requestVideoInterview({
      clientId: CLIENT, caregiverId: "cg_extra_5", scheduledTime: FUTURE_ISO, source: "test",
    })).rejects.toMatchObject({ code: "resource-exhausted" });
  });

  it("does not cap a DIFFERENT client's requests", async () => {
    hoisted.docState.set("users/client_2", { name: "Another Family" });
    for (let i = 0; i < 5; i++) {
      hoisted.docState.set(`publicCaregiverProfiles/cg_c1_${i}`, { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: `Care Provider ${i}` });
      await requestVideoInterview({ clientId: CLIENT, caregiverId: `cg_c1_${i}`, scheduledTime: FUTURE_ISO, source: "test" });
    }
    await expect(requestVideoInterview({
      clientId: "client_2", caregiverId: CAREGIVER, scheduledTime: FUTURE_ISO, source: "test",
    })).resolves.toMatchObject({ clientId: "client_2" });
  });

  // 2026-09-09 (live-caught): Evia doesn't always have the caregiver's real
  // id in context (referencing someone named several turns earlier with no
  // fresh search in between) and falls back to passing their NAME as
  // caregiverId — which used to fail identically no matter what date/time
  // was tried, since a name is never a real doc id.
  describe("name-shaped caregiverId fallback, scoped to this family (2026-09-09)", () => {
    const PHONE = "+15551234567";

    it("resolves a care provider by exact name when the id lookup misses, scoped to this family's shownCaregiverIds", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER] });
      const result = await requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      });
      // The REAL doc id, never the name, everywhere it matters.
      expect(result.caregiverId).toBe(CAREGIVER);
      expect(result.caregiverName).toBe("Alice Rivera");
      const stored = hoisted.docState.get(`video_interviews/${result.id}`);
      expect(stored).toMatchObject({ caregiverId: CAREGIVER });
    });

    it("resolves a first name alone within this family's own care providers (live 2026-11-16: \"Hire Riya\")", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER] });
      const result = await requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      });
      expect(result.caregiverId).toBe(CAREGIVER);
    });

    it("still fails when no care provider matches that name within this family's shown list", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER] });
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "Nobody Real", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      })).rejects.toMatchObject({ code: "failed-precondition" });
    });

    it("does not attempt a name lookup for a space-free id that simply doesn't exist (real ids never contain spaces)", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER] });
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "not_a_real_id", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      })).rejects.toMatchObject({ code: "failed-precondition" });
    });

    it("stores the resolved real id in the daily rate-limit tracker too, not the name", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER] });
      await requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      });
      const limit = hoisted.docState.get(`interviewRequestLimits/${CLIENT}`);
      expect(limit.caregiverIds).toEqual([CAREGIVER]);
    });

    // The exact risk flagged before shipping: an unscoped name match could
    // book a complete stranger who happens to share a name with the
    // caregiver the family actually meant.
    it("SAFETY: never matches a same-named care provider this family was never shown (a stranger), even though a global name search would find them", async () => {
      // A second, unrelated caregiver with the identical name, never shown to
      // this family — only reachable via a global (unscoped) name search.
      hoisted.docState.set("publicCaregiverProfiles/cg_stranger", { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "Alice Rivera" });
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [] }); // never shown Alice at all
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      })).rejects.toMatchObject({ code: "failed-precondition" });
    });

    // 2026-09-09: collapsing this into the same flat "not available" error as
    // a genuine no-match left the agent nothing to ask the family other than
    // a dead end. It still fails closed (never guesses), but now surfaces
    // the tied candidates so the agent can ask which one, then retry with
    // the correct id.
    it("SAFETY: fails closed (does not guess) when two care providers this family has BOTH been shown share the same name, but surfaces both as candidates", async () => {
      hoisted.docState.set("publicCaregiverProfiles/cg_alice2", { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "Alice Rivera", hourlyRate: 25 });
      hoisted.docState.set(`agent_sessions/${PHONE}`, { shownCaregiverIds: [CAREGIVER, "cg_alice2"] });
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      })).rejects.toMatchObject({
        code: "ambiguous",
        candidates: expect.arrayContaining([
          { id: CAREGIVER, hourlyRate: 0 },
          { id: "cg_alice2", hourlyRate: 25 },
        ]),
      });
    });

    it("fails closed with no phone at all — never falls back to an unscoped global search", async () => {
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test",
      })).rejects.toMatchObject({ code: "failed-precondition" });
    });

    it("fails closed when the session has no shownCaregiverIds at all", async () => {
      hoisted.docState.set(`agent_sessions/${PHONE}`, {});
      await expect(requestVideoInterview({
        clientId: CLIENT, caregiverId: "Alice Rivera", scheduledTime: FUTURE_ISO, source: "test", phone: PHONE,
      })).rejects.toMatchObject({ code: "failed-precondition" });
    });
  });
});
