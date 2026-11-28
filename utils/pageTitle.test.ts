import { describe, it, expect } from "vitest";
import { pageTitleFor } from "./pageTitle";

describe("pageTitleFor", () => {
  it("names each page so open tabs can be told apart", () => {
    expect(pageTitleFor("/client/calendar")).toBe("Calendar · Eviacares");
    expect(pageTitleFor("/care-provider/payments")).toBe("Payments · Eviacares");
    expect(pageTitleFor("/client/bookings/")).toBe("My bookings · Eviacares");
    expect(pageTitleFor("/admin/audit")).toBe("Audit · Eviacares");
    expect(pageTitleFor("/admin")).toBe("Admin · Eviacares");
    expect(pageTitleFor("/login")).toBe("Log in · Eviacares");
    expect(pageTitleFor("/care-provider/signup")).toBe("Become a care provider · Eviacares");
  });
  it("matches profile pages by prefix and prefers the more specific route", () => {
    expect(pageTitleFor("/client/care-provider/abc123")).toBe("Care provider · Eviacares");
    expect(pageTitleFor("/p/abc123")).toBe("Care provider · Eviacares");
    expect(pageTitleFor("/care-provider/dashboard")).toBe("Dashboard · Eviacares");
  });
  it("leaves the home page's own title alone and falls back to the brand for unknown paths", () => {
    expect(pageTitleFor("/")).toBeNull();
    expect(pageTitleFor("/some/unknown/page")).toBe("Eviacares");
  });
});
