# RosalyCares developer handoff

**Written:** 25 December 2026. **Covers:** the codebase as of the 18 December release.

This page explains what is in the code, how to run and change it, how the safety rules work, what changed since 4 November, and what is still open. It was written from reading the code and the project log. No live tests were run for this document, so check anything critical before relying on it.

## The product in one minute

- Families and care providers use a website and talk to **Rosaly**, an assistant, by text or web chat.
- Families pay **$9.99 a month** plus a **14.99% service fee** per visit. Care providers pay **$69.99 a year**, which covers the background check.
- The service area is **Santa Clara County**.
- There is **one live environment and no staging copy**. Every change goes to real users.

## How it fits together

```
Family / care provider
   |  website (React)            |  text message (Linq)
   v                             v
Firebase Hosting          Cloud Functions  <--- Stripe, Checkr webhooks
   |                             |   |
   +-------> Firestore <---------+   +--> AI models, email (Resend), Google Meet
```

## Words you will see

| In the code | Means |
|---|---|
| client | family |
| caregiver | care provider |
| Evia, Cara, CareConnex | older names for Rosaly and RosalyCares. Kept on purpose; do not rename |

## I want to change...

| Change | Start here | Details in |
|---|---|---|
| Home page text | `components/landing/` | Section 3 |
| Colors, fonts, logo | `index.css`, `public/brand/` | Section 3 |
| Legal pages | `components/pages/` | Section 3 |
| Blog | Admin Blog Manager is not saving (see section 8); use `utils/blogData.ts` | Section 3 |
| Prices or service fee | `utils/pricing.ts`, `functions/src/config/pricing.ts`, `functions/src/billing/config.ts`, Stripe | Sections 3 and 4 |
| Service area | `functions/src/config/serviceArea.ts` and `utils/serviceArea.ts` | Section 4 |
| Emails | `functions/src/email.ts` | Section 4 |
| Text message wording | Search for the phrase in `functions/src/` | Sections 4 and 5 |
| Rosaly's tone or prompt | `functions/src/agents/qaAgent.ts` | Section 5 |
| Signup questions | `agents/familyIntakeScript.ts`, `agents/onboardingContract.ts` | Section 5 |
| AI model | `CARA_*` settings in `functions/.env` | Section 5 |
| Admin panel | `components/AdminView.tsx`, `components/admin/` | Section 3 |

## Contents

1. This overview
2. Running, testing and deploying
3. The website and app
4. Backend: servers, data and money
5. Rosaly, the AI assistant
6. Guardrails
7. What changed since I started
8. Open items and decisions

---

# 2. Running, testing and deploying

### Where things are

| What | Where |
|---|---|
| Code | GitHub: `infoareaoneventures-ux/CareConnecxx` |
| Branches | Work happens on `dev`, then a pull request into `main`. Recent deploys were made from `main`. |
| Firebase project | `careconnex-d4c8b` (hosting, database, functions, sign-in, file storage) |
| Live site | `rosalycares.com` (`eviacares.com` and `careconnex-d4c8b.web.app` serve the same site) |

**There is no staging copy.** There is one Firebase project, and it is production. A local copy of the site talks to the live database. Anything you click locally can text real people, and can charge real money.

### Set up a computer

You need Node 22 (the version the functions run on).

```bash
git clone https://github.com/infoareaoneventures-ux/CareConnecxx.git
cd CareConnecxx
npm ci
npm --prefix functions ci
npm run dev        # site on http://localhost:5173
```

You also need two settings files that are not in git:

- `.env.local` (or `.env`) in the root, for the website. Start from `.env.example`.
- `functions/.env`, for the backend keys. Get it from the current developer through a password manager, not email or chat.

`README.md` is out of date (leftover template text about a Gemini key). Ignore it and use this section.

### Check a change before shipping

```bash
npm run lint
npm run typecheck
npm test -- --run
npm run build
npm --prefix functions run typecheck
npm --prefix functions run build
```

GitHub runs these same checks on every pull request into `main` (`.github/workflows/ci.yml`).

### Deploy

Only ship from `main`, after the checks pass.

```bash
node scripts/check-stripe-live.mjs     # confirms live Stripe settings; prints no keys
npm run deploy                         # asks you to type the project id, then ships everything
```

To ship one part only:

```bash
./node_modules/.bin/firebase deploy --only hosting --project careconnex-d4c8b
./node_modules/.bin/firebase deploy --only functions --project careconnex-d4c8b --non-interactive
./node_modules/.bin/firebase deploy --only firestore:rules --project careconnex-d4c8b
```

**Three rules that come from real incidents:**

1. **Use the project's own Firebase tool** (`./node_modules/.bin/firebase` or `npm run deploy`), never a globally installed `firebase`. On 2026-11-24 an older global copy dropped the `v1-` prefix, deleted the live functions and broke production until a redeploy.
2. **Never add `--force` to a functions deploy.** It silently deletes functions that are not in the code. Seven older functions without the `v1-` prefix still exist and no decision has been made about them.
3. **Check the log ends with "Deploy complete!"** A deploy can finish with no error code after hitting a Google quota, leaving some functions old. Re-run just the missing parts.

### When something breaks

- **Site errors:** Sentry.
- **Backend errors:** Firebase console, Functions, Logs.
- **A text was not answered or looks wrong:** the function logs for the texting webhook, and the admin panel.
- **Money looks wrong:** the Stripe dashboard first, then the matching records in Firestore.
- **Roll back:** check out the last good commit and deploy it again. Firebase Hosting can also roll back the website alone from the console.

## Accounts to make sure you own

Confirm that a founder (not only a developer) has admin access and billing control for each of these.

