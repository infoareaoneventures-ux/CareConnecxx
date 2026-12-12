// Site-side mirror of the money constants in functions/src/billing/config.ts.
// The backend is the source of truth for what is CHARGED (integer cents,
// rounded once, minimum applied once — serviceFeeCentsFor in
// functions/src/billing/shiftBillingAmounts.ts). The site only ESTIMATES with
// these before approval (booking modal, caregiver profile) and labels the
// result on the Timesheets card; a functions test (serviceFee.test.ts) asserts
// these values equal the backend's so the two can never drift.
//
// Founder decision 2026-12-12 (was 9%): 14.99% service fee on each visit, $1 minimum, paid
// by the family on top of the caregiver's rate; caregivers keep 100% of their
// rate. Standard daily payouts are free to caregivers; the optional instant
// payout carries Stripe's fee (1%, $0.50 minimum), passed to the caregiver.

export const SERVICE_FEE_RATE = 0.1499;
export const SERVICE_FEE_MIN_CENTS = 100;
export const SERVICE_FEE_PERCENT_LABEL = '14.99%';

export const INSTANT_PAYOUT_FEE_RATE = 0.01;
export const INSTANT_PAYOUT_FEE_MIN_CENTS = 50;
export const INSTANT_PAYOUT_FEE_LABEL = "Stripe's 1% instant fee (min $0.50)";

// Membership prices as SHOWN on the site (landing page, membership pages). The
// charge itself is resolved server-side from Stripe price ids
// (functions/src/config/pricing.ts owns the canonical display amounts there);
// change these when a Stripe price changes — never hand-type a dollar amount
// in copy. Families: one monthly plan, cancel anytime. Caregivers: ONE flat
// annual membership (founder 2026-09-25) covering the background check (+ MVR
// when Transportation is offered).
export const CLIENT_MONTHLY_PRICE = 9.99;
export const CAREGIVER_ANNUAL_PRICE = 69.99;

/** Fee in cents for a visit whose caregiver total is `grossCents` (0 → 0). Same arithmetic as the backend. */
export function serviceFeeCents(grossCents: number): number {
  const g = Math.max(0, Math.round(Number(grossCents) || 0));
  if (g === 0) return 0;
  return Math.max(Math.round(g * SERVICE_FEE_RATE), SERVICE_FEE_MIN_CENTS);
}

/** Dollar helpers for display. */
export function serviceFeeDollars(grossDollars: number): number {
  return serviceFeeCents(Math.round((Number(grossDollars) || 0) * 100)) / 100;
}
export function totalChargedDollars(grossDollars: number): number {
  const g = Math.round((Number(grossDollars) || 0) * 100);
  return (g + serviceFeeCents(g)) / 100;
}
/** "$28.75" for a $25/hr caregiver rate — the per-hour figure billed to the family (no minimum applies per hour). */
export function billedHourlyRate(rate: number): number {
  return Math.round((Number(rate) || 0) * (1 + SERVICE_FEE_RATE) * 100) / 100;
}

/** Instant payout fee in cents on `amountCents` (0 → 0). Same arithmetic as the backend. */
export function instantPayoutFeeCents(amountCents: number): number {
  const a = Math.max(0, Math.round(Number(amountCents) || 0));
  if (a === 0) return 0;
  return Math.max(Math.round(a * INSTANT_PAYOUT_FEE_RATE), INSTANT_PAYOUT_FEE_MIN_CENTS);
}
export function instantPayoutFeeDollars(amountDollars: number): number {
  return instantPayoutFeeCents(Math.round((Number(amountDollars) || 0) * 100)) / 100;
}

export const fmtMoney = (n: number) => `$${(Number(n) || 0).toFixed(2)}`;

/** Receipt label: names the minimum only when it changed the number (a $1.00 fee on a $2.95 visit is not the percentage). */
export function serviceFeeLabel(grossDollars: number, feeDollars?: number): string {
  const g = Math.round((Number(grossDollars) || 0) * 100);
  const fee = feeDollars != null ? Math.round(feeDollars * 100) : serviceFeeCents(g);
  const floored = g > 0 && fee > Math.round(g * SERVICE_FEE_RATE);
  return floored ? `Service fee (${SERVICE_FEE_PERCENT_LABEL}, $${(SERVICE_FEE_MIN_CENTS / 100).toFixed(0)} minimum)` : `Service fee (${SERVICE_FEE_PERCENT_LABEL})`;
}
