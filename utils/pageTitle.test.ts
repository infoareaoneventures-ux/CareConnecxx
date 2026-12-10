import { describe, it, expect } from "vitest";
import { pageTitleFor } from "./pageTitle";

describe("pageTitleFor", () => {
  it("names each page so open tabs can be told apart", () => {
    expect(pageTitleFor("/client/calendar")).toBe("Calendar · RosalyCares");
    expect(pageTitleFor("/care-provider/payments")).toBe("Payments · RosalyCares");
    expect(pageTitleFor("/client/bookings/")).toBe("My bookings · RosalyCares");
    expect(pageTitleFor("/admin/audit")).toBe("Audit · RosalyCares");
    expect(pageTitleFor("/admin")).toBe("Admin · RosalyCares");
    expect(pageTitleFor("/login")).toBe("Log in · RosalyCares");
    expect(pageTitleFor("/care-provider/signup")).toBe("Become a care provider · RosalyCares");
  });
  it("matches profile pages by prefix and prefers the more specific route", () => {
    expect(pageTitleFor("/client/care-provider/abc123")).toBe("Care provider · RosalyCares");
    expect(pageTitleFor("/p/abc123")).toBe("Care provider · RosalyCares");
    expect(pageTitleFor("/care-provider/dashboard")).toBe("Dashboard · RosalyCares");
  });
  it("leaves the home page's own title alone and falls back to the brand for unknown paths", () => {
    expect(pageTitleFor("/")).toBeNull();
    expect(pageTitleFor("/some/unknown/page")).toBe("RosalyCares");
  });
});
