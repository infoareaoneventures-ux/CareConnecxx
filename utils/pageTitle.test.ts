import { describe, it, expect } from "vitest";
import { pageTitleFor } from "./pageTitle";

describe("pageTitleFor", () => {
  it("names each page so open tabs can be told apart", () => {
    expect(pageTitleFor("/client/calendar")).toBe("Calendar · Rosaly");
    expect(pageTitleFor("/care-provider/payments")).toBe("Payments · Rosaly");
    expect(pageTitleFor("/client/bookings/")).toBe("My bookings · Rosaly");
    expect(pageTitleFor("/admin/audit")).toBe("Audit · Rosaly");
    expect(pageTitleFor("/admin")).toBe("Admin · Rosaly");
    expect(pageTitleFor("/login")).toBe("Log in · Rosaly");
    expect(pageTitleFor("/care-provider/signup")).toBe("Become a care provider · Rosaly");
  });
  it("matches profile pages by prefix and prefers the more specific route", () => {
    expect(pageTitleFor("/client/care-provider/abc123")).toBe("Care provider · Rosaly");
    expect(pageTitleFor("/p/abc123")).toBe("Care provider · Rosaly");
    expect(pageTitleFor("/care-provider/dashboard")).toBe("Dashboard · Rosaly");
  });
  it("leaves the home page's own title alone and falls back to the brand for unknown paths", () => {
    expect(pageTitleFor("/")).toBeNull();
    expect(pageTitleFor("/some/unknown/page")).toBe("Rosaly");
  });
});
