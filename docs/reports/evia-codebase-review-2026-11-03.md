# Evia: Codebase Review & Improvement Plan

**Date:** November 3, 2026
**Scope:** The full Evia web app, its backend, and the tools used to build and release it.

## Summary

We went through Evia's entire codebase. Overall it is in good shape: we found no malicious code, no leaked passwords or keys, and the automated tests are set up safely.

We did find several things worth fixing. They fall into four priority levels:

| Priority | Meaning | Items |
|---|---|---|
| **P0: Urgent** | Security or data-privacy issues. Fix right away. | 3 |
| **P1: High** | Risks to stability, safety, or our ability to ship changes reliably. | 8 |
| **P2: Medium** | Design consistency, usability, and accessibility. | 8 |
| **P3: Low** | Clean-up and polish that makes future work faster and cheaper. | 6 |

Tick each box as an item is completed.

---

## P0: Urgent

- [ ] **Account-change requests can be viewed by anyone**
    - **The issue:** When a user changes their phone number or email, or asks to delete their account, the app stores a short-lived "request" record. Our database rules let anyone on the internet list all of these records, even without logging in.
    - **Why it matters:** These records can include email addresses, phone numbers and one-time verification codes. Someone could use them to view personal information or attempt to take over an account.
    - **How we'll fix it:** Change the rule so that only someone who already knows a specific request's secret ID can open that one request, and nobody can browse the full list. We'll add an automated test that confirms the list stays locked.

- [ ] **Families' job posts are visible to every logged-in user**
    - **The issue:** Any signed-in user can read every family's job posting, and those postings include the family's street address and ZIP code.
    - **Why it matters:** A family's home address is sensitive, especially when it is tied to an elderly or vulnerable person. It should only go to the people who need it.
    - **How we'll fix it:** Limit full job posts to the family who wrote them and to admins. Caregivers will see a public version that leaves out the exact address until a booking is confirmed.

- [ ] **Some backend code is not fully checked before release**
    - **The issue:** The automatic checks that run on every change verify the website's code, but they skip a key error check on the backend: the part that sends texts, takes payments and runs background checks.
    - **Why it matters:** A simple mistake in the backend could reach live users without being caught first. Those mistakes could affect payments or messages.
    - **How we'll fix it:** Add the missing backend check to the automatic checks, so a change with errors cannot be released.

---

## P1: High

- [ ] **Running the app on a developer's computer connects to live data by default**
    - **The issue:** Every setting points at the live (production) system. There is no built-in "practice mode" for developers.
    - **Why it matters:** A developer testing a feature could accidentally change real customer records, send real text messages, charge a real card, or order a real background check.
    - **How we'll fix it:** Set up a local "sandbox" that imitates the whole system on the developer's own computer with fake data, and make it the default. Nothing in it can reach real customers.

- [ ] **Maintenance scripts can change live data without a safety prompt**
    - **The issue:** About 30 one-off maintenance scripts can edit or delete live data, and several do it immediately with no confirmation step.
    - **Why it matters:** One wrong command could change or erase real customer records.
    - **How we'll fix it:** Every script that touches live data will require an explicit "yes, this is live" flag and will offer a preview mode first. Scripts that are no longer needed will be removed.

- [ ] **AI coding tools are pre-approved to publish to the live site**
    - **The issue:** A shared settings file lets AI coding assistants publish changes to the live system without asking a person first.
    - **Why it matters:** Changes could go live without anyone reviewing them.
    - **How we'll fix it:** Remove that file from the shared project so publishing to the live site always needs a person's approval.

- [ ] **Releasing to the live site is a single command with no safety checks**
    - **The issue:** One command builds the app and publishes it straight to the live site.
    - **Why it matters:** It is easy to publish something by accident or before it is ready.
    - **How we'll fix it:** Require an explicit choice of target ("test" or "live") and a confirmation step, and remove the old duplicate release script.

