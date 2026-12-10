import { describe, it, expect, vi, beforeEach } from "vitest";

const hoisted = vi.hoisted(() => {
  const docState  = new Map<string, any>();
  const collState = new Map<string, any[]>();
  const sets:    Array<{ path: string; data: any; opts?: any }> = [];
  const updates: Array<{ path: string; data: any }> = [];

  const makeDocRef = (path: string) => ({
    id: path.split("/").pop(),
    path,
    get: vi.fn(async () => ({
      exists: docState.has(path),
      data:   () => docState.get(path),
      ref:    makeDocRef(path),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      sets.push({ path, data, opts });
      const prev = docState.get(path) ?? {};
      docState.set(path, opts?.merge ? { ...prev, ...data } : data);
    }),
    update: vi.fn(async (data: any) => {
      updates.push({ path, data });
      docState.set(path, { ...(docState.get(path) ?? {}), ...data });
    }),
    collection: (sub: string) => makeCollRef(`${path}/${sub}`),
  });

  const makeCollRef = (path: string): any => {
    const ref: any = {};
    ref.doc = (id?: string) => makeDocRef(`${path}/${id ?? `auto-${sets.length}`}`);
    ref.where   = (..._a: any[]) => ref;
    ref.orderBy = (..._a: any[]) => ref;
    ref.limit   = (..._a: any[]) => ref;
    ref.get = vi.fn(async () => {
      const items = collState.get(path) ?? [];
      return { empty: items.length === 0, size: items.length, docs: items.map((d: any, i: number) => ({ id: d.id ?? `doc-${i}`, data: () => d, ref: makeDocRef(`${path}/${d.id ?? `doc-${i}`}`) })) };
    });
    return ref;
  };

  return {
    docState, collState, sets, updates,
    collectionMock: vi.fn((p: string) => makeCollRef(p)),
    reset: () => { docState.clear(); collState.clear(); sets.length = 0; updates.length = 0; },
  };
});

vi.mock("firebase-admin", () => ({
  __esModule: true,
  default: { firestore: () => ({ collection: hoisted.collectionMock }) },
  firestore: Object.assign(() => ({ collection: hoisted.collectionMock }), {
    FieldValue: {
      arrayUnion:      (...v: any[]) => ({ __arrayUnion: v }),
      arrayRemove:     (...v: any[]) => ({ __arrayRemove: v }),
      increment:       (n: number) => ({ __increment: n }),
      delete:          () => ({ __delete: true }),
      serverTimestamp: () => ({ __serverTimestamp: true }),
    },
  }),
}));

vi.mock("../../observability/auditLog", () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
  logHealthDataAccessed: vi.fn().mockResolvedValue(undefined),
  logBookingCreated:     vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../memory/memoryFiles", () => ({
  readMemoryFile:  vi.fn().mockResolvedValue(""),
  writeMemoryFile: vi.fn().mockResolvedValue(undefined),
  MemoryFile: {},
}));

vi.mock("../../memory/preferences", () => ({
  getPreferences: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../agents/caregiverSearch", () => ({
  presentCaregiverSearch: vi.fn(async () => ({ status: "shown", total: 0, shown: [], offset: 0, hasMore: false })),
  searchCaregivers: vi.fn(async () => ({ total: 0, caregivers: [], hasLocation: false, filters: {} })),
}));

import { handleToolCall } from "../server";

describe("discovery tools", () => {
  beforeEach(() => hoisted.reset());

  describe("get_caregiver_info (the care provider profile page as data, 2026-09-19; reviews folded in 2026-09-03)", () => {
    it("requires caregiverId", async () => {
      const r = await handleToolCall("get_caregiver_info", {}) as any;
      expect(r._toolError).toBe(true);
    });

    it("returns NOT_FOUND for a missing care provider", async () => {
      const r = await handleToolCall("get_caregiver_info", { caregiverId: "ghost" }) as any;
      expect(r._toolError).toBe(true);
      expect(r.code).toBe("NOT_FOUND");
    });

    it("returns the profile AND recent reviews + average rating in one call", async () => {
      hoisted.collState.set("reviews", [
        { rating: 5, comment: "Great with my dad", createdAt: "2026-05-01" },
        { rating: 4, comment: "Punctual and kind",  createdAt: "2026-04-15" },
      ]);
      // The page reads users/{id} over publicCaregiverProfiles/{id} — never the raw caregivers doc.
      hoisted.docState.set("publicCaregiverProfiles/cg1", { onboardingStatus: "profile_complete", verificationStatus: "approved", membershipStatus: "active", name: "Alice", rating: 4.7, reviewCount: 12, hourlyRate: 30 });
      const r = await handleToolCall("get_caregiver_info", { caregiverId: "cg1" }) as any;
      expect(r.success).toBe(true);
      expect(r.results.name).toBe("Alice");
      expect(r.results.hourlyRate).toBe(30);
      expect(r.results.billedHourlyRate).toBe(32.7);
      expect(r.results.averageRating).toBe(4.7);
      expect(r.results.totalReviews).toBe(12);
      expect(r.results.recentReviews).toHaveLength(2);
      expect(r.results.reviews[0]).toMatchObject({ reviewerName: "A client", rating: 5, comment: "Great with my dad" });
      expect(r.results.actions).toEqual({ primary: "request_interview", message: true, review: null });
      expect(r.results.published).toBe(true);
    });

    it("caps reviewLimit at 20", async () => {
      hoisted.docState.set("publicCaregiverProfiles/cg1", { name: "Alice" });
      const r = await handleToolCall("get_caregiver_info", { caregiverId: "cg1", reviewLimit: 999 }) as any;
      expect(r.success).toBe(true);
    });

    it("an account with no published profile is flagged so RosalyCares never quotes the page defaults as facts", async () => {
      hoisted.docState.set("users/cg9", { firstName: "New", lastName: "Caregiver" });
      const r = await handleToolCall("get_caregiver_info", { caregiverId: "cg9" }) as any;
      expect(r.success).toBe(true);
      expect(r.results.published).toBe(false);
      expect(r.instruction).toContain("not listed on the site yet");
    });
  });

  describe("save_caregiver_favorite", () => {
    it("requires both ids", async () => {
      const r = await handleToolCall("save_caregiver_favorite", { clientId: "c1" }) as any;
      expect(r._toolError).toBe(true);
    });

    it("returns NOT_FOUND if care provider doesn't exist", async () => {
      const r = await handleToolCall("save_caregiver_favorite", { clientId: "c1", caregiverId: "ghost" }) as any;
      expect(r._toolError).toBe(true);
      expect(r.code).toBe("NOT_FOUND");
    });

    it("arrayUnions the care provider into savedCaregiverIds", async () => {
      hoisted.docState.set("caregivers/cg1", { name: "Alice" });
      const r = await handleToolCall("save_caregiver_favorite", { clientId: "c1", caregiverId: "cg1" }) as any;
      expect(r.success).toBe(true);
      expect(r.saved).toBe(true);
      const userSet = hoisted.sets.find(s => s.path === "users/c1");
      expect(userSet?.data.savedCaregiverIds).toEqual({ __arrayUnion: ["cg1"] });
    });
  });

  describe("unsave_caregiver_favorite", () => {
    it("arrayRemoves the care provider", async () => {
      const r = await handleToolCall("unsave_caregiver_favorite", { clientId: "c1", caregiverId: "cg1" }) as any;
      expect(r.success).toBe(true);
      const userSet = hoisted.sets.find(s => s.path === "users/c1");
      expect(userSet?.data.savedCaregiverIds).toEqual({ __arrayRemove: ["cg1"] });
    });
  });

});
