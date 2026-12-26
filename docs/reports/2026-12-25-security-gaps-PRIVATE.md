# RosalyCares: security gaps (private)

**Do not share by public link.** Written 25 December 2026 from reading the code. None of these were exploited or tested against the live system.

## Fix first

1. **Care provider records are not fully locked** (`firestore.rules`, `caregivers` update rule). A care provider can change `verificationStatus`, `status`, `onboardingStatus`, `backgroundCheckComplete`, `membershipStatus`, `membershipPaid` and `clearedForFamilies` on their own record. The background check, membership and visibility gates read these.
2. **Visits can be created outside the server** (`firestore.rules`, `shifts`). The rule does not check the family against a booking, the billing code trusts visit records, and 24-hour auto-approval is on. The full chain to a charge was not tested.
3. **Any signed-in user can send a push notification with any wording to any user** (`sendAppointmentReminder` in `functions/src/pushNotifications.ts`).
4. **Care provider coordinates and ZIP are public** (`publicCaregiverProfiles` can be read and listed without signing in).

## Next

5. "Hand to human" does not pause the website chat (`functions/src/linq/webChat.ts`).
6. Appointments and booking requests (either party) and job applications (family side) can be edited with no field limits. Any signed-in user can post a review for any care provider.
7. Rate limit presets for sign-in, Stripe and background check calls have no server enforcement that was found. App Check is not used.
8. Admin checks use different fields in different places (`role`, `userType`, `isAdmin`). Use `admin/requireAdmin.ts` everywhere.
9. Real phone numbers are still hard-coded in the disabled allow-lists (`utils/phoneAllowlist.ts`, `functions/src/config/phoneAllowlist.ts`). Remove them.
10. Confirm the Google Maps key in `index.html` is restricted to your domains.
11. The old server functions without the `v1-` prefix were noted as possibly holding a live payment key. Review and remove them.
12. Test phone numbers are still set up for sign-in in Firebase Auth, including the public support number. Remove them and the test accounts.