- [ ] **No consistent code-quality rules**
    - **The issue:** The project has no automatic style or quality checker, so every developer writes code in their own way.
    - **Why it matters:** Bugs slip through more often, new developers take longer to get productive, and code reviews take longer.
    - **How we'll fix it:** Add standard automatic checkers that run every time code is saved and on every change, and fix what they find, starting with the most important areas.

- [ ] **Errors are often silently ignored**
    - **The issue:** In over 100 places, when something fails (for example, loading a page section or saving data), the app quietly ignores the error. Our error-tracking service (Sentry) only hears about a small fraction of problems.
    - **Why it matters:** Users can hit a broken screen or a save that didn't work, and nobody on the team ever finds out.
    - **How we'll fix it:** Add one standard way of handling errors that tells the user something went wrong and reports it to our error-tracking dashboard.

- [ ] **Screens talk to the database directly**
    - **The issue:** Many screens read and write the database on their own instead of going through one shared layer. Some of this data is saved without being cleaned first.
    - **Why it matters:** Rules such as "always clean user input" are applied inconsistently, the same logic is copied in many places, and changes are harder and riskier.
    - **How we'll fix it:** Gradually move database access into one organized layer, grouped by area (caregivers, bookings, payments, admin). An automated check will stop new screens from bypassing it.

- [ ] **The app does extra work every time something changes**
    - **The issue:** One central piece of the app causes about 40 screens to redraw whenever a small notification pops up. It also loads some data twice, and loads a caregiver list that is never shown.
    - **Why it matters:** The app is slower than it needs to be, especially on older phones, and it makes extra database reads that add to running costs.
    - **How we'll fix it:** Split that piece into smaller parts so only the affected screens update, and remove the duplicate and unused data loading.

---

## P2: Medium (design, usability & accessibility)

- [ ] **One central theme for colors, fonts and styles**
    - **The issue:** Colors are typed directly into each screen. Over 9,000 color settings are scattered across the app, and only about a quarter use the official brand colors.
    - **Why it matters:** Changing a brand color today means editing hundreds of files, and some screens look slightly off-brand.
    - **How we'll fix it:** Create one theme file that defines every brand color, font, corner style and shadow, then update every screen to use it. Afterwards, changing a color in that one file updates the whole app. The first pass will look exactly the same as today; visual changes come only after you approve them.

- [ ] **The brand font isn't showing**
    - **The issue:** Because of a small setup error, the app downloads the brand font (Plus Jakarta Sans) but never uses it. It shows the device's default font instead. A third font is also loaded and never used.
    - **Why it matters:** The app doesn't look the way it was designed, and it loads files it doesn't need.
    - **How we'll fix it:** Correct the setting so the brand font appears everywhere, and remove the unused font.

- [ ] **A shared library of building blocks (buttons, forms, pop-ups)**
    - **The issue:** The app has a small set of shared buttons and inputs, but most screens build their own. There are about 980 hand-made buttons and about 40 separately built pop-up windows.
    - **Why it matters:** Buttons, forms and pop-ups look and behave slightly differently from screen to screen, and every fix has to be repeated in many places.
    - **How we'll fix it:** Build a complete set of shared building blocks (buttons, form fields, cards, pop-ups, status labels, loading placeholders, empty-page messages) and switch every screen over to them. We'll also add an internal preview page where they can all be reviewed at once.

- [ ] **Pop-up windows don't work well with keyboards or screen readers**
    - **The issue:** Pop-up windows can't be closed with the Escape key, keyboard focus can escape behind them, and screen readers don't announce them as pop-ups.
    - **Why it matters:** This makes the app hard to use for people with disabilities and for keyboard users. Accessibility is also a legal expectation for consumer health services.
    - **How we'll fix it:** One shared pop-up component, built to accessibility standards, used everywhere.

- [ ] **Browser-style "OK / Cancel" boxes**
    - **The issue:** In about 30 places, the app shows the browser's plain grey alert or confirmation box.
    - **Why it matters:** These boxes look dated and off-brand, and on some phones they can confuse users or be blocked.
    - **How we'll fix it:** Replace them with branded confirmation pop-ups and notification messages.

