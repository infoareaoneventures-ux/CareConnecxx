import { describe, it, expect, vi, beforeEach } from "vitest";

// A family's block also stops applications (2026-12-12).
const hoisted = vi.hoisted(() => ({ docs: new Map<string, any>(), adds: [] as any[] }));
vi.mock("firebase-admin", () => {
  const firestore = () => ({
    collection: (c: string) => {
      const q: any = { where: () => q, limit: () => q, get: async () => ({ empty: true, docs: [] }) };
      return { ...q, doc: (id: string) => ({ get: async () => ({ exists: hoisted.docs.has(`${c}/${id}`), data: () => hoisted.docs.get(`${c}/${id}`) }) }), add: async (d: any) => { hoisted.adds.push(d); return { id: "app1" }; } };
    },
  });
  return { __esModule: true, default: { firestore }, firestore };
});
vi.mock("../../observability/auditLog", () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("../caregiverAccessGate", () => ({ caregiverBlockReason: () => null, jobRequiresTransport: () => false }));

import { submitJobApplication } from "../jobApplicationSubmit";

beforeEach(() => {
  hoisted.docs.clear(); hoisted.adds.length = 0;
  hoisted.docs.set("job_posts/j1", { status: "open", clientId: "fam1", title: "Evening care" });
  hoisted.docs.set("caregivers/cg1", { name: "Alice" });
});

describe("submitJobApplication and blocks", () => {
  it("writes the application normally, and nothing once the family has blocked the applicant", async () => {
    expect(await submitJobApplication({ caregiverId: "cg1", jobId: "j1", source: "test" })).toMatchObject({ ok: true });
    expect(hoisted.adds).toHaveLength(1);
    hoisted.docs.set("users/fam1", { blockedUsers: ["cg1"] });
    expect(await submitJobApplication({ caregiverId: "cg1", jobId: "j1", source: "test" })).toEqual({ ok: false, code: "UNAVAILABLE", message: "This person isn't available." });
    expect(hoisted.adds).toHaveLength(1);
  });
});
