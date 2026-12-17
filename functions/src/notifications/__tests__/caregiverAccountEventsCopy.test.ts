// The caregiver lifecycle notices — bell vs text (2026-10-03): the bell lives on the
// site and links to the Membership tab; the text is Evia's channel and finishes by
// text: the consent page link itself (paid / renewed), or the keyword that does the
// page's button (MANAGE MEMBERSHIP = Stripe portal, ACTIVATE = the checkout).
import { describe, it, expect, vi } from "vitest";

vi.mock("firebase-admin", () => {
  const firestore = Object.assign(() => ({ collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) }), { FieldValue: {} });
  return { __esModule: true, default: { firestore }, firestore };
});
vi.mock("../userNotification", () => ({ writeUserNotification: vi.fn(async () => true) }));
vi.mock("../../config/appUrl", () => ({ appLink: (p: string) => `https://rosalycares.com${p}` }));
vi.mock("../../utils/caregiverPhone", () => ({ resolveCaregiverPhone: vi.fn(async () => undefined) }));

import { caregiverAccountEventCopy, caregiverAccountEventBellType, lifecycleTextOwnedByGate } from "../caregiverAccountEvents";

const TAB = "https://rosalycares.com/care-provider/settings";

describe("caregiverAccountEventCopy — membership notices", () => {
  it("paid / renewed: the bell links to the dashboard, the text carries the consent page itself", () => {
    const paid = caregiverAccountEventCopy("membership_paid", { consentUrl: "https://rosalycares.com/bgcheck?t=tok" });
    expect(paid.body).toContain("https://rosalycares.com/care-provider/dashboard");
    expect(paid.text).toBe("Your membership is active. Next: authorize your background check — it takes about 2 minutes: https://rosalycares.com/bgcheck?t=tok");
    const renewed = caregiverAccountEventCopy("membership_renewed", { amount: "69.99", consentUrl: "https://rosalycares.com/bgcheck?t=tok" });
    expect(renewed.text).toBe("Your annual membership renewed — $69.99 was charged. Authorize this year's background check within 7 days to stay bookable — it takes about 2 minutes: https://rosalycares.com/bgcheck?t=tok");
    // No link available → the text falls back to the dashboard rather than nothing.
    expect(caregiverAccountEventCopy("membership_paid").text).toContain("/care-provider/dashboard");
  });

  it("payment failed (3 attempts): the bell links to the Membership tab, the text says MANAGE MEMBERSHIP", () => {
    const first = caregiverAccountEventCopy("membership_payment_failed", { attempt: 1, nextRetry: "Oct 5" });
    expect(first.body).toContain(TAB);
    expect(first.text).toBe("Heads up — we couldn't process your RosalyCares membership payment. No action needed if your card just needs a moment; to update your card, say manage membership and I'll send your Stripe billing link. We'll retry on Oct 5.");
    const again = caregiverAccountEventCopy("membership_payment_failed", { attempt: 2, nextRetry: "Oct 9" });
    expect(again.text).toContain("say manage membership and I'll send your Stripe billing link. Next retry: Oct 9.");
    const final = caregiverAccountEventCopy("membership_payment_failed", { attempt: 4, finalAttempt: true });
    expect(final.text).toContain("at risk of being canceled");
    expect(final.text).toContain("say manage membership");
    expect(final.text).not.toContain("rosalycares.com");
  });

  it("ending / cancelled / revoked: the text offers the keyword, never the redirecting Membership URL", () => {
    expect(caregiverAccountEventCopy("membership_cancel_scheduled", { date: "Monday, March 3" }).text)
      .toBe("Your RosalyCares membership is set to end on Monday, March 3. You keep everything until then, and you can reactivate anytime. Say manage membership and I'll send your Stripe billing link.");
    expect(caregiverAccountEventCopy("membership_cancelled").text).toBe("Your RosalyCares membership has been cancelled. You can reactivate anytime. Say activate and I'll send your membership link.");
    expect(caregiverAccountEventCopy("membership_revoked").text).toBe("Your membership is no longer active. Activate it to apply to jobs and get booked. Say activate and I'll send your membership link.");
    for (const k of ["membership_cancel_scheduled", "membership_cancelled", "membership_revoked"] as const) {
      expect(caregiverAccountEventCopy(k).body).toContain(TAB);
      expect(caregiverAccountEventCopy(k).body).not.toContain("/care-provider/membership");
    }
  });

  it("renewed without this year's refresh (B8, 2026-10-11): the charge alone, the invoice amount, the next billing date — legacy monthly plans get the same text as annual", () => {
    const monthly = caregiverAccountEventCopy("membership_renewed", { amount: "24.95", date: "Wednesday, November 11", checkRefresh: false });
    expect(monthly.title).toBe("Membership renewed");
    expect(monthly.text).toBe("Your RosalyCares membership renewed — $24.95 was charged to your card on file. Next billing date: Wednesday, November 11.");
    expect(monthly.body).toBe(`Your RosalyCares membership renewed — $24.95 was charged to your card on file. Next billing date: Wednesday, November 11. ${TAB}`);
    expect(monthly.text).not.toMatch(/annual|background check|bgcheck/i);
    // No amount on the invoice → still a sentence, never "$undefined".
    expect(caregiverAccountEventCopy("membership_renewed", { checkRefresh: false }).text).toBe("Your RosalyCares membership renewed.");
  });

  it("reactivated has one wording for bell and text", () => {
    const r = caregiverAccountEventCopy("membership_reactivated", { date: "Monday, March 3" });
    expect(r.body).toBe("Your RosalyCares membership is active again. Next billing date: Monday, March 3.");
    expect(r.text).toBeUndefined();
  });

  it("background / driving record / payouts notices: the bell links to the page, the text finishes by text", () => {
    const url = "https://rosalycares.com/bgcheck?t=tok";
    expect(caregiverAccountEventCopy("bgcheck_link_expired", { consentUrl: url }).text).toBe(`Your background check link expired. Authorize again and a fresh one comes right back — it takes about 2 minutes: ${url}`);
    expect(caregiverAccountEventCopy("bgcheck_revoked", { consentUrl: url }).text).toBe(`Your background check approval was removed. Authorize a new check to get booked again — it takes about 2 minutes: ${url}`);
    // The driving-record review is ONE text (mvr_review); the removal is bell-only, and no notice says "Reply SETTINGS".
    expect(caregiverAccountEventCopy("transport_badge_lost", { reason: "mvr" }).text).toBe("");
    expect(caregiverAccountEventCopy("mvr_review").text).toBe("Your driving record check came back needing a review. Transportation is off your profile for now. Non-driving jobs aren't affected.");
    expect(caregiverAccountEventCopy("mvr_review").text).not.toMatch(/our team will/i);
    expect(caregiverAccountEventCopy("mvr_not_approved").text).toBe("Your driving record check didn't meet the requirement for Transportation jobs. Non-driving jobs aren't affected.");
    // MVR only (2026-10-06): Transportation is the service + the driving record; no documents, no upload links.
    expect(caregiverAccountEventCopy("transport_badge_lost", { reason: "services" }).text).toBe("");
    expect(caregiverAccountEventCopy("transport_badge_lost", { reason: "services" }).body).toContain("You removed Transportation");
    expect(caregiverAccountEventCopy("transport_badge_lost", { reason: "mvr" }).body).toContain("driving record");
    for (const k of ["transport_badge_lost", "transport_badge_earned", "mvr_review", "mvr_not_approved", "mvr_clear"] as const) {
      for (const reason of ["mvr", "services", undefined] as const) {
        const c = caregiverAccountEventCopy(k, { reason });
        expect(c.text ?? "").not.toMatch(/SETTINGS|badge/i); // the SMS never says Reply SETTINGS; the bell may point at the page
        expect((c.text ?? "") + " " + c.body).not.toMatch(/document|upload/i);
      }
    }
    expect(caregiverAccountEventCopy("payouts_enabled").text).toBe("Your payout account is set up. Earnings land in your bank automatically after each paid visit. Say payouts anytime to see your balance.");
    expect(caregiverAccountEventCopy("payouts_disabled").text).toBe("Your payout account needs attention. Say setup and I'll send your Stripe link to finish it.");
    for (const k of ["bgcheck_link_expired", "bgcheck_revoked", "payouts_enabled", "payouts_disabled"] as const) {
      expect(caregiverAccountEventCopy(k, { consentUrl: url }).body).toContain("rosalycares.com");
      expect(caregiverAccountEventCopy(k, { consentUrl: url }).text).not.toContain("dashboard");
    }
  });
});

