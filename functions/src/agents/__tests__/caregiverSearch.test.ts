import { describe, it, expect, vi } from "vitest";

vi.mock("firebase-admin", () => ({ firestore: () => ({ collection: () => ({ doc: () => ({ collection: () => ({}) }) }) }) }));
vi.mock("../../config/appUrl", () => ({ getAppUrl: () => "https://rosalycares.com" }));

import { caregiverCardText, describeActiveFilters, type CaregiverCard } from "../caregiverSearch";

// Transportation only counts as a service once the badge is earned — same gate
// as the profile page (caregiverProfilePage.ts / ClientCaregiverProfile.tsx)
// and the site's Find Caregivers search card. caregiverCardText used to list
// it from the raw skills array regardless of the badge (2026-09-22 parity fix).

function baseCard(overrides: Partial<CaregiverCard> = {}): CaregiverCard {
  return {
    id: "cg1", name: "Basra Yousuf", firstName: "Basra", lastName: "Yousuf",
    photoURL: null, rating: 4.9, reviewCount: 12, verified: true,
    backgroundCheckStatus: "clear", experience: 6, city: "San Jose",
    stateCode: "CA", zipCode: "95134", distance: 3, hourlyRate: 25,
    skills: ["Companionship", "Transportation"], languages: ["English"],
    transportationLive: false, isFavorite: false,
    state: "request_interview", actions: ["message", "request_interview"],
    profileUrl: "https://rosalycares.com/p/cg1",
    ...overrides,
  };
}

describe("caregiverCardText — Transportation gated on the badge", () => {
  it("hides Transportation from the skills line until the badge is earned", () => {
    const text = caregiverCardText(baseCard({ transportationLive: false }));
    expect(text).toContain("Companionship");
    expect(text).not.toContain("Transportation");
  });

  it("shows Transportation once the badge is earned", () => {
    const text = caregiverCardText(baseCard({ transportationLive: true }));
    expect(text).toContain("Companionship, Transportation");
  });

  it("never lets Transportation count toward the +N overflow when hidden", () => {
    const text = caregiverCardText(baseCard({
      skills: ["Companionship", "Meal Preparation", "Transportation"],
      transportationLive: false,
    }));
    // Only 2 REAL skills remain (Transportation dropped) — no "+N" should appear.
    expect(text).toContain("Companionship, Meal Preparation");
    expect(text).not.toMatch(/\+\d/);
    expect(text).not.toContain("Transportation");
  });
});

describe("the Care type filter at the top of the panel (an optional view for everyone since 2026-10-19)", () => {
  it("names the kind in the list header's filter words", () => {
    expect(describeActiveFilters({ careType: "child" })).toEqual(["Child care"]);
    expect(describeActiveFilters({ careType: "senior", specialties: ["Companionship"] })).toEqual(["Companionship", "Senior care"]);
    expect(describeActiveFilters({})).toEqual([]);
  });
});
