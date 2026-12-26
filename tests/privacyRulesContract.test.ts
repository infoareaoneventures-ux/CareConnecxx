import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// firestore.rules is committed with CRLF; the slices below match on LF, so normalize once (2026-12-26).
const rules = fs.readFileSync(path.join(process.cwd(), "firestore.rules"), "utf8").replace(/\r\n/g, "\n");

function block(match: string): string {
  const start = rules.indexOf(`match /${match}`);
  expect(start, `rules block for ${match}`).toBeGreaterThan(-1);
  const body = rules.slice(start).match(/^[^\n]*\{([\s\S]*?)\n    \}/)?.[1];
  expect(body).toBeTruthy();
  return body!;
}

describe("account_action_requests privacy", () => {
  const b = block("account_action_requests/{requestId}");

  it("allows a single get by id (the request's own listener)", () => {
    expect(b).toMatch(/allow get:\s*if true;/);
  });

  it("never allows listing — `read` would include `list` and expose every token/code/email/phone", () => {
    expect(b).toMatch(/allow list:\s*if false;/);
    expect(b).not.toMatch(/allow read\b/);
  });
});

describe("job_postings privacy", () => {
  const b = block("job_postings/{postId}");

  it("is readable only by the owning family or an admin — it carries the home address", () => {
    expect(b).toMatch(/allow read:\s*if isOwner\(postId\) \|\| isAdmin\(\);/);
    expect(b).not.toMatch(/allow read:\s*if isAuthenticated\(\);/);
  });
});

describe("caregivers create (fix plan 2026-11-14)", () => {
  const b = block("caregivers/{caregiverId}");
  const create = b.match(/allow create:[\s\S]*?\);\n/)?.[0] ?? "";

  it("is no longer open to any field a caregiver chooses", () => {
    expect(create).not.toMatch(/allow create:\s*if isAuthenticated\(\) && request\.auth\.uid == caregiverId;/);
    expect(create).toMatch(/keys\(\)\.hasAny\(/);
  });

  it("refuses every field that grants trust, money or driver status", () => {
    for (const k of ["verified", "backgroundCheckStatus", "verificationStatus", "status", "membershipStatus", "membershipPaid", "clearedForFamilies", "payoutsEnabled", "chargesEnabled", "stripeAccountId", "isApprovedDriver", "mvrStatus"]) {
      expect(create, k).toContain(`'${k}'`);
    }
  });
});

// Behaviour checked in Firebase's rules simulator on 2026-12-12; this pins the checks in place.
describe("blocking stops contact", () => {
  it("a new message, room, application, booking request or resend is refused when the recipient blocked the sender", () => {
    expect(rules).toMatch(/function notBlockedBy\(recipient, sender\)[\s\S]*?get\('blockedUsers', \[\]\)/);
    const room = block("chatRooms/{roomId}");
    expect(room.match(/allow create:[\s\S]*?;\n/)?.[0]).toContain("notBlockedBy(otherParticipant(request.resource.data.participants), request.auth.uid)");
    const message = rules.slice(rules.indexOf("match /chatRooms/{roomId}")).match(/match \/messages\/\{messageId\} \{[\s\S]*?\n      \}/)![0];
    expect(message).not.toMatch(/allow write:/);
    expect(message.match(/allow create:[\s\S]*?;\n/)?.[0]).toContain("notBlockedBy(otherParticipant(");
    expect(block("job_applications/{applicationId}").match(/allow create:[\s\S]*?;\n/)?.[0]).toContain("notBlockedBy(request.resource.data.clientId, request.resource.data.caregiverId)");
    const booking = block("booking_requests/{requestId}");
    expect(booking.match(/allow create:[\s\S]*?;\n/)?.[0]).toContain("notBlockedBy(request.resource.data.caregiverId, request.resource.data.clientId)");
    expect(booking.match(/allow update:[\s\S]*?;\n/)?.[0]).toContain("notBlockedBy(request.resource.data.caregiverId, request.auth.uid)");
  });
});

// ── 2026-12-26: the "fix first" items of docs/reports/2026-12-25-security-gaps-PRIVATE.md ──

describe("caregivers: the gate fields are server-only (security gap #1)", () => {
  const b = block("caregivers/{caregiverId}");
  const update = b.slice(b.indexOf("allow update:"), b.indexOf("allow delete:"));

  it.each(["status", "membershipStatus", "membershipPaid", "clearedForFamilies", "backgroundCheckComplete", "approvedAt"])(
    "a care provider cannot change %s on their own record", (field) => {
      expect(update).toMatch(new RegExp("hasAny\\(\\[[^\\]]*'" + field + "'"));
    });

  it("the wizard's one stamp survives: onboardingStatus may be set only to profile_complete", () => {
    expect(update).toMatch(/hasAny\(\['onboardingStatus'\]\)\s*\|\| request\.resource\.data\.onboardingStatus == 'profile_complete'/);
  });
});

describe("publicCaregiverProfiles: coordinates and ZIP are not public (security gap #4)", () => {
  const b = block("publicCaregiverProfiles/{caregiverId}");
  it("reads need sign-in; the logged-out share page goes through the callable", () => {
    expect(b).toMatch(/allow read:\s*if isAuthenticated\(\);/);
    expect(b).not.toMatch(/allow read:\s*if true;/);
  });
});