describe("caregiverAccountEventCopy — account paused / reactivated (B7, 2026-10-11)", () => {
  it("paused until a date: the page's sentence; bell → Settings (the Reactivate button), text → the REACTIVATE keyword; nothing existing is touched", () => {
    const c = caregiverAccountEventCopy("account_paused", { date: "2026-11-01" });
    expect(c.title).toBe("Your account is paused");
    expect(c.text).toBe("Your account is paused until 2026-11-01. You won't show up for new matches; existing visits, bookings and interviews are unchanged. Reactivate sooner anytime, just say reactivate.");
    expect(c.body).toBe(`Your account is paused until 2026-11-01. You won't show up for new matches; existing visits, bookings and interviews are unchanged. Reactivate sooner anytime: ${TAB}`);
    expect(c.text).not.toMatch(/SETTINGS/);
  });
  it("paused with no end date: until you reactivate", () => {
    const c = caregiverAccountEventCopy("account_paused", { indefinite: true });
    expect(c.text).toBe("Your account is paused until you reactivate. You won't show up for new matches; existing visits, bookings and interviews are unchanged. Reactivate anytime, just say reactivate.");
    expect(c.body).toContain(TAB);
  });
  it("reactivated: one wording for bell and text", () => {
    const c = caregiverAccountEventCopy("account_reactivated");
    expect(c.title).toBe("You're active again");
    expect(c.body).toBe("You're active again — you'll show up for new matches.");
    expect(c.text).toBeUndefined();
  });
  it("the bell type is account_<…> (both bell maps route startsWith('account') to /care-provider/settings); every other kind keeps caregiver_<kind>", () => {
    expect(caregiverAccountEventBellType("account_paused")).toBe("account_paused");
    expect(caregiverAccountEventBellType("account_reactivated")).toBe("account_reactivated");
    expect(caregiverAccountEventBellType("membership_renewed")).toBe("caregiver_membership_renewed");
    expect(caregiverAccountEventBellType("now_bookable")).toBe("caregiver_now_bookable");
  });
});

