import { describe, it, expect, vi, beforeEach } from "vitest";

// Security gap #3 (docs/reports/2026-12-25-security-gaps-PRIVATE.md, fixed 2026-12-26): any signed-in
// user could push any wording to any user. Now: your own uid, or the admin role (admin/requireAdmin.ts).

const hoisted = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const sent: any[] = [];
  return { docs, sent };
});

vi.mock("firebase-functions/v1", () => {
  class HttpsError extends Error {
    code: string;
    constructor(code: string, message: string) { super(message); this.code = code; }
  }
  const passthrough = () => {
    const chain: any = {};
    for (const k of ["onCreate", "onUpdate", "onWrite", "onDelete", "onRun", "onPublish"]) chain[k] = (fn: any) => fn;
    chain.document = () => chain;
    chain.schedule = () => chain;
    chain.timeZone = () => chain;
    chain.topic = () => chain;
    return chain;
  };
  const api = {
    https: { onCall: (fn: any) => fn, onRequest: (fn: any) => fn, HttpsError },
    firestore: passthrough(),
    pubsub: passthrough(),
    runWith: () => api,
    region: () => api,
  };
  return { __esModule: true, default: api, ...api };
});

vi.mock("firebase-admin", () => {
  const firestore = () => ({
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => ({ exists: hoisted.docs.has(`${name}/${id}`), data: () => hoisted.docs.get(`${name}/${id}`) }),
      }),
    }),
  });
  const messaging = () => ({ send: async (m: any) => { hoisted.sent.push(m); return "id"; } });
  const api = { apps: [1], initializeApp: () => {}, firestore, messaging };
  return { __esModule: true, default: api, ...api };
});
vi.mock("../utils/contactBlocks", () => ({ alertIsFromBlocked: async () => false }));

import { sendAppointmentReminder as _fn } from "../pushNotifications";
// onCall is mocked as (fn) => fn, so the export IS the (data, context) handler.
const call = (data: any, uid?: string) => (_fn as any)(data, uid ? { auth: { uid } } : {});

describe("sendAppointmentReminder — who may target whom", () => {
  beforeEach(() => {
    hoisted.docs.clear();
    hoisted.sent.length = 0;
    hoisted.docs.set("users/me", { fcmTokens: ["tok-me"] });
    hoisted.docs.set("users/someone-else", { fcmTokens: ["tok-other"] });
    hoisted.docs.set("users/team", { userType: "admin" });
  });

  it("rejects a logged-out caller", async () => {
    await expect(call({ userId: "me", title: "t", body: "b" })).rejects.toMatchObject({ code: "unauthenticated" });
    expect(hoisted.sent).toHaveLength(0);
  });

  it("a person may push to their own devices", async () => {
    await expect(call({ userId: "me", title: "t", body: "b" }, "me")).resolves.toMatchObject({ success: true });
    expect(hoisted.sent.map((m) => m.token)).toEqual(["tok-me"]);
  });

  it("a person may NOT push to someone else", async () => {
    await expect(call({ userId: "someone-else", title: "Scam", body: "Pay here" }, "me")).rejects.toMatchObject({ code: "permission-denied" });
    expect(hoisted.sent).toHaveLength(0);
  });

  it("the team may push to anyone", async () => {
    await expect(call({ userId: "someone-else", title: "t", body: "b" }, "team")).resolves.toMatchObject({ success: true });
    expect(hoisted.sent.map((m) => m.token)).toEqual(["tok-other"]);
  });
});