- [ ] **Buttons without labels for screen readers**
    - **The issue:** About 84 icon-only buttons (such as an "X" to close or an arrow for "next week") have no text description. About 33 clickable areas aren't real buttons.
    - **Why it matters:** Blind and low-vision users can't tell what these buttons do, and keyboard users can't reach some of them.
    - **How we'll fix it:** Add descriptions to every icon button, turn clickable areas into proper buttons, and add a check that prevents unlabeled buttons in future.

- [ ] **Inconsistent loading, empty and error screens**
    - **The issue:** Some screens show a spinning icon while loading, some show placeholder shapes, and some show nothing. When a list is empty or something fails, the message varies by screen or is missing.
    - **Why it matters:** Users can't always tell whether the app is working, has nothing to show, or is broken.
    - **How we'll fix it:** Use one standard set of loading placeholders, "nothing here yet" messages, and error messages with a "try again" option.

- [ ] **Dates, times and prices are shown inconsistently**
    - **The issue:** Each screen formats dates, times, money and phone numbers in its own way, with over 300 separate formatting snippets.
    - **Why it matters:** The same price or date can look different on two screens, which looks unpolished and can confuse families reviewing bills.
    - **How we'll fix it:** One shared set of formatting tools used by every screen.

---

## P3: Low (clean-up & maintainability)

- [ ] **Very large screen files**
    - **The issue:** 20 screens are each more than 800 lines of code, and the largest is about 2,800.
    - **Why it matters:** Large files are slow and risky to change, and that slows down new features.
    - **How we'll fix it:** Break the largest screens into smaller, focused pieces, a few at a time.

- [ ] **Two near-identical calendars**
    - **The issue:** The family calendar and the caregiver calendar are almost copies of each other.
    - **Why it matters:** Every calendar fix has to be made twice, and the two drift apart over time.
    - **How we'll fix it:** Merge them into one shared calendar that both sides use.

- [ ] **Leftover and unused code**
    - **The issue:** About 12 files, one large unused library, two large unused images (1.5 MB) and several old project files are no longer used.
    - **Why it matters:** They add clutter, confuse new developers and slow down installs.
    - **How we'll fix it:** Remove everything that is confirmed unused.

- [ ] **More automated tests for screens and key journeys**
    - **The issue:** The backend is well tested, but only a handful of the website's screens have automated tests, and the full sign-up and booking journeys aren't tested automatically.
    - **Why it matters:** Problems in key journeys (sign-up, booking, payment) may only be found by users.
    - **How we'll fix it:** Add automated tests for the most important screens, and end-to-end tests for sign-up, job posting, booking and payment, all running in the sandbox from P1.

- [ ] **Faster loading**
    - **The issue:** The app loads two versions of the same database toolkit, which makes the download heavier than it needs to be.
    - **Why it matters:** First load is slower, especially on mobile data.
    - **How we'll fix it:** Switch to the modern, lighter version of the toolkit, and add a size limit that warns us if the app gets too heavy.

- [ ] **Page titles and search previews**
    - **The issue:** Every page in the app has the same browser tab title and the same link preview.
    - **Why it matters:** This hurts search visibility and makes shared links and open tabs harder to tell apart.
    - **How we'll fix it:** Give each page its own title and description.

---

## How we'll roll this out

1. **P0 items first.** These are small, focused fixes and can ship within days.
2. **Safety and quality setup (P1).** Sandbox, safer releases, quality checks and error reporting.
3. **Theme and building blocks (P2).** Set up the central theme and shared components, then update screens area by area: website, sign-up, family dashboard, caregiver dashboard, admin. Each area will be compared screen by screen before and after, so nothing changes unexpectedly.
4. **Clean-up (P3)**, done alongside new feature work.

Each change is tested and reviewed before it reaches the live app.
