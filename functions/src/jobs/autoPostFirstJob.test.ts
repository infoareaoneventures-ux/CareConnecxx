import { describe, it, expect, vi, beforeEach } from "vitest";

// A family's first job goes up on its own once identity, membership and the care plan are done, in any order and from
// either side (founders, 2026-12-17; live: Samira verified and paid and nothing was posted).

const h = vi.hoisted(() => ({
  docs: new Map<string, any>(),
  created: [] as Array<{ path: string; data: any }>,
  bells: [] as any[],
  texts: [] as string[],
}));
vi.mock("firebase-admin", () => {
  const firestore = Object.assign(() => ({
    collection: (name: string) => ({
      where: (_f: string, _op: string, v: any) => ({ limit: () => ({ get: async () => {
        const docs = [...h.docs.entries()].filter(([p, d]) => p.startsWith(`${name}/`) && d.clientId === v);
        return { empty: docs.length === 0, docs: docs.map(([p, d]) => ({ id: p.split("/")[1], data: () => d })) };
      } }) }),
      doc: (id: string) => ({
        id,
        get: async () => ({ exists: h.docs.has(`${name}/${id}`), data: () => h.docs.get(`${name}/${id}`) }),
        create: async (d: any) => {
          if (h.docs.has(`${name}/${id}`)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
          h.docs.set(`${name}/${id}`, d); h.created.push({ path: `${name}/${id}`, data: d });
        },
        set: async (d: any) => { h.docs.set(`${name}/${id}`, { ...(h.docs.get(`${name}/${id}`) ?? {}), ...d }); },
        collection: () => ({ add: async (d: any) => { h.bells.push(d); } }),
      }),
    }),
  }), { FieldValue: { serverTimestamp: () => "__ts__" } });
  return { __esModule: true, default: { firestore }, firestore };
});
vi.mock("../sms", () => ({ sendSMSToUser: vi.fn(async (_uid: string, m: string) => { h.texts.push(m); }) }));
vi.mock("../agents/jobPostCoords", () => ({ resolveJobPostPoint: vi.fn(async () => ({ lat: 37.3, lng: -121.9, geoPrecision: "street" })) }));
vi.mock("../config/appUrl", () => ({ appLink: (p: string) => `https://www.rosalycares.com${p}` }));

import { maybeAutoPostFirstJob, readyToPost, jobPostFromSavedRequest, AUTO_POSTED_TEXT } from "./autoPostFirstJob";

const ready = () => {
  h.docs.set("users/fam1", { firstName: "Samira", identityCheckStatus: "verified", membershipStatus: "active" });
  h.docs.set("carePlans/fam1", { carePlanReviewedAt: "2026-12-17T16:00:00Z" });
  h.docs.set("job_postings/fam1", { city: "San Jose", state: "CA", zipCode: "95112", street: "1 Secret St", careNeeds: ["Medication Reminders"], rate: 10 });
};

beforeEach(() => { h.docs.clear(); h.created.length = 0; h.bells.length = 0; h.texts.length = 0; });

describe("the first job is posted on its own", () => {
  it("needs all three: identity verified, membership active, care plan confirmed", () => {
    const u = { identityCheckStatus: "verified", membershipStatus: "active" };
    const cp = { carePlanReviewedAt: "x" };
    expect(readyToPost(u, cp)).toBe(true);
    expect(readyToPost({ ...u, identityCheckStatus: "pending" }, cp)).toBe(false);
    expect(readyToPost({ ...u, membershipStatus: "canceled" }, cp)).toBe(false);
    expect(readyToPost({ identityCheckStatus: "verified", subscriptionActive: true }, cp)).toBe(true);
    expect(readyToPost(u, {})).toBe(false);
    expect(readyToPost({ ...u, userType: "caregiver" }, cp)).toBe(false);
  });

  it("posts the saved care request once, without the street, and tells the family by text and bell", async () => {
    ready();
    const r = await maybeAutoPostFirstJob("fam1");
    expect(r).toEqual({ posted: true, jobId: "fam1" });
    const post = h.created[0];
    expect(post.path).toBe("job_posts/fam1");
    expect(post.data).toMatchObject({ clientId: "fam1", status: "open", city: "San Jose", rate: 10, careTypes: ["Medication Reminders"], title: "Senior care in San Jose", lat: 37.3, source: "auto_post" });
    expect(JSON.stringify(post.data)).not.toContain("1 Secret St");
    expect(h.texts).toEqual([AUTO_POSTED_TEXT]);
    expect(h.bells[0]).toMatchObject({ type: "job_posted", title: "Your job is posted" });
    expect(h.docs.get("users/fam1").jobPostingCompleted).toBe(true);

    // A second run (the other trigger, a retry) posts nothing and says nothing.
    expect(await maybeAutoPostFirstJob("fam1")).toEqual({ posted: false, reason: "already_posted" });
    expect(h.created).toHaveLength(1);
    expect(h.texts).toHaveLength(1);
  });

  it("leaves a family who already has a post alone", async () => {
    ready();
    h.docs.set("job_posts/other", { clientId: "fam1", status: "open" });
    expect(await maybeAutoPostFirstJob("fam1")).toEqual({ posted: false, reason: "already_posted" });
    expect(h.created).toHaveLength(0);
  });

  it("waits while anything is missing", async () => {
    ready();
    h.docs.set("carePlans/fam1", {});
    expect((await maybeAutoPostFirstJob("fam1")).posted).toBe(false);
    ready();
    h.docs.delete("job_postings/fam1");
    expect(await maybeAutoPostFirstJob("fam1")).toEqual({ posted: false, reason: "no_care_request" });
    expect(h.texts).toHaveLength(0);
  });

  it("a flexible rate and a child's stage come through like the site's own post", () => {
    const doc = jobPostFromSavedRequest("fam1", { city: "Gilroy", careNeeds: ["Baby Care"], relationship: "Child", careRecipientAgeRange: "toddler", rate: 0 }, "Ana", null);
    expect(doc).toMatchObject({ rate: 0, rateFlexible: true, title: "Child care in Gilroy", ageRanges: ["toddler"] });
  });
});