- [ ] GitHub repository
- [ ] Firebase / Google Cloud project `careconnex-d4c8b`
- [ ] Domain registrar for `rosalycares.com` and `eviacares.com`
- [ ] Stripe (memberships, payouts, identity checks)
- [ ] Checkr (background checks)
- [ ] Linq (texting)
- [ ] Resend (email)
- [ ] OpenAI, Anthropic and Google AI (the assistant's models)
- [ ] Zep (assistant memory) and LangSmith (optional tracing)
- [ ] Google OAuth client used for Meet interview links
- [ ] Sentry (website error reports)

---

# 3. The website and app

One React app serves everything: the public site, the family pages, the care provider pages and the admin panel. Built with React 18, TypeScript, Vite and Tailwind CSS 4. Data lives in Firebase. The live site is `rosalycares.com`.

Words used here: in code and database, "client" means a family and "caregiver" means a care provider. Old "Evia", "Cara" and "CareConnex" names still appear in file names and stored data. This is on purpose. Do not rename them.

## Pages and who sees them

All routes are in `App.tsx`. Page titles for browser tabs are in `utils/pageTitle.ts`.

### Public (no login)

- `/` : landing page. Logged-in users are sent to their dashboard.
- `/login` : phone code login. This is the only login method.
- `/start?role=client` or `/start?role=care-provider` : signup. Old signup and apply addresses redirect here.
- `/blog`, `/blog/:slug` : blog.
- `/terms`, `/privacy` : legal pages.
- `/p/:id`, `/care-provider/:id` : shareable care provider profile.
- `/upload/photo`, `/bgcheck` : private-token pages that Rosaly texts to people (photo upload, background check consent).
- `/done`, `/account-deleted`, `/client/identity-callback`, `/stripe/callback`, `/payment/success`, `/payment/cancel` : return and confirmation pages.
- `/client/forgot-password`, `/care-provider/forgot-password`, `/verify-phone-change`, `/verify-email-change`, `/approve-email-change` : account recovery and changes.
- Anything else shows the "not found" page.

### Family

- `/client/connect` : link your phone to Rosaly. Families who have not done this are sent here first.
- `/client/dashboard`, `/client/find-care-providers`, `/client/care-provider/:id`
- `/client/post-job`, `/client/posts` (requests, applicants, interviews)
- `/client/calendar`, `/client/bookings`, `/client/my-care-team`, `/client/care-plan`
- `/client/inbox`, `/client/payments`, `/client/membership`, `/client/account`

A job posting wizard opens over these pages until the family finishes it.

### Care provider

- `/care-provider/connect`, `/care-provider/dashboard`, `/care-provider/profile`
- `/care-provider/jobs`, `/care-provider/families`, `/care-provider/bookings`, `/care-provider/calendar`
- `/care-provider/inbox`, `/care-provider/payments` (includes payouts), `/care-provider/settings`

An onboarding wizard opens over these pages until the profile is complete.

### Admin

- `/admin` : the admin panel.
- `/admin/audit` : a second audit dashboard. Nothing in the app links to it. You must type the address.

Admins log in at `/login` like everyone else. To make someone an admin, set `userType: 'admin'` (or `isAdmin: true`) by hand on their `users` record in the Firebase console.

## Folder map

- `components/landing/` : home page sections, header, footer.
- `components/client/` : family pages. `components/client/postJob/` is the job posting steps.
- `components/caregiver/` : care provider pages and onboarding wizard.
- `components/admin/` : admin panel tools.
- `components/auth/` : login, signup (`onboarding/`), password gate.
- `components/pages/` : standalone pages (legal, blog, upload, consent, recovery).
- `components/payroll/` : shift hours: submit, review, edit, admin dispute.
- `components/shared/`, `components/ui/` : shared pieces and basic building blocks (Button, Input, Badge, Toast, logo).
- Top-level files in `components/` (for example `CaregiverDashboard.tsx`, `AdminView.tsx`, `CarePlan.tsx`) are live pages.
- `context/` : app-wide state (also holds the product notes as `.md` files).
- `hooks/`, `services/`, `utils/`, `lib/`, `constants/` : logic.
- `public/` : images, icons, sitemap, service workers.

## State and data

- `context/CareConnexContext.tsx` : who is logged in, care provider profile, caregivers list, blocked users, membership popup, and admin "acting for" mode. Read it with `useCareConnex()`.
- `context/ToastContext.tsx` : pop-up messages.
- `services/api.ts` : the main data layer (about 3,000 lines). It holds `dbService`, `adminService` and `shiftHoursService`. Put new database work here.
- Other services: `chatService.ts`, `stripeService.ts`, `blogService.ts`, `availabilityService.ts`, `matchService.ts`.
- `lib/firebase.ts` : Firebase setup.
- `lib/eviaPhone.ts` : Rosaly's texting number, read from the database (`config/public`). The server publishes it.
- `firestore.rules` and `storage.rules` decide what each user can read and write. The page guards in `App.tsx` are for convenience only. The rules are the real security.

## Brand and styling

- **Name:** users see "RosalyCares". The assistant calls itself "Rosaly".
- **Logo:** `public/brand/rosalycares-wordmark.png` (used by `components/ui/BrandWordmark.tsx`) and `public/brand/rosalycares-flower.png` (used by `components/ui/BloomMark.tsx`).
- **Browser and phone icons:** `public/icon.svg`, `public/favicon-*.png`, `public/apple-touch-icon.png`, `public/icon-192.png`, `public/icon-512.png`, `public/og-image.png` (link preview).
- **Colors and fonts:** the `@theme` block in `index.css`. Public pages use cream "paper", dark "ink" text and a dark pill button. The app uses blue primary, peach accent and slate neutrals.
- **Fonts:** Plus Jakarta Sans (body) and Fraunces (headlines), loaded from Google Fonts.
- **Icons:** Lucide (`lucide-react`).
- **Design notes:** `context/ui-context.md`. It is partly out of date: there is no `components/ai/` folder and no Card or Modal in `components/ui/`.

## Prices shown in the UI

| Item | Amount |
| --- | --- |
| Family membership | $9.99 a month |
| Care provider membership | $69.99 a year |
| Service fee on each visit | 14.99%, $1 minimum, paid by the family |
| Instant payout fee | 1%, $0.50 minimum, paid by the care provider |

The site's numbers are in `utils/pricing.ts`. **These only control what is displayed.** Real charges come from Stripe price IDs and server code (see "Change prices").

## Landing page and blog

The home page is `components/LandingView.tsx`. It stacks, in order: header, hero, how it works, trust and safety, services, questions, blog teaser, footer. Each is a file in `components/landing/`.

The blog has two sources:

1. Five built-in articles in `utils/blogData.ts`.
2. Posts written in the admin Blog Manager (stored in the `blog_posts` collection).

The `/blog` page shows both. The home page teaser shows only the first three built-in articles. So an admin-written post never appears on the home page.

## Admin panel

The panel is `components/AdminView.tsx`. Each tool is a file in `components/admin/`.

| Menu item | What it does |
| --- | --- |
| Overview | Counts, pending verifications, recent leads. |
| Clients | Find, edit, suspend, ban or message families. |
| Care Providers | Same for care providers, including background check details. |
| Verification | Review queue for profiles and problem background checks. Clear checks are approved automatically. |
| Admins & Coordinators | Read-only list of staff accounts. |
| Appointments | See and cancel visits. |
| Reviews | See and delete reviews. |
| Intake Leads | Signup leads. Mark as contacted. |
| Needs a human | People whose chats are handed to the team. |
| Open sessions | Accounts an admin is currently acting for or viewing. |
| Waitlist | People outside Santa Clara County. |
| Emergencies | Every emergency text, who was notified, and follow-up. |
| Invoicing | Invoices. |
| Shift Disputes | Settle disagreements about visit hours. |
| Alerts | System alerts (payment failures, texting problems, escalations). |
| Messages | Support chat. |
| Blog Manager | Write, publish and delete posts. |
| RosalyCares Control | Retry failed AI actions, handle pending ones, delivery problems. |
| Reports | User reports. |
| Audit Log | History of admin and system actions. |

On each family or care provider page there are also these tools:

- **Messages:** their text thread with Rosaly (read only).
- **Hand to human / Back to Evia:** stops or restarts Rosaly's replies for that person.
- **Act for this person:** texts them for permission, then lets an admin use their pages (`AdminAssistStrip.tsx`, `ActingBanner.tsx`).
- **Send a link:** texts them the identity, payment, consent, payout or photo link.
- **Name review:** resolve a mismatch between the account name and the verified legal name.
- **Notes** (admin only) and a per-person **Audit Log**.

Known gaps in the admin panel:

- The "+5% / +8% / -3% / +24% this month" figures on Overview are **typed into the code**. They are not real data. Ignore them or remove them.
- The Filter and Export buttons on Intake Leads do nothing.
- A coordinator management screen (`CoordinatorManagement.tsx`) exists but has no menu item, so it cannot be opened.

## Switches and the password gate

- **Site password gate:** `components/auth/PasswordGate.tsx`. It turns on only when `VITE_SITE_PASSWORD_GATE_ENABLED` is exactly `true` at build time. The code's hash is in the database at `config/sitePassword`. A visitor stays unlocked for 30 days. This is a soft wall, not real security.
- **Phone allow-list:** `utils/phoneAllowlist.ts` is switched off (open to all).
- **Service area:** `utils/serviceArea.ts` (Santa Clara County). It must be changed together with `functions/src/config/serviceArea.ts`.
- **App install and notification prompts:** which pages may show them is set in `utils/promptRoutes.ts`.

## Settings (environment variables)

These go in `.env` files on the machine that builds the site. Anything starting with `VITE_` is **visible to the public** in the built site. Never put a secret in one. `.env.example` lists most of them.

- Firebase: `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_MEASUREMENT_ID`
- Stripe: `VITE_STRIPE_PUBLISHABLE_KEY`, `VITE_STRIPE_PRICE_ID`, `VITE_STRIPE_CAREGIVER_ANNUAL`
- Phones and address: `VITE_SUPPORT_PHONE`, `VITE_LINQ_PHONE_NUMBER`, `VITE_APP_URL`
- Other: `VITE_SENTRY_DSN` (error tracking, production only), `VITE_RELEASE_VERSION`, `VITE_SITE_PASSWORD_GATE_ENABLED`

The build **fails** if `VITE_SUPPORT_PHONE` or `VITE_LINQ_PHONE_NUMBER` is missing or invalid.

The Google Maps browser key is set in `index.html`.

## Hosting

`firebase.json` controls hosting. The built site is the `dist/` folder. Some addresses are handled by server functions (`/p/**`, `/upload/**`, `/bgcheck`, `/verify/**`, `/pay/**`, `/stripe-refresh`). Everything else loads the app. One hosting site serves `rosalycares.com`, `eviacares.com` and the Firebase address, so one deploy updates all of them.

## How to change things

After any change: `npm test -- --run`, then `npm run build`, then deploy.

### Change the hero headline or text

`components/landing/HeroSection.tsx`. The city list under the hero is in the same file.

### Change other home page text

- Steps: `components/landing/HowItWorksSection.tsx`
- Trust and safety: `components/landing/TrustSafetySection.tsx`
- Services: `components/landing/ServicesSection.tsx`
- Questions: `components/landing/QuestionsSection.tsx`
- Phone picture: `components/landing/TextPreview.tsx`. A test (`tests/publicCopyWording.test.ts`) checks that Rosaly's lines match what she really sends.
- Header and footer: `components/landing/SiteHeader.tsx`, `components/landing/Footer.tsx`

### Change search engine and link preview text

`index.html` (title, description, social tags, business data) and the `SEO` block in `components/LandingView.tsx`. Also `public/manifest.json`.

### Change colors or fonts

Edit the `@theme` block in `index.css`. Font links are at the top of the same file.

### Change the logo

Replace the two images in `public/brand/` with the same file names. Then replace the icons and `public/og-image.png`. Raise the `?v=` number on icon links in `index.html`, and the cache name in `public/sw.js`, so browsers pick up the new files. Do not run `npm run icons`: that script draws an old teal heart icon.

### Change the support phone

Set `VITE_SUPPORT_PHONE`, rebuild and deploy. It is read by `utils/launchConfig.ts`. The server may hold its own copy (see the backend section).

### Change the number people text

Change `LINQ_PHONE_NUMBER` in the server settings and deploy the functions. The server publishes it to `config/public`. Also update `VITE_LINQ_PHONE_NUMBER` (the fallback).

### Change the pre-filled first text

`SMS_BODY` in `components/auth/onboarding/smsLink.ts`.

### Change the support email

The website shows no support email. Help goes through the in-app support chat and the help phone. Email addresses are set on the server.

### Change prices

All of these must change together:

1. Create the new price in Stripe.
2. Site: `utils/pricing.ts`, and `VITE_STRIPE_PRICE_ID` or `VITE_STRIPE_CAREGIVER_ANNUAL`.
3. Server: `functions/src/config/pricing.ts`, `functions/src/billing/config.ts` (service fee), and the server price settings (`STRIPE_MEMBERSHIP_PRICE_ID` / `STRIPE_PRICE_MONTHLY`, `STRIPE_CAREGIVER_ANNUAL`).
4. Check the blog text in `utils/blogData.ts` for typed amounts.
5. Run `node scripts/check-stripe-live.mjs` before deploying.

### Edit the legal pages

`components/pages/TermsOfServicePage.tsx` and `components/pages/PrivacyPolicyPage.tsx`. Update the dates at the top and bottom. Do **not** copy from `TERMS_OF_SERVICE.md` or `PRIVACY_POLICY.md` in the repo root. They are marked as unpublished drafts and claim things that are not true. Have a lawyer review changes.

### Add a blog post

- Admin Blog Manager: currently cannot save (see section 8). Once fixed, no deploy is needed.
- Built-in way: add an entry to `utils/blogData.ts` (put it first to show it on the home page), add its address to `public/sitemap.xml`, then deploy.

### Add a page

1. Create the component (for a public page, include `SiteHeader` and `Footer`).
2. In `App.tsx`, add a `lazy(...)` import and a `<Route>`. Wrap it in `ClientRoute`, `CaregiverRoute` or `AdminRoute` if private.
3. Add the title in `utils/pageTitle.ts`.
4. If public, add it to `public/sitemap.xml`. If private, check `public/robots.txt`.
5. Add a menu link: `components/client/ClientNavigation.tsx` or `components/caregiver/CaregiverTopNav.tsx`.
6. If it reads new data, update `firestore.rules`.

### Change or add an admin tool

Edit the file in `components/admin/`. For a new tab, edit `components/AdminView.tsx` in three places: the `TabId` list, the `navGroups` menu, and the panel that renders it. Data calls go in `adminService` in `services/api.ts`. Admin permissions go in `firestore.rules`.

---

# 4. Backend: servers, data and money

This section covers everything that runs on the server, except the AI assistant's own brain (covered separately). All backend code is in `functions/src/`.

**One thing to know first:** there is only one environment. The Firebase project `careconnex-d4c8b` is live. There is no staging copy. Every deploy, script and migration touches real users.

## The big picture

- **Firebase** hosts the website, stores the data (Firestore), handles logins (phone code by text), stores files, sends push notifications and runs the backend code (Cloud Functions, Node 22, 1st generation).
- `functions/src/index.ts` is the table of contents. A function only exists if it is exported from there.
- Deployed function names start with `v1-` (for example `v1-stripeWebhook`). The prefix is set in `firebase.json`.

## Cloud Functions by purpose

### HTTP endpoints (called by outside services or browsers)

| Function | What it does | File |
|---|---|---|
| `linqWebhook` | Every incoming text message | `linq/webhooks.ts` |
| `stripeWebhook` | Membership payments, identity checks, visit charges | `stripe.ts` |
| `stripeConnectWebhook` | Care provider payout account changes | `stripeConnectWebhook.ts` |
| `checkrWebhook` | Background check results | `checkr.ts` |
| `stripeConnectRefresh` | Makes a fresh payout setup link when one expires | `agents/onboardingAgent.ts` |
| `caregiverProfileMeta`, `uploadPageMeta`, `linkRedirect` | Rich link previews and redirects for `/p/`, `/upload/`, `/bgcheck`, `/verify/`, `/pay/` | same names |
| `zepSetup`, plus the migration endpoints | One-time admin jobs (see "Dangerous scripts") | `index.ts`, `migrations/` |

### Callable functions (called by the website)

- **Signup and chat:** `createWebOnboardingSession` (records a `/start` signup, never sends a text), `chatWithCara` (web chat with the assistant). `initiateCara` is a dead stub kept for old cached apps.
- **Membership and identity:** `createCheckoutSession`, `getSubscriptionDetails`, `getPaymentMethodStatus`, `cancelSubscription`, `reactivateSubscription`, `createCaregiverBillingPortalSession`, `createCardSetupSession`, `createIdentityVerificationSession`.
- **Background check:** `initiateCheckrCandidate`, `confirmBgcheckOnboarding`.
- **Visit hours and pay:** `submitShiftHours`, `editSubmittedShiftHours`, `reviewShiftHours`, `respondToCorrection`, `adminResolveShiftHours`, `retryShiftPayment`.
- **Payouts:** `createStripeConnectAccount`, `getStripeOnboardingLink`, `checkStripeAccountStatus`, `getPayoutBalance`, `requestInstantPayout`.
- **Email and push:** `sendEmail`, `sendBulkEmail`, `sendPasswordResetEmail`, `sendAppointmentReminder`, `subscribeToTopic`, `sendBroadcast`, `sendTestSMS`.
- **Admin:** `listAdminAlerts`, `resolveAdminAlert`, `getAlertStats`, every `admin_*` function (in `admin/`), and the invoicing set (`createInvoice`, `generateInvoicePDF`, `sendInvoiceEmail`, `processClientApproval`).
- **Other:** `publicCaregiverProfile`, `createVideoInterviewRequest`, `resolveReferrerByCode`, `refreshTransportBadge`, `checkRateLimitHttp`, `markTaskComplete`, `uploadOnboardingFile`.

### Database triggers (run when data changes)

**Request queues.** The Google Cloud organisation policy blocks new public functions. So several features work like this: the website writes a "request" document, and a trigger picks it up.

- `account_action_requests` → delete account, change phone or email
- `interview_action_requests` → care provider accepts, declines or proposes a time
- `visit_action_requests` → start, end, cancel a visit, log hours (`shifts/visitActions.ts` is the one set of rules for both website and text)
- `adminAdvanceQueue`, `adminAssistQueue`, `adminResetQueue` → admin tools

**If you need a new server action, copy this pattern.** A brand new callable may deploy but be unreachable.

**Other triggers:**

- **Money:** `onShiftHoursApproved` (charges the card and pays the care provider).
- **Schedules:** `onBookingAccepted`, `onBookingAmendmentAccepted` (create visits), `onShiftWritten` (availability).
- **Notices:** `onVideoInterviewWrite`, `onBookingRequestWrite`, `onBookingAmendmentWrite`, `onShiftStatusChanged`, `onJobApplicationCreate`, `onJobApplicationStatusChange`, `onJobPostCreatedNotifyCaregivers`, `onCaregiverAccountChange`, `onClientAccountChange`, `onMessageSent`, `sendPushNotification`, `sendWelcomeEmail`, `onAdminAlertCreated`, `onVideoInterviewLinkEnsure` (creates the Meet link).
- **Upkeep:** `onUserCreated`, `onUserEmailWrite`, `onCaregiverEmailWrite`, the site signup completion triggers, `onCarePlanConfirmedAutoPost` (posts the family's first job), `startMvrOnTransportationAdded`, `onCarePlanWrite` (history), `onReviewWritten` (ratings), `onJobApplicationWrite` (applicant count), `geocodeJobPost`, `geocodeCaregiverDoc`, `mirrorCaregiverOptOut`, `projectPublicCaregiverProfile`, `recomputeConfidenceScore`, `projectActivityFeed`, `onInvoiceDeleted`.

### Scheduled jobs

Times are Pacific (the Firebase default) unless noted.

| Job | When | What it does |
|---|---|---|
| `drainLinqOutboundQueue` | every 1 min | Sends queued or failed texts |
| `flushFamilyVisitUpdates` | every 1 min | Groups visit updates into one family text |
| `dispatchBillingApprovalNotices` | every 1 min | Sends "please approve these hours" texts |
| `memoryOperationWorker` | every 1 min | Assistant memory upkeep |
| `sendMissedClockInReminders` | every 1 min | Nudge when a visit has not been started |
| `runTriggerEngine` | every 5 min | Proactive messages |
| `expireStaleShiftReplacements` | every 10 min | Closes unanswered replacement offers |
| `sendThirtyMinShiftReminders`, `sendShiftEndReminders` | every 15 min | Visit reminders |
| `sendInterviewCompletionNudges`, `sendInterviewFeedbackNudges`, `sendBookingFollowupNudges` | every 15 min | Interview and booking follow-ups |
| `reconcileChargePendingShiftPayments` | every 15 min | Checks charges Stripe has not confirmed |
| `sendDayBeforeShiftReminders`, `sendClientDayBeforeReminders`, `sendCaregiverTimesheetReminders`, `sendPendingDecisionNudges` | hourly | Reminders |
| `autoApproveShiftHours` | hourly | Approves unanswered hours. **Off unless `TIMESHEET_AUTO_APPROVAL_ENABLED` is `true`** |
| `autoAcceptCorrection` | hourly | Accepts a family's correction after 24h of silence. **Not controlled by that switch** |
| `autoApproveInvoice`, `expireAccountRecoveryRequests`, `opsAnomalyWatchHourly` | hourly | Invoices, expired recovery links, error spikes |
| `intelligenceCanaryWatch` / `sweepExpiredObjectives` | hourly at :15 / :30 UTC | Assistant health checks |
| `retryFailedShiftPayments` | every 6 h | Retries failed charges (5 attempts max) |
| `generateRollingShifts` | every 24 h | Keeps 2 to 4 weeks of visits ahead |
| `evaluateTransportBadges` / `renewalRefreshSweep` | daily 00:05 / 00:15 | Transportation badge; yearly renewal reminders and lock |
| `consolidateMemoryNightly` | daily 06:00 | Assistant memory |
| `sendStaleApplicantNudges`, `adminAlertAgingDaily` | daily 16:00 | Follow-ups |
| `sendPendingTimesheetNudges`, `sendStaleSessionNudges` | daily 17:00 | Approve hours; finish signup |
| `dailyContactCardShare` | daily 15:00 UTC | Sends the contact card |
| `inferActiveHoursWeekly` / `experimentScorecardWeekly` | Sun 12:00 / Mon 16:00 | Quiet-hours learning; experiment report |

## Outside services

| Service | Used for | Where it is set up |
|---|---|---|
| **Firebase / Google Cloud** | Hosting, database, login, files, push, functions | Firebase console, project `careconnex-d4c8b`. Domains `rosalycares.com` and the older `eviacares.com` |
| **Stripe Billing** | Family and care provider memberships | Stripe dashboard. Webhook → `v1-stripeWebhook` |
| **Stripe Connect (Express)** | Paying care providers | Stripe dashboard. Second webhook → `v1-stripeConnectWebhook` |
| **Stripe Identity** | Family ID plus selfie check | Same Stripe account and first webhook |
| **Checkr** | Criminal check and driving record (MVR) | Checkr dashboard. Webhook → `v1-checkrWebhook` |
| **Linq** | **All texting** (iMessage, RCS, SMS) | Linq partner account. Webhook → `v1-linqWebhook` |
| **Resend** | All email | Resend dashboard. The sending domain must stay verified |
| **Google Meet** | Interview video links | A Google OAuth client and refresh token (`agents/interviewLinks.ts`) |
| **OpenAI** | Main assistant model and quick tasks | OpenAI account |
| **Anthropic** | Backup model and some tasks | Anthropic account |
| **Google Gemini** | Search embeddings and a further fallback | Google AI key |
| **Zep** | Assistant long-term memory | Zep account |
| **LangSmith** | Optional AI call tracing | LangSmith account |
| **Sentry** | Website error tracking (not the functions) | Sentry project, `lib/sentry.ts` |

**Twilio is not in use.** Some older notes and a comment in `sms.ts` still mention it. Texting is Linq only, and the functions have no Twilio library. Login codes are sent by Firebase itself.

## The data (Firestore)

Access rules are in `firestore.rules`. Anything not listed there is blocked for browsers. Server code bypasses the rules.

| Group | Collections | Holds |
|---|---|---|
| People | `users`, `caregivers` (with `private/` subcollection), `publicCaregiverProfiles`, `senior_profiles`, `care_plans` | Accounts, profiles, sensitive details, care needs |
| Hiring | `job_posts`, `job_postings`, `job_applications`, `video_interviews`, `hire_decisions` | `job_posts` are public jobs; `job_postings` is the family's intake record |
| Care | `booking_requests`, `booking_amendments`, `shifts`, `appointments` (older), `reviews`, `caregiver_booked_slots` | Schedules and visits |
| Money | `customers`, `shiftHours` (timesheets), `billingApprovalOutbox`, `billingOperations`, `payments`, `payouts`, `invoices`, `stripe_accounts` | Stripe links and pay records |
| Messaging | `agent_sessions` and `agent_conversations` (keyed by phone), `chatRooms`, `threads`, `users/{id}/notifications`, `linq_outbound_queue` | Text state, history, chat, bell notices |
| Operations | `admin_alerts`, `agent_action_ledger`, `rate_limits`, `referrals`, `waitlist`, `processed_stripe_events`, `processed_checkr_events` | Monitoring and duplicate protection |

Caregivers use one ID everywhere: `caregivers/{id}` = `users/{id}` = login ID.

## How money works

**Memberships**
- Families: **$9.99 per month**.
- Care providers: **$69.99 per year**. It covers the background check, and the driving record if they offer Transportation.
- Older care provider prices are archived in Stripe, but existing subscribers still pay them.

**Gates for families.** Messaging, interviewing and booking need (1) a verified identity, then (2) an active membership. Booking also needs a saved card. Admins can waive the card for test accounts (`users/{id}.noCardNeeded`).

**If a family's membership lapses,** booked visits still happen, no new ones are added, and both sides are told (`billing/membershipLapse.ts`).

**Per visit**
1. The care provider starts and ends the visit, then submits hours (`shiftHours`).
2. The family gets a notice and approves, or proposes a correction.
3. On approval, the family's card is charged: care provider total **plus a 14.99% service fee ($1 minimum)**.
4. The care provider total (100% of their rate) moves to their Stripe account. Stripe pays their bank daily.
5. Optional instant payout costs the care provider 1% ($0.50 minimum).

**Safety limits** (`billing/config.ts`): 24 hours per visit, $2,500 per visit. Anything over $500, or with extra charges (mileage, supplies), always needs the family's explicit approval.

**Failed charges** retry up to 5 times, then move to admin review.

**Disputes over hours** show as `disputed_admin_review`. An admin resolves them (`adminResolveShiftHours` or `admin_resolve_dispute`).

**Cancellations:** no cancellation fee was found in the code. A care provider cancelling within 24 hours marks the visit as needing a replacement.

**Refunds and card chargebacks are not built.** There is no refund code, and the Stripe webhook does not listen for refunds or chargebacks. Do refunds by hand in the Stripe dashboard. Then check the care provider's transfer, because a dashboard refund does not automatically take the money back from them.

## Signup, background check, onboarding

**Sign up.** `/start` collects name and email and verifies the phone. The person then texts "Hey Rosaly". Care providers can finish by text or on the website; both write to the same record.

**Care provider order:** profile questions → membership → background check consent → Checkr → payout account.

**Background check.** One function does it: `authorizeBackgroundCheck` in `backgroundCheckConsent.ts`.
- Nothing is sent to Checkr before the person consents. Keep it that way (US legal requirement, FCRA).
- Checkr emails them a secure link for their SSN and date of birth.
- A clear result sets `status: 'active'`. Only the Checkr webhook does that.
- A name that does not match is held for review.
- Yearly renewal: they have 7 days to authorise again, or they are locked.

**Open to everyone.** The private testing allowlist in `config/phoneAllowlist.ts` is switched off (it always returns "allowed").

**Service area:** Santa Clara County only.

## Account deletion

`accountDeletion.ts` does this: cancels the subscription, cancels upcoming visits, closes job posts and chats, deletes the main records (`users`, `caregivers`, `customers`, `senior_profiles`, the text session) and removes the login.

**It does not delete everything.** By the code, these stay behind:
- Subcollections, including `caregivers/{id}/private/` (sensitive background details)
- Text history and assistant memory (including Zep)
- Visit and payment history
- The Stripe customer record

Check this against your privacy policy. The fuller wipe in `triggers/resetAccountQueue.ts` is meant for **test accounts only**.

## Settings and secrets (names only)

Server settings live in `functions/.env` (not in git, uploaded at deploy). Website settings live in the root `.env`. Keep a secure backup of both.

- **Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `STRIPE_MEMBERSHIP_PRICE_ID`, `STRIPE_PRICE_MONTHLY`, `STRIPE_CAREGIVER_ANNUAL` (older spelling: `STRIPE_CAREGIVER_ANNUAL_PRICE_ID`)
- **Checkr:** `CHECKR_API_KEY`, `CHECKR_WEBHOOK_SECRET`, `CHECKR_PACKAGE`, `CHECKR_PACKAGE_MVR`, `CHECKR_PACKAGE_MVR_ONLY`
- **Linq:** `LINQ_API_KEY`, `LINQ_PHONE_NUMBER`, `LINQ_WEBHOOK_SECRET`, `LINQ_BASE_URL`
- **Email and site:** `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RESEND_FROM_NAME`, `APP_URL`, `ADMIN_EMAIL`, `ADMIN_PHONE`, `ADMIN_EMERGENCY_PHONES`, `SUPPORT_PHONE`
- **AI:** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ZEP_API_KEY`, `LANGSMITH_*`, `CARA_*` (model choices)
- **Google Meet:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`
- **Security and switches:** `JWT_SECRET` (signs texted links), `MIGRATION_ADMIN_SECRET`, `TIMESHEET_AUTO_APPROVAL_ENABLED`
- **In Google Secret Manager:** `MEMORY_FINGERPRINT_KEY`, `INTELLIGENCE_TELEMETRY_KEY`, `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `CREDENTIAL_VAULT_KEY`. The last three belong to a removed feature but `linqWebhook` still asks for them, so deleting them would break its deploy.
- **Website:** `VITE_FIREBASE_*`, `VITE_STRIPE_PUBLISHABLE_KEY`, `VITE_STRIPE_PRICE_ID`, `VITE_STRIPE_CAREGIVER_ANNUAL`, `VITE_LINQ_PHONE_NUMBER`, `VITE_SUPPORT_PHONE`, `VITE_APP_URL`, `VITE_SENTRY_DSN`

## Dangerous scripts and migrations

Treat all of these as able to change live data. Read the file first. Take a backup. Use dry run where offered.

- **Deletes data:** `scripts/delete-phone.mjs`, `scripts/cleanup-user-data.mjs`, `scripts/cleanup-database.js`, the admin "Reset Account" button.
- **Adds fake data to the live database:** `scripts/seed-*`, `functions/scripts/addTestData.js`, `populateCaregivers.js`, `populateUser.js`. Some have a `--live` guard; do not assume they all do.
- **One-off repairs, already used:** `scripts/backfill-*`, `recover-*`, `repair-*`, `fix-*`, `clear-bereavement-mode.cjs`, `functions/scripts/fixAcceptedCounterPay.js`.
- **HTTP migrations** (`functions/src/migrations/`): protected by `MIGRATION_ADMIN_SECRET`. They do **not** share one dry-run flag: some use `?dryRun=1`, others write only with `?apply=true`. Check each file.
- **Read-only and safe:** `scripts/check-stripe-live.mjs`, `scripts/check-live-env.mjs`.

## How to change things

After any change run `npm test -- --run`, then deploy.

**Membership price**
1. Create the new price in Stripe.
2. Update the price ID in `functions/.env` and the root `.env`.
3. Update the shown amount in `utils/pricing.ts` **and** `functions/src/config/pricing.ts`.
4. Search the site and Terms for the old amount.
5. Run `node scripts/check-stripe-live.mjs`, then deploy both.

Existing subscribers stay on their old price unless you move them in Stripe.

**Service fee:** change `functions/src/billing/config.ts` and `utils/pricing.ts` together (a test checks they match). The label `14.99%` is typed by hand in `utils/pricing.ts`. Update the Terms too.

**Email wording:** most templates are in `functions/src/email.ts`. Admin alert emails are in `triggers/adminAlertNotifier.ts`; some notices are in `notifications.ts`.

**Fixed text messages and notices:** there is no single file. Search for a distinctive phrase from the message. Common places:
- Visit hours and pay: `functions/src/shiftHours.ts`, `billing/approvalNoticeText.ts`
- Account and booking notices: `functions/src/notifications/`, `triggers/notificationTriggers.ts`
- Reminders: `functions/src/scheduled/`
- Family signup questions: `agents/familyIntakeScript.ts`
- Paywall texts: `agents/clientAccessGate.ts`
- Short templates: `SMS_TEMPLATES` in `functions/src/sms.ts`

A test (`functions/src/agents/__tests__/eviaVoice.test.ts`) checks the tone of fixed texts. See `context/evia-voice.md`.

**Service area:** edit the city and ZIP lists in `functions/src/config/serviceArea.ts` and copy them to `utils/serviceArea.ts` (a test keeps them equal). Also search the landing page and blog for "Santa Clara".

**Add a scheduled job**
1. Create a file in `functions/src/scheduled/`, copying a small one such as `flushFamilyVisitUpdates.ts`.
2. Set the schedule and time zone.
3. Export it from `functions/src/index.ts`.
4. Make it safe to run twice, and mark what you have already sent.
5. Deploy that function.

**Add a collection**
1. Add access rules in `firestore.rules`.
2. Add any indexes to `firestore.indexes.json` and `firestore.query-contracts.json`, then run `npm run audit:indexes`.
3. Put browser reads and writes in `services/`.
4. Add it to `accountDeletion.ts` and `triggers/resetAccountQueue.ts` if it holds personal data.

**Add a server action for the website:** use a request queue (see "Database triggers"), not a new callable.

## Where the older notes are out of date

- Twilio is not used for texting.
- Function settings come from `functions/.env`, not only Firebase Functions config (a few old fallbacks to it remain).
- CI uses Node 22, not 20.
- The `migrate:predictive` commands point to `scripts/run-migration.mjs`, which does not exist.

---

# 5. Rosaly, the AI assistant

Rosaly is the care coordinator families and care providers talk to by text and in the website chat. Users see the name **Rosaly**. The code still says **Evia** or **Cara**. That is deliberate: file names, env var names (`CARA_…`) and stored values were never renamed. Do not rename them.

All of it runs on the server, in `functions/src/`. The website makes no AI calls of its own.

| Folder | What is in it |
| --- | --- |
| `linq/` | Linq is the messaging provider (iMessage, RCS, SMS). Inbound webhook, sending, web chat |
| `agents/` | The assistant: routing, scripted flows, the AI tool loop, onboarding |
| `mcp/` | The tools the AI can call (`mcp/server.ts`) |
| `memory/` | What Rosaly remembers |
| `config/` | Model choice, feature flags, rollout switches |
| `safety/` | Guardrails (covered in the guardrails section) |
| `scheduled/`, `triggers/` | Messages Rosaly sends without being asked |
| `skills/` | Three small instruction packs: draft a care update, explain a bill, triage a journal flag |
| `evals/` | Model-quality test cases |

## What Rosaly can do

**For families**

- Sign up by text (same questions as the website).
- Find and view care providers, save favourites, block or report.
- Book, request a visit, reschedule, cancel, find a replacement.
- Schedule video interviews and manage them.
- Post, edit and cancel job posts. Review applicants.
- Read and edit the care plan and care recipients.
- Review timesheets and submitted hours, retry a failed payment, get a payment update link.
- Check membership and account settings, change email, delete the account.
- Leave reviews, message providers, reach the human team.

**For care providers**

- Sign up by text, including photo upload link, membership, background check consent and payout setup.
- Browse the job board, apply, withdraw.
- Accept or decline booking and interview requests.
- See bookings, calendar, families and past visits.
- Start and finish shifts, add visit notes, log hours.
- Submit timesheets, see payouts, request an instant payout.
- Update profile and availability, pause or reactivate the account.

## How a text message becomes a reply

The entry point is `linqWebhook` in `functions/src/linq/webhooks.ts`. In order:

1. **Verify.** The webhook signature is checked with `LINQ_WEBHOOK_SECRET`. Old or unsigned events are ignored. Repeat deliveries are skipped using a claim ledger.
2. **One at a time per phone.** `runSerializedByPhone` stops two texts from the same person racing each other.
3. **Read the message.** Text is collected. Voice memos are transcribed with OpenAI Whisper (`utils/voiceTranscription.ts`). Shared location pins and photos are picked up.
4. **Load the session** from `agent_sessions/{phone}`. This document holds the person's state: onboarding step, active flow, opt-out, chat id.
5. **First contact.** A new number gets the emergency check, then either continues a website signup (`web_onboarding_sessions`) or gets a hello and "care or care provider?".
6. **Gates, in this order:** opt-out and START, emergency check (`safety/emergency.ts`, fixed replies only), consent, admin-assist consent, **human mode** (the team has the thread and Rosaly stays quiet, `agents/humanMode.ts`), media-only replies, expired flows, resume or start over, STOP and HELP.
7. **Spend limits.** Daily turn caps (`rateLimit.ts`).
8. **Onboarding.** If signup is not finished, the onboarding path runs (see below) and stops here.
9. **Pending approval.** If Rosaly asked "are you sure?", this reply answers it (`agents/approvalHandler.ts`, `agents/pendingActions.ts`).
10. **Care provider routes.** Keywords and parked flows (`linq/routeCaregiver.ts`).
11. **Scripted flows** already in progress, such as booking or job posting (`linq/routeClient.ts`).
12. **Intent routing** (`linq/routeIntent.ts`). A small model labels the message (`agents/intentClassifier.ts`). The label either starts a scripted flow or goes to the AI.
13. **Quick reply or full AI.** Plain greetings and thanks get a fast reply with no tools (`runQuickReply`). Everything else goes to `runQaAgent` in `agents/qaAgent.ts`.
14. **Checks and send.** The draft goes through repair checks and a safety reviewer (`safety/supervisor.ts`). `linq/client.ts` cleans the wording, redacts personal data and sends.
15. **Remember.** The turn is saved for memory.

If something crashes, the error is logged, an admin alert is raised, the person is told Rosaly hit a snag, and a follow-up commitment is recorded (`agents/commitmentTracker.ts`).

### Web chat

The website chat (`components/chat/CaraChat.tsx`) calls `v1-chatWithCara` in `functions/src/index.ts`, which runs `functions/src/linq/webChat.ts`. It does: emergency check, rate limit, identity check, per-phone lock, then straight to `runQaAgent`.

It is **not** the same path as text:

- It skips the keyword routes and intent routing in steps 10 to 13.
- It is read-only while the person is still signing up.
- It holds back while a scripted text flow is in progress.

If the person has a text thread, the reply also goes to their phone. Both appear in one thread.

## Scripted flows and the AI tool loop

Rosaly works two ways.

**Scripted flows** copy a website form or button, step by step, with fixed wording. The code decides the next question. The model only reads the answer. Examples in `agents/`: `bookingFlow.ts`, `rescheduleFlow.ts`, `cancelFlow.ts`, `replacementFlow.ts`, `visitRequestFlow.ts`, `interviewFlow.ts`, `correctionFlow.ts`, `reviewFlow.ts`, `jobPostingFlow.ts`. While one is active, its state is kept on the session (the list is in `utils/sessionState.ts`).

**The AI tool loop** (`runQaAgent`) handles everything else. The model gets a system prompt, context and tools. It calls tools, reads results, then writes the reply.

Limits per message:

- 5 model rounds normally (3 for simple lookups, up to 10 for onboarding).
- 16 tool calls.
- About 60 seconds.
- An estimated cost ceiling (`CARA_TURN_COST_CAP_USD` overrides it). See `agents/loopBudget.ts`.

When a limit is hit, the model must answer in words.

## Onboarding (signup by text)

The two roles work differently.

**Families: fully scripted.** `agents/familyIntakeScript.ts` follows the website wizard in the same order. The next question is always the first unanswered one, based on what the website already has plus what was texted. Answers are mirrored to `job_postings` as they arrive. The model only reads answers and handles side questions. The step list is `FAMILY_STEP_ORDER` in `agents/onboardingContract.ts`.

**Care providers: AI-led collection, then fixed gates.** Questions are asked inside the tool loop, limited to three tools: `save_onboarding_field`, `complete_collection`, `complete_task`. The required fields are `CAREGIVER_REQUIRED_FIELDS` in `agents/onboardingContract.ts`. The prompt is in `agents/caregiverOnboardingDirective.ts`. A backup extractor (`agents/caregiverFieldAbsorber.ts`) catches answers the model forgets to save. After collection, scripted steps run: membership, background check, payouts (`agents/onboardingConversation.ts`).

Website and text write to the same record, so finished steps are skipped.

## AI models

Settings live in `functions/src/config/caraModels.ts`. Values come from the functions environment (`functions/.env`).

| Job | Env var | Value in the local env file today | Code default |
| --- | --- | --- | --- |
| Main AI loop, provider | `CARA_AGENT_PROVIDER` | openai | openai |
| Main AI loop, model | `CARA_AGENT_MODEL` | gpt-5.4 | gpt-4o |
| Quick single questions (read an answer, yes or no) | `CARA_QUICK_MODEL` | gpt-5.4-mini | gpt-4o-mini |
| Cheap routing (only where code asks for it) | `CARA_ROUTER_MODEL` | gpt-5.4-nano | gpt-4o-mini |
| Images | `CARA_VISION_MODEL` | gpt-5.4-mini | gpt-4o |
| Escalation (defined, not used) | `CARA_ESCALATION_MODEL` | gpt-5.5 | gpt-4o |

**Backup chain for the main loop** (`agents/agentModelTurn.ts`):

1. OpenAI.
2. Google Gemini (`CARA_AGENT_GEMINI_MODEL`, needs `GEMINI_API_KEY`; turn off with `CARA_AGENT_GEMINI_FALLBACK=false`).
3. Anthropic Claude Sonnet (turn off with `CARA_AGENT_ANTHROPIC_FALLBACK=false`).

Each gets 28 seconds. A failure raises an admin alert.

Quick calls fall back to Claude Haiku (`utils/openaiClient.ts`). The safety reviewer always uses Claude Haiku. So **both Anthropic and OpenAI keys must be funded**.

> `CLAUDE.md` is out of date here: it does not mention the Gemini step, which now comes before Anthropic. It also says quick calls use gpt-4o-mini. They use the quick tier model.

## Tools the AI can use

All tools are in `functions/src/mcp/server.ts`:

- `MCP_TOOLS`: the definitions (name, description, inputs). About 123.
- `executeToolCall`: one `case` per tool that does the work.
- Families see about 90. Care providers see about 64 (`CAREGIVER_TOOL_NAMES`). OpenAI allows at most 128 per request.
- For families, the list is narrowed by intent (`agents/toolCapabilities.ts`).

Risky actions (delete account, cancel a job post, reject an applicant and similar) do not run at once. The tool returns a "please confirm" step and runs only after the person says yes (`agents/pendingActions.ts`).

## Memory and context

On each AI turn the model gets:

- **Recent messages:** the last 24, plus a summary of older ones (`agents/contextManagement.ts`). Stored in `agent_conversations/{phone}/messages`.
- **Live records:** profile, bookings, active visit, pending items.
- **Memory files:** durable notes per user in Firebase Storage, with meaning-based search (`memory/memoryFiles.ts`, `memory/embeddings.ts`).
- **Learned facts:** facts and corrections the person has stated (`memory/learnedFacts.ts`).
- **Zep:** an outside long-term memory service (`memory/zepClient.ts`, `ZEP_API_KEY`).
- **Preferences:** quiet hours and time zone (`memory/preferences.ts`).

A background worker saves turns to memory (`scheduled/memoryOperationWorker.ts`). A nightly job tidies it (`scheduled/nightlyMemory.ts`).

Some newer features are switched per feature by documents in the `evia_rollout_policies` collection (`config/rolloutPolicy.ts`). Missing document means off. `EVIA_INTELLIGENCE_EMERGENCY_OFF` turns them all off.

## Messages Rosaly sends on its own

Most go through `sendViaInteractionAgent` in `agents/caraAgent.ts`. Despite the name, that file is the delivery layer, not the AI.

It always blocks opted-out numbers and exact duplicates, and runs the safety reviewer. **Only messages marked droppable (`canDrop: true`)** also get:

- Quiet hours. Default active hours are 8am to 9pm in the user's time zone.
- A "is now a good time?" check.
- A cap of **3 per person per day** (`agents/proactiveCap.ts`).

| Message (file in `scheduled/`) | Droppable (quiet hours apply) |
| --- | --- |
| `bookingFollowupNudge.ts` | Yes |
| `interviewCompletionNudge.ts` | Yes |
| `interviewFeedbackNudge.ts` | Yes |
| `pendingDecisionNudge.ts` (max 3 nudges) | Yes |
| `pendingTimesheetNudge.ts` | Yes, but not counted in the daily cap |
| `staleApplicantNudge.ts` | Yes |
| `dayBeforeShiftReminder.ts`, `clientDayBeforeReminder.ts` | No |
| `thirtyMinShiftReminder.ts`, `shiftEndReminder.ts`, `missedClockInReminder.ts` | No |
| `caregiverTimesheetReminders.ts` | No |
| `staleSessionNudge.ts` (unfinished signup) | No |

Event notices (booking accepted, new applicant and so on) come from `triggers/`. A second gate (`scheduled/engineGate.ts`) limits some optional sources to one per day.

A weekly family cap of 4 is written in `scheduled/proactiveBudget.ts`, but **nothing calls it**. Do not count on it.

Users cannot switch off single notices. They can set quiet hours or reply STOP.

## Voice rules

Full rules: `context/evia-voice.md`. In short:

- Say what happened, then one next step, as a question.
- Never "Reply X to Y". No shouted keywords (STOP is the exception).
- Keep facts exact: names, dates, times, rates.
- Money, cancel and delete need a clear yes.
- Say "care provider", not "caregiver" (`agents/terminology.ts`).
- The assistant is Rosaly. The company is RosalyCares.

Rule for developers: never read the meaning of free text with keyword matching. Use `parseWithClaude` (the name is old; it calls the quick model). Exceptions: STOP and HELP, strict yes or no, email format, emergency keywords.

## Tests and quality checks

Run all tests from the repo root: `npm test -- --run`. They use mocks and cost nothing. CI (`.github/workflows/ci.yml`) runs on pushes and pull requests to `main` only, not `dev`.

| Area | Main tests |
| --- | --- |
| Routing | `linq/__tests__/` |
| AI loop and prompt rules | `agents/qaAgent.test.ts`, `agents/__tests__/qaAgentPromptRules.test.ts`, `agents/goldenTranscripts.test.ts` |
| Voice and name | `agents/__tests__/eviaVoice.test.ts`, `agents/caraVoiceContract.test.ts`, `__tests__/assistantName.test.ts` |
| Signup | `agents/__tests__/familyIntakeScript.test.ts`, `onboardingContract.test.ts`, `caregiverOnboardingDirective.test.ts` |
| Tools | `mcp/__tests__/`, `agents/toolCapabilities.test.ts` |
| Models | `config/caraModels.test.ts`, `agents/agentModelTurn.test.ts` |

Live evals call real models, **cost money**, and must never point at production:

- `npm run eval:onboarding` (needs `CARA_ONBOARDING_EVAL_LIVE=true`). Run it before changing the main model.
- `npm run eval` (`evals/runner.ts`). Set `CARA_EVAL_LIVE=true` only against a non-production project.

## How to change things

Paths are under `functions/src/`. Deploy with the project's local Firebase CLI. A global CLI can drop the `v1` prefix and delete live functions.

### The assistant's name

1. `agents/terminology.ts` (`CARE_PROVIDER_TERM_RULE`) tells every prompt the name.
2. Search for "Rosaly" to find fixed greetings (`linq/webhooks.ts`, `agents/onboardingConversation.ts`, `utils/language.ts`, prompts in `agents/qaAgent.ts`).
3. The website also has it, including the pre-filled "Hey Rosaly".
4. Guard: `__tests__/assistantName.test.ts`.

### Tone or system prompt

- Family prompt: `buildClientSystemPrompt` in `agents/qaAgent.ts`.
- Care provider prompt: `buildCaregiverSystemPrompt`, same file.
- Quick replies: `runQuickReply`, same file.
- Examples of good and bad voice: `agents/voiceExemplars.ts`, `agents/voiceAntiExemplars.ts`.
- One-off generated messages: `utils/caraMessage.ts`.
- Rules the reviewer enforces: `safety/constitution.ts`, `safety/linter.ts`.
- Guards: `qaAgentPromptRules.test.ts`, `caraVoiceContract.test.ts`, `goldenTranscripts.test.ts`.

### A fixed message

1. Search `functions/src/` for a few words of the text. Translated system messages are in `utils/language.ts`. Flow messages are in the flow's own file.
2. Follow the voice rules. If the text has Spanish, change both.
3. Changing words does not change what replies are accepted.
4. Guard: `eviaVoice.test.ts`, plus the flow's own test.

### A signup question

**Family:** edit the wording in `familyQuestion()` in `agents/familyIntakeScript.ts`. To add or reorder a step, also change `FAMILY_STEP_ORDER` (`agents/onboardingContract.ts`), `nextFamilyStep()` and the answer reader. Change the website wizard to match. Guards: `familyIntakeScript.test.ts`, `onboardingContract.test.ts`, `clientJobPostingContract.parity.test.ts`.

**Care provider:** change `CAREGIVER_REQUIRED_FIELDS` and allowed fields (`agents/onboardingContract.ts`), the prompt (`agents/caregiverOnboardingDirective.ts`), the profile mirror (`agents/caregiverProfileMirror.ts`) and `components/caregiver/CaregiverOnboardingWizard.tsx`. Guards: `onboardingContract.test.ts`, `caregiverOnboardingDirective.test.ts`, `caregiverProfileMirror.test.ts`.

### Add a new tool or action

1. Add the definition to `MCP_TOOLS` in `mcp/server.ts`.
2. Add its `case` in `executeToolCall`. Check ownership: the person may only touch their own records.
3. Care providers can use it: add to `CAREGIVER_TOOL_NAMES`. Only they can: also add to `CAREGIVER_ONLY_TOOL_NAMES`.
4. Read-only: add to `READ_ONLY_TOOLS`.
5. Add it to `TOOL_CAPABILITIES` in `agents/toolCapabilities.ts` (unlisted tools are always offered).
6. Risky: add to `ALWAYS_CONFIRM` or `CONDITIONAL_CONFIRM` in `agents/pendingActions.ts`.
7. Tell the model when to use it in the system prompt.
8. Add tests in `mcp/__tests__/`. Keep the client list under 128.

If the website already does the action, have the tool call the same server function.

### Switch a model

1. Change the env var in the functions environment, for example `CARA_AGENT_MODEL`. No code change is needed.
2. Run `npm run eval:onboarding` first (costs money).
3. Add the new model's price to the table in `config/caraModels.ts`, or the cost ceiling will guess.
4. If a new company will receive care information, update `AGENT_NATIVE_EXCLUSIONS.md`.
5. Redeploy functions. Guard: `config/caraModels.test.ts`.

### Turn off a proactive message

There is no admin switch.

- **One scheduled message:** remove its export line in `index.ts` (or return early in its file), run its test, and redeploy. Removing the export also means deleting the live function at deploy. Check the name before you confirm.
- **One event notice:** edit the matching function in `triggers/`.
- **One person:** they set quiet hours (droppable messages only) or reply STOP. An admin can put them in human mode, but visit and booking notices still go out.

## Things to know

- Reminders marked "No" above ignore the user's quiet hours and the daily cap. Their send time is set only by the schedule.
- The weekly family message cap is not connected.
- When OpenAI fails, prompts with care information can go to Google and then Anthropic. Zep also stores conversation content. Confirm your privacy terms cover all of these.
- The phone allowlist (`config/phoneAllowlist.ts`) is open to everyone. Its "remove before launch" comment is old.
- Old names and comments are common. Trust the code over comments and `CLAUDE.md`.

---

# 6. Guardrails: how they work

A guardrail is a rule in the code that stops something bad from happening. This section covers each one: what it prevents, how it works, where it lives, which test covers it, and what it does not catch.

Everything here comes from reading the code. Nothing was tested against the live system. "Live" means the code is called by the running product. It does not prove the latest version is deployed.

The assistant is called Rosaly. Older code names still say Evia or Cara.

## Known security gaps

The open security gaps are **not** listed on this page. They are in a separate private note, so this page can be shared by link. Some gates below can be got around until those are fixed.

## Live or not: quick view

| Guardrail | Status |
| --- | --- |
| Emergency and crisis replies | Live |
| Non-medical rules and refusals | Live |
| Tone linter and private-data redaction on outgoing texts | Live |
| Safety reviewer (constitution) | Live |
| Model output guard | Live, on generated notices and mid-flow answers only |
| Fact-checking and repair | Live, on by default |
| Confirm-before-act | Live |
| Autonomy policy (`agents/autonomyPolicy.ts`) | In the code, **never called** |
| Action evidence receipts | Live for a small set of actions only |
| Routing shadow comparison | Off by default |

Paths below that start with `agents/`, `safety/`, `linq/` or `utils/` are inside `functions/src/`, unless it is clear they belong to the website.

## Emergencies and crisis messages

**Prevents:** an emergency being missed, or answered with invented advice.

**Where:** `functions/src/safety/emergency.ts` and `functions/src/safety/crisisDetector.ts`. Called from `linq/webhooks.ts` (texts) and `linq/webChat.ts` (website).

**How it works:**

1. A keyword list in English and Spanish is checked first. A quick AI check then filters out jokes, quotes and old history. If that check is unsure or fails, the message is treated as real.
2. If no keyword matches, an AI reader classifies the message in any language: medical, self-harm, unclear plea for help, or nothing.
3. The reply is **fixed text**. It says to call 911, and 988 for self-harm. The AI never writes it.
4. The team gets an alert. For signed-up users, the right people are texted. A family's alert goes to emergency contacts and the care provider on today's visit. A care provider reporting a medical emergency alerts that family. A care provider in their own crisis alerts the team only.
5. People are not texted twice within 30 minutes unless things get worse.

It runs before consent prompts, before human mode and before spend limits.

**Tests:** `safety/emergency.test.ts`, `safety/crisisDetector.test.ts`, `safety/crisisDetector.multilingual.test.ts`. A crisis check also runs before every functions deploy.

**Limits:**

- If a message has no keyword and the AI reader is down or slow (over 2.5 seconds), it is **not** flagged.
- A user who has texted STOP gets no reply by text, including to an emergency.
- A number with no account gets the 911 reply only. No contacts are texted.
- The product does not call emergency services. Nobody is guaranteed to read the team alert in time.

## Medical boundary (non-medical service)

**Prevents:** diagnosis, prescribing, medication advice, or storing medication instructions.

**Where and how:**

- The assistant's instructions forbid it (`agents/qaAgent.ts`).
- Prescription and doctor-booking requests get a fixed refusal (`agents/medicalBoundary.ts`, called from `linq/routeIntent.ts`).
- Free-text fields reject medication instructions when saved: job details, booking notes, care notes and family intake (`utils/medicationInstruction.ts`).
- If a drafted reply contains dosing advice, it is rewritten to "call her doctor or pharmacist".
- If a reply hedges about something medical ("might be"), it is rewritten to remove the guesswork.

**Tests:** `utils/__tests__/medicationInstruction.test.ts`.

**Limits:** the save check works from word lists, so an unusual drug name or phrasing can get through. The rewrite is done by an AI and keeps the original if it fails.

## Tone, safety review and redaction

### Linter

**Prevents:** robotic or forbidden phrases, "caregiver" instead of "care provider", and markdown in texts.

**Where:** `safety/linter.ts`. Every outgoing text passes through it in `linq/client.ts`.

**Limits:** it works by deleting or replacing phrases. It checks wording, not truth. **Test:** `safety/linter.test.ts`.

### Safety reviewer ("constitution")

**Prevents:** diagnosing, quoting unconfirmed prices, guaranteeing availability, sharing another user's data, posing as a medical professional, or inventing records.

**Where:** the seven rules are in `safety/constitution.ts`. The reviewer is `safety/supervisor.ts`. It is used by `agents/qaAgent.ts`, `agents/caraAgent.ts` and `linq/client.ts`.

**How:** a small AI model reads the message against the rules. It may rewrite AI-written replies. For fixed notices it may only block, never rewrite, and it alerts the team.

**Tests:** `safety/supervisor.test.ts`, `safety/__tests__/supervisorRoleNote.test.ts`.

**Limits:** if the reviewer fails, the message is **sent anyway**. It is told to lean toward "no violation". Many scripted texts never go through it.

### Model output guard

**Prevents:** the AI's internal chatter reaching a user, or a made-up web link.

**Where:** `safety/outputGuard.ts`. Used by generated notices (`utils/caraMessage.ts`), `triggers/triggerEngine.ts`, `agents/humanReply.ts` and the step-by-step flows.

**Limits:** it is not applied to the main chat reply. It matches patterns, and lets the message through on any internal error. It can be switched off with `CARA_OUTPUT_GUARD_ENABLED=false`. **Test:** `safety/__tests__/outputGuard.test.ts`.

### Private data redaction

**Prevents:** Social Security numbers, card numbers and outside email addresses appearing in texts.

**Where:** `safety/redactPii.ts`, applied to outgoing text in `linq/client.ts`. Logs are covered separately by `observability/logRedaction.ts` and `observability/tracingGuard.ts`.

**Limits:** only those three formats. Names, addresses, phone numbers and health details are not removed. SSNs without dashes are missed. One care provider settings screen skips redaction on purpose so it can show their own email.

A related check blocks phone numbers, emails and links in public fields such as job details and bios (`utils/contactDetails.ts`).

**Tests:** `safety/__tests__/redactPii.test.ts`, `utils/__tests__/contactDetails.test.ts`.

## Stopping made-up answers (hallucination controls)

### Grounding check

**Prevents:** the assistant stating a fact or claiming an action that nothing supports.

**How:**

1. `agents/groundingClaims.ts` scans each draft for risky claims: medical, allergy, age, address, relationship, schedule, availability, "I booked it", and money.
2. A second AI call asks whether the claim is backed by account data, the conversation, the user's message or this turn's tool results (`agents/qaAgent.ts`, `agents/humanHandoff.ts`).
3. If not backed and it is a health or money claim, the thread is handed to a human.
4. If not backed and it is anything else, the draft is rewritten once from the evidence (`agents/groundingRepair.ts`). The rewrite is checked again.
5. If the checker fails on a high-risk claim, a cautious fixed line is sent instead.

**Switches:** `GROUNDING_RISK_TIERS_ENABLED=false` and `CARA_CONFIDENCE_HANDOFF=false` turn parts off. Both are on by default.

**Tests:** `agents/groundingClaims.test.ts`, `agents/__tests__/groundingRepair.test.ts`, `agents/__tests__/groundingReask.test.ts`, `agents/humanHandoff.test.ts`.

**Limits:**

- Claims are spotted by patterns, so unusual wording slips through.
- If the turn completed any action or hit any tool error, the whole reply is accepted without checking.
- It does not run during onboarding.
- The checker is also an AI and can be wrong.

### Promise nets

**Prevents:** "I'm sending that link" with nothing sent.

**Where:** `agents/linkPromiseNet.ts` (onboarding links), `agents/interviewPromiseNet.ts` (family interviews) and `agents/commitmentTracker.ts` ("I'll get back to you" with no action is tracked and retried). `agents/interviewIdentityGuard.ts` catches an interview set up with a different person than the reply names, and cancels it.

**Tests:** `agents/linkPromiseNet.test.ts`, `agents/interviewPromiseNet.test.ts`, `agents/commitmentTracker.test.ts`, `agents/interviewIdentityGuard.test.ts`.

**Limits:** only the listed kinds of promise are caught.

### Action evidence

**Prevents:** reporting success when the database disagrees.

**Where:** `agents/actionEvidence.ts`, used by `agents/actionNative/runCaraAction.ts`. **Test:** `agents/actionEvidence.test.ts`.

**Limits:** it covers only the few actions routed this way. Most tools rely on the tool's own result, plus an instruction not to claim success after an error (`agents/toolCapabilities.ts`).

## Confirm before acting

**Prevents:** irreversible actions running without the user's clear yes.

**Where:** `agents/pendingActions.ts`, enforced in `mcp/server.ts` and `mcp/runTool.ts`.

**What needs confirmation:** delete account, cancel job post, cancel interview, delete a memory file, reject an applicant, decline a booking request, change care needs or emergency contacts, block or report a user, cancel membership, and approve or accept a timesheet. Interview scheduling has its own confirm step.

**How:** the first attempt is saved as "awaiting" and the user is asked. It lasts 15 minutes. Only the user's own reply can release it. The AI never sees the release key, and one confirmation cannot be reused for a different action. Deleting an account needs the exact phrase DELETE MY ACCOUNT.

**Tests:** `agents/pendingActions.test.ts`, `pendingActions.confirm.test.ts`, `pendingActions.gating.test.ts`, `pendingActionClaim.test.ts`.

**Limits:** anything not on the list relies on the flow's own recap or on the assistant's instructions. For example, instant payout and payment retry are not on it.

The separate **autonomy policy** (`agents/autonomyPolicy.ts`) describes automatic, confirm or deny by risk. Nothing calls it. Do not assume it protects anything.

## Who can do what (identity and access gates)

- **Server sets identity.** On each tool call the server overwrites the user's own ids, so the AI cannot act as someone else (`agents/qaAgent.ts`). Families and care providers get different tool lists (`mcp/server.ts`).
- **Untrusted text.** The assistant is told to treat bios, notes and messages written by others as data, not commands. This is an instruction, not a hard barrier.
- **Families** need a passed ID check and an active membership to message, book or interview (`agents/clientAccessGate.ts`, and `hooks/useAccessGates.tsx` on the site). Test: `agents/__tests__/clientAccessGate.test.ts`.
- **Care providers** need an active membership and a cleared background check to act. Driving jobs also need a cleared driving record (`agents/caregiverAccessGate.ts`, `hooks/useCaregiverGate.tsx`). Test: `agents/__tests__/caregiverAccessGate.test.ts`.
- **Families only see cleared, paid care providers** (`utils/caregiverEligibility.ts`). Test: `tests/eligibilityParity.test.ts`.
- **Background check consent** happens before any Checkr call (`functions/src/backgroundCheckConsent.ts`). Test: `functions/src/__tests__/bgcheckConsentFirst.test.ts`.

**Limits:** the family ID and membership gate is enforced by the site and the assistant, not by the database rules.

## Human handoff and human mode

**Prevents:** the assistant talking over your team.

**Where:** `agents/humanMode.ts`. An admin presses "Hand to human", or the grounding check or a "message our team" request turns it on. It is checked in `linq/webhooks.ts`.

While on, text messages get no AI reply, and the team is alerted. STOP and emergencies still work. Visit and booking notices still go out. It stays on until the team hands back.

**Tests:** `agents/__tests__/humanMode.test.ts`, `agents/__tests__/neutralizeHandoffTurns.test.ts`.

**Limits:** website chat is not paused. There is no automatic timeout on the admin flag, so someone must watch the "Needs a human" list. An older 60-minute hold also exists in `agents/humanHandoff.ts`.

## Cost limits and rate limits

| Limit | Value | Where |
| --- | --- | --- |
| AI steps per message | 3, 5 or 10 | `agents/loopBudget.ts` |
| Tool calls per message | 16 | `agents/loopBudget.ts` |
| Estimated spend per message | $0.10, $0.30 or $0.75 | `agents/loopBudget.ts` |
| Texts per phone per hour | 120, then silently dropped | `linq/webhooks.ts` |
| AI turns per phone per day | 150 by default, local setting is 300 | `functions/src/rateLimit.ts` |
| AI turns per day, whole platform | 20,000 by default | `functions/src/rateLimit.ts` |
| Website chat messages | 10 per minute | `linq/webChat.ts` |

**Test:** `agents/loopBudget.test.ts`.

**Limits:** the daily caps let traffic through if the counter fails. They are not applied to website chat. These are turn counts, not a dollar budget, so set spend limits with the AI providers too.

## Messaging limits, STOP and blocking

### Proactive message cap

**Prevents:** spamming users with unprompted nudges.

**Where:** `agents/proactiveCap.ts` and `agents/caraAgent.ts`. No more than 3 droppable nudges per person per day, with quiet hours, a "should this send now?" check and duplicate suppression. **Test:** `agents/__tests__/proactiveCap.test.ts`.

**Limits:** urgent messages, in-visit updates and must-send notices are not counted. Code that texts directly without this path is not counted.

### STOP opt-out

**Prevents:** texting someone who said stop (a legal requirement).

**Where:** `linq/webhooks.ts` and `functions/src/sms.ts`. STOP, UNSUBSCRIBE, QUIT, END and OPTOUT opt out. START opts back in. New contacts must reply YES before being treated as opted in. Senders check the flag before texting.

**Limits:** the whole message must be the keyword. "Please stop texting me" is not matched by this check.

### Blocking between users

**Prevents:** a blocked person contacting the one who blocked them.

**Where:** `utils/contactBlocks.ts` (booking, interview, application and chat paths) and `notBlockedBy` in `firestore.rules` (chat rooms, chat messages, booking requests, job applications). The blocked person is only told "This person isn't available."

**Limits:** the older `threads` chat and appointments are not covered by the rule.

## Database and file security

### Firestore (`firestore.rules`)

Anything not listed is denied. The server bypasses these rules, so server code must do its own checks.

| Data | Read | Write |
| --- | --- | --- |
| `users` | Self, admin | Self, but not role, admin, ID check, membership or credit fields |
| `caregivers` | Self, admin | Self, with some protected fields |
| `caregivers/.../private` (legal name, date of birth, SSN last 4) | Self, admin | Server only |
| `publicCaregiverProfiles`, `reviews` | Anyone | Server only; reviews by their author |
| Care plans, senior profiles | Owner, admin | Owner, admin |
| Home address job wizard (`job_postings`) | Owner, admin | Owner |
| Job board (`job_posts`) | Any signed-in user | The family, admin |
| Visits, timesheets, bookings, interviews | The two parties, admin | Varies; timesheets and invoices are server only |
| Payments, payouts | The owner | Server only |
| Webhook logs, AI memory, queues of texts | Nobody | Server only |
| Admin alerts, audit log, admin notes | Admin | Mostly server only |

An admin can act for a user only after that user texts YES, for a limited window.

**Points to know:** job posts hold care details and any signed-in user can read them. Account recovery requests can be created while signed out, by design.

**Tests:** `tests/privacyRulesContract.test.ts`, `tests/shiftRulesServerGate.test.ts`, `tests/shiftHoursSecurityContract.test.ts`. These only check the **text** of the rules. No test runs the rules against a database emulator.

### Storage (`storage.rules`)

- Care journal photos: the owning family or admin. Only the server writes.
- Identity documents: the owner or admin, 10 MB, images or PDF.
- Profile and care recipient photos: **any signed-in user** can read. Only the owner writes, 5 MB, images only.

### Public profile projection

`functions/src/publicCaregiverProfile.ts` copies only an approved list of fields to the public record. Phone, email, street address and payment details are left out. Hidden profiles are deleted. **Test:** `functions/src/publicCaregiverProfile.test.ts`.

## Outside access

- **Stripe webhooks** verify Stripe's signature (`stripe.ts`, `stripeConnectWebhook.ts`).
- **Checkr webhook** verifies the signature and refuses everything if the secret is missing (`checkr.ts`).
- **Text provider (Linq) webhook** verifies the signature, rejects events older than 5 minutes and ignores duplicates (`linq/webhooks.ts`, `linq/webhookSignature.ts`). Tests: `linq/__tests__/webhookSignature.test.ts`, `__tests__/webhookIdempotency.test.ts`.
- **Admin functions** check for the admin role (`admin/requireAdmin.ts`). Data migration endpoints require a secret header.
- Callable functions rely on sign-in checks and their own logic.

## Website input safety

**Prevents:** injected scripts in names, bios and messages (XSS).

**Where:** `utils/sanitize.ts` (DOMPurify), used in `services/api.ts`, the sign-up flow and the support chat. React also escapes text by default, and no raw HTML insertion was found in `components/`.

**Limits:** cleaning happens in the browser, so someone writing to the database directly skips it.

## Engineering guardrails

| Guard | What it does | Limit |
| --- | --- | --- |
| CI (`.github/workflows/ci.yml`) | Lint, type checks, tests, builds | Runs only for `main`. Day-to-day work is on `dev` |
| Lint | Blocks new errors | Warnings are allowed |
| Deploy script (`scripts/deploy.mjs`) | Makes a person type the project id. Scripts and AI tools cannot run it | Running `firebase deploy` directly skips it |
| Predeploy (`firebase.json`) | Runs the eval set, a banned-package guard and the build | Live AI cases are skipped by default. No full tests |
| `npm run audit:indexes` | Checks queries have matching database indexes | Run by hand |
| `scripts/check-stripe-live.mjs` | Checks live keys and that prices match the site | Run by hand |
| `scripts/check-live-env.mjs` | Checks required secrets are present | Run by hand |

Text guard tests also protect wording, pricing and fees, for example `__tests__/feeCopyGuard.test.ts`, `__tests__/assistantName.test.ts` and `agents/__tests__/eviaVoice.test.ts`.

There is no staging copy of the project. A deploy goes straight to real users.

---

# 7. What changed since I started

## Overview

- **Period:** 4 November to 18 December 2026.
- **Volume:** 125 commits including merges (about 90 without them). 123 are mine. Two commits on 5 November are by another developer, Hamse: sign-in and sign-up errors now report to error tracking and show a code, plus one project-log note.
- **Size:** 645 files changed, 17,728 lines added, 4,372 removed.
- **In one line:** closed security and privacy gaps, fixed a long list of problems found by testing real texts and screens, moved to live payments with new prices, and rebranded from Evia to RosalyCares on rosalycares.com.

Releases went out in several batches. Where a date says "live", the project log records the release.

## Security and privacy

- A list of account requests (with emails, phone numbers and codes) could be read by anyone, even signed out. It can no longer be listed.
- Family care requests, which include home street and ZIP, could be read by any signed-in user. Now only that family and admins can.
- A care provider could create their own profile already marked verified, paid and cleared. New profiles can no longer set those fields.
- An open AI relay that could have been abused was removed.
- The AI can no longer approve its own high-risk action. Only the user's real "yes" does.
- Text written by other people (messages, profiles) is treated as information, never as instructions to the AI.
- Phone numbers, emails, links, handles and outside payment apps are refused in job descriptions and bios.
- Before a booking is accepted, a care provider sees city and ZIP only. The street appears after acceptance.
- Blocking now really stops contact: messages, applications, interview requests and booking requests. The blocked person only sees "This person isn't available."
- Message text is masked in server logs, and third-party AI tracing is forced off unless someone deliberately turns it on.
- Account deletion now cancels visits and bookings, withdraws applications, removes the public profile and closes chats.
- Hourly and daily limits on incoming texts now apply to every message.
- Live-data scripts and the deploy command are guarded against running by accident.

**Emergencies** got particular attention:

- More everyday wording is recognised ("cant breathe", "wont wake up"), in any language.
- The check runs on every text and web chat message, including conversations a person on the team has taken over.
- Replies are fixed text (911, plus 988 for self-harm), never written by the AI.
- The team is paged and the right people are texted. There is a new Emergencies tab in admin.
- False alarms on ordinary replies such as "Send" and "Today" were fixed.

## Payments

- **Live Stripe since 12 December.**
- **Family membership is now $9.99 a month** (was $29.95). **The service fee is 14.99% per visit** (was 9%), $1 minimum. The care provider membership is unchanged at $69.99 a year.
- A pre-release script checks that live keys and prices match what the site shows.
- A card is now required before a booking can be sent, on the site or by text. There is an "Add a card" page.
- Care provider payouts are funded from the family's own charge, so they no longer fail while funds are still clearing.
- A retried payout can no longer stay stuck on an old error.
- A payout problem on the care provider's side no longer tells the family their card was declined.
- The care provider is told when a payment fails.
- A visit's hours are now worked out in the visit's own time zone, so correct hours outside California are not rejected.

## AI assistant (texting)

**Identity**

- The assistant now introduces itself as **Rosaly**, "your care coordinator". RosalyCares is the company.
- A first-time texter gets a greeting and the first question straight away, with no "Reply YES" step.

**Accuracy**

- Short checks (yes or no, reading a time, spotting an emergency) moved from the smallest AI model to a better one. This fixed a whole group of misreadings.
- "Is a visit in progress?", "When does it end?" and "How many tasks?" are answered directly from the visit record.
- Timesheet counts come from the real Timesheets list, not a guess.
- A reply it can't back up is rewritten once from the real data before falling back.
- A reply claiming "I'll pass that along" with nothing sent is replaced with an honest one.

**Smoothness**

- It no longer asks you to say yes twice.
- It keeps details you already gave (day, time, charges) instead of asking again.
- A bare "no" to "anything else?" no longer cancels what you were doing.
- It never repeats the same question word for word three times.
- It no longer hands you to a person for every message after one hand-off.
- Long messages split cleanly and arrive in order.

**Behaviour**

- Visit notes go to the family only when the care provider asks for that.
- "Done" now means ending the visit.
- If the main AI provider fails, a backup answers.

## Family experience

- **Landing page** rebuilt, then updated with your headline, "Finding care for your loved one just got easier." It shows the texting product, how it works and common questions. The blog and its five articles are back.
- **First job** is posted automatically once identity check, membership and care plan are all done, in any order. The family gets a text and a notification.
- **Posting a job:** drafts are saved, errors show next to the button, a local rate range is shown.
- **Booking:** forms are prefilled from the job; a single-visit change to an ongoing booking no longer ends the booking.
- **Interviews:** times offered match the care provider's availability, always show a time zone, and past interviews lose their Join and Reschedule buttons.
- **All US time zones** are supported for visits and reminders.
- **Today's Booking** opens on the active visit.
- **Design and accessibility:** branded confirm boxes, pop-ups close with Escape, better phone layouts, clearer sign-in and 404 pages, per-page tab titles.
- **Settings:** changing the care address replaces the old one everywhere; emergency contacts are validated.

## Care provider experience

- A new care provider can sign up by text again (this had been broken since October).
- One text and a notification if a visit has started and they haven't clocked in.
- Forgetting to clock out no longer produces multi-day hours. They are asked for the real finish time.
- Stated start and finish times ("I finished at 1pm") are now used, not dropped.
- **Submitted hours can be edited** on the site until the family acts. The family sees the recorded times next to the new ones, and changed hours never auto-approve.
- Unsubmitted hours are reminded up to three times.
- New-job texts go only to care providers who can actually be booked and are within their travel distance.
- A text job search by town name shows every match and says which are out of range.
- Dashboard lists update immediately after applying or accepting.

## Admin

- Emergencies tab (and a fix for it showing a blank page).
- Private notes on care provider and family pages.
- A "no card needed" switch for test accounts. Only admins can set it, and visits on those accounts cannot be charged.

## Brand and domain

- **Names:** Cara/CareConnex became Evia before I started. Then Eviacares (28 November), Rosaly (4 December) and **RosalyCares** (10 December). The assistant is "Rosaly" (18 December).
- **Logo, favicon and app icons** replaced on 11 December.
- **Domain** is now **rosalycares.com** (18 December). Old eviacares.com links still work.
- **Email** still sends from the eviacares.com address until rosalycares.com is verified with the email provider.
- Internal code names still say Cara and Evia on purpose. Renaming them would risk live data.

## Engineering quality

- Automated tests grew; the last full run recorded 6,131 passing.
- Code style checks and type checks of the server code now run automatically.
- AI emergency tests must pass before the server can be released.
- Silent failures in money and booking code now report to error tracking.
- A living project log records each change and release.

## Week-by-week timeline

| Week of | Main work | Released |
|---|---|---|
| 2 Nov (from the 4th) | Urgent security and data fixes, emergency wording, sign-in retry | 5 Nov (site, database rules, server) |
| 9 Nov | Fix plan: safety, account deletion, blocking, time zones, UI fixes, quality tooling; text testing | 14 Nov (all of it), more fixes through 15 Nov |
| 16 Nov | Job search, booking, hours, cancellation; Stripe test mode | 16 to 20 Nov, in batches |
| 23 Nov | UI polish, visit questions answered from data, emergency rebuild, renamed Eviacares | 23 to 30 Nov merges; see note |
| 30 Nov | Visit notes on request only, time reading, renamed Rosaly, landing page | See note |
| 7 Dec | Admin emergencies, RosalyCares, logo, editable hours, admin notes, live Stripe, new prices | 11 and 12 Dec |
| 14 Dec | Stated times in hours, new domain, automatic first job, assistant named Rosaly, blog, test switch | 14 and 18 Dec |

**Note:** the log has no separate release entry for some late-November and early-December work. It is covered by the full releases of 11, 12 and 18 December.

---

# 8. Open items and decisions waiting on you

## Decide or act soon

- [ ] **Terms of Service overstate the background checks.** The page says all care providers get reference checks and credential verification through Checkr. The product does not collect references or certifications. Please confirm exactly what your Checkr package includes so the wording can be corrected.
- [ ] **Top up the OpenAI account.** It ran out of credits (seen 12 and 14 December), so everything ran on the backup model. The backup service from Google was also failing on payment. Status to confirm.
- [ ] **Verify rosalycares.com in Resend** (the email provider). Then switch the sender and alert addresses to support@rosalycares.com and redeploy. Check that this mailbox receives mail before switching.
- [ ] **Domain settings to confirm:** rosalycares.com allowed for phone sign-in (Firebase), for Google Maps, and for file uploads (storage settings).
- [ ] **First-text consent wording.** At your request the Terms, Privacy and STOP line was removed from the first reply to a new texter. STOP still works, but please confirm with whoever advises on texting rules, as carriers usually expect this notice.
- [ ] **Make one real payment** to prove live payment notifications from Stripe are accepted.
- [ ] **Before opening to the public:** hide the test care provider accounts, and have every care provider redo payout setup (old test-mode payout accounts do not work live). Also remove test phone numbers from the sign-in settings.

## Known issues

- [ ] **Admin "approve payout setup" button** marks a care provider ready without Stripe being set up, so their payout then fails.
- [ ] **Blog Manager in admin cannot save.** Only the five built-in articles show.
- [ ] **Blog articles** still contain unsourced price figures, older wording and an old membership price. Yours to edit.
- [ ] **Text delivery receipts are being rejected** (a second signing secret from the Linq messaging service is not set). Status to confirm.
- [ ] **Old server functions.** Seven functions from an earlier layout are still deployed. Deciding whether to delete them is open. Never deploy with the "force" option.
- [ ] **No DMARC email record** on either domain, which can hurt email delivery.
- [ ] **Time zones:** some screens and text replies may still assume California time. Status to confirm.
- [ ] **Hours edited after submitting** can only be done on the site, not by text.
- [ ] **Text replies can be slow** (30 to 90 seconds seen in testing), and Start and End visit can lag on the site. Keeping a server warm would help and costs money: your call.
- [ ] **iMessage users who send from an email address** cannot get an account. They are told to text from a phone number.

## Smaller follow-ups

- [ ] Families who had already finished identity, membership and care plan before 18 December did not get an automatic job post. Post it from their dashboard.
- [ ] A family membership on the old $29.95 price may still exist. Status to confirm, and decide whether to move it.
- [ ] Two care provider test accounts were left with active memberships on purpose.
- [ ] A visual design pass (consistent colours, buttons and layout) is still waiting on a screenshot review with you.
- [ ] Longer-term clean-up: split the very large data access file and tighten code typing.

## Found while writing this handoff

- [ ] **No refunds or chargeback handling.** Refunds are done by hand in Stripe, and the care provider's transfer has to be checked too.
- [ ] **Account deletion leaves data behind** (private background details, text history, assistant memory, visit history, Stripe customer). Check this against the privacy policy.
- [ ] **AI providers and privacy.** Care information can go to OpenAI, Google, Anthropic and Zep. Confirm the privacy terms cover all of them.
- [ ] **Quiet hours.** Shift, timesheet and unfinished-signup reminders ignore quiet hours and the daily cap. The weekly family cap is written but not connected.
- [ ] **Admin Overview trend figures** (+5%, +8%, -3%, +24%) are typed into the code. They are not real data.
- [ ] **Admin buttons that do nothing:** Filter and Export on Intake Leads. The coordinator screen has no menu item.
- [ ] **Public leftovers:** `public/checklist.html` is an internal checklist published on the site. `public/manifest.json` points to missing screenshots and a page that does not exist.
- [ ] **Out-of-date notes:** `README.md`, and parts of `CLAUDE.md` and `context/ui-context.md`. Trust the code first.