describe("lifecycleTextOwnedByGate — one text per gate (2026-10-04)", () => {
  const now = Date.parse("2026-10-04T12:00:00Z");
  it("membership_paid stands down only after a RosalyCares-checkout payment (fresh membershipRecordedAt)", () => {
    expect(lifecycleTextOwnedByGate("membership_paid", { membershipRecordedAt: "2026-10-04T11:58:00Z" }, now)).toBe(true);
    expect(lifecycleTextOwnedByGate("membership_paid", { membershipRecordedAt: "2026-10-04T10:00:00Z" }, now)).toBe(false); // an old stamp = a later site payment
    expect(lifecycleTextOwnedByGate("membership_paid", { onboardingStep: "caregiver_awaiting_membership" }, now)).toBe(false); // paid on the site: the text is the notice
    expect(lifecycleTextOwnedByGate("membership_paid", undefined, now)).toBe(false);
  });
  it("bgcheck_clear stands down while the session waits at a check or payout step", () => {
    for (const step of ["caregiver_awaiting_bgcheck", "caregiver_send_stripe_connect", "caregiver_awaiting_stripe"]) {
      expect(lifecycleTextOwnedByGate("bgcheck_clear", { onboardingStep: step }, now)).toBe(true);
    }
    expect(lifecycleTextOwnedByGate("bgcheck_clear", { onboardingStep: "complete" }, now)).toBe(false);
  });
  it("account_paused / account_reactivated stand down only for the door that texted its own line within the window (B7)", () => {
    const stamp = (kind: string, at: string) => ({ accountNoticeTexted: { kind, at } });
    expect(lifecycleTextOwnedByGate("account_paused", stamp("account_paused", "2026-10-04T11:59:00Z"), now)).toBe(true);
    expect(lifecycleTextOwnedByGate("account_reactivated", stamp("account_reactivated", "2026-10-04T11:58:30Z"), now)).toBe(true);
    expect(lifecycleTextOwnedByGate("account_paused", stamp("account_paused", "2026-10-04T11:50:00Z"), now)).toBe(false); // old stamp = a later site pause
    expect(lifecycleTextOwnedByGate("account_reactivated", stamp("account_paused", "2026-10-04T11:59:30Z"), now)).toBe(false); // other kind's stamp
    expect(lifecycleTextOwnedByGate("account_paused", { onboardingStep: "complete" }, now)).toBe(false); // the site's queue never stamps
    expect(lifecycleTextOwnedByGate("account_paused", undefined, now)).toBe(false);
  });
  it("every other kind still texts", () => {
    expect(lifecycleTextOwnedByGate("membership_renewed", { membershipRecordedAt: "2026-10-04T11:59:00Z", onboardingStep: "caregiver_awaiting_bgcheck" }, now)).toBe(false);
    expect(lifecycleTextOwnedByGate("payouts_ready" as never, { onboardingStep: "caregiver_awaiting_stripe" }, now)).toBe(false);
  });
});
