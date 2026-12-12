import * as functions from "firebase-functions/v1";
import { SERVICE_FEE_PERCENT_LABEL } from './billing/config';
import { careZoneOf, zoneSuffix } from "./utils/careTime";
import { getStripeSecretKey } from "./stripeConfig";
import * as admin from 'firebase-admin';
import Stripe from 'stripe';
import { isOfflinePaymentMethod } from './billing/paymentMethods';
import { TIMESHEET_AUTO_APPROVE_HOURS } from './config/slaConstants';
import { timesheetAutoApprovalEnabled } from './config/featureFlags';
import { bookedWindowMillis, createValidatedShiftHours, createValidatedShiftHoursFromShift, SUBMISSION_GRACE_MS, ValidatedShiftHoursError } from './billing/createValidatedShiftHours';
import { hoursEditedFromRecorded, recordedClockTimes, RecordedHours } from './billing/recordedHours';
import { autoApproveAtIso } from './config/slaConstants';
import { claimShiftPaymentOperation, shiftPaymentOperationKey, updateShiftPaymentOperation } from './billing/paymentOperation';
import { resolveShiftBillableAmount, sanitizeShiftLineItems, ShiftLineItem, serviceFeeCentsFor } from './billing/shiftBillingAmounts';
import { formatClockTime } from './utils/scheduledTime';
import { resetShiftPaymentForRetry } from './billing/shiftPaymentRetry';
import { fmtHours, fmtDay, resolveBillableOrHttpsError, pushNotification, notifyAdmins, reviewShiftHoursAs } from './billing/reviewShiftHours';
// One review path for the website's callable and Evia's review_shift_hours tool (2026-09-17).
export { notifyAdmins, reviewShiftHoursAs } from './billing/reviewShiftHours';

// Everything the family would see in the app reaches them over Evia's text as it
// happens (standing rule, 2026-09-17) — same wording as the in-app notification.
// Fail-soft: the in-app notification is already written when this runs.
async function textClient(clientId: string, message: string): Promise<void> {
  try {
    const { sendSMSToUser } = await import('./sms');
    await sendSMSToUser(clientId, message);
  } catch (err) {
    console.warn('shiftHours: client text failed (in-app notification still written)', err instanceof Error ? err.message : err);
  }
}

export { sanitizeShiftLineItems } from './billing/shiftBillingAmounts';

// Bell ⇄ text in lockstep for the caregiver (caregiver sweep C11, 2026-10-11):
// the text goes first (the same words as the Timesheets row); the bell is
// written only when it actually went. The family's pairs keep their order (the
// bell is the page the family would otherwise see the fact on).
async function tellCaregiver(caregiverId: string, type: string, title: string, bellBody: string, text: string, data: Record<string, unknown>): Promise<boolean> {
  if (!caregiverId) return false;
  let sent = false;
  try {
    const { sendSMSToUser } = await import('./sms');
    sent = (await sendSMSToUser(caregiverId, text)).success === true;
  } catch (err) {
    console.warn('shiftHours: caregiver text failed (no bell written)', err instanceof Error ? err.message : err);
  }
  if (!sent) return false;
  await pushNotification(caregiverId, type, title, bellBody, data).catch((err) => console.warn('shiftHours: caregiver bell failed', err instanceof Error ? err.message : err));
  return true;
}

const stripe = new Stripe(getStripeSecretKey(), {
  timeout: 10_000, // cap SDK calls (default 80s) so a slow Stripe response can't run a payment handler to the function deadline
});
const db = admin.firestore();

type ShiftHoursStatus =
  | 'pending_client_review'
  | 'correction_proposed'
  | 'caregiver_counter_proposed'
  | 'approved'
  | 'auto_approved'
  | 'disputed_admin_review'
  | 'charge_pending'
  | 'paid'
  | 'payment_failed';

const MAX_PAYMENT_ATTEMPTS = 5;
/**
 * Why a shift payment failed, for the words the family hears. 'payout' = the charge or the money movement to the care
 * provider failed on OUR side (no payout account yet, platform balance, a transfer error) — the family's card is not
 * the problem and must not be blamed; 'no_card' = nothing to charge; 'card' = the bank said no.
 */
export function classifyPaymentFailure(message: string): 'payout' | 'no_card' | 'card' {
  const m = String(message || '').toLowerCase();
  if (/transfer|destination|connected account|available funds|payouts?\b|stripe connect|account.*(not|isn't).*(enabled|set up|capabilit)/.test(m)) return 'payout';
  if (/no payment method|payment method|no card|no such customer|customer/.test(m)) return 'no_card';
  return 'card';
}

const PAYMENT_RETRY_DELAYS_MINUTES = [5, 30, 120, 360, 720];

// ---------- helpers ----------

async function requireAdmin(uid: string) {
  const userDoc = await db.collection('users').doc(uid).get();
  if (!userDoc.exists || userDoc.data()?.userType !== 'admin') {
    throw new functions.https.HttpsError('permission-denied', 'Admin access required');
  }
}

function nowIso() {
  return new Date().toISOString();
}

function nextPaymentAttemptAt(attempt: number, fromMs = Date.now()): string {
  const delayMinutes = PAYMENT_RETRY_DELAYS_MINUTES[
    Math.min(Math.max(attempt - 1, 0), PAYMENT_RETRY_DELAYS_MINUTES.length - 1)
  ];
  return new Date(fromMs + delayMinutes * 60 * 1000).toISOString();
}

// Whitelist + clamp caregiver/client-supplied line items. Every path that lets
// a user set line items and feeds them into a charged/paid amount MUST run this
// (submit, propose_correction, counter_propose) — otherwise negative or absurd
// `amount`s flow straight into grossPay and the Stripe transfer/charge.
export const submitShiftHours = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }
  // The modal's write lives in submitShiftHoursAs so Evia's Submit hours flow
  // (agents/caregiverTimesheets.ts) runs the very same function — one write path.
  // Admin assist (2026-10-22): an admin inside the care provider's open consent window submits AS them.
  const { resolveActingCallerUid, recordActedByCallable } = await import("./agents/adminAssist");
  const { uid, actingAdminUid } = await resolveActingCallerUid(context.auth.uid, data);
  const result = await submitShiftHoursAs(uid, data ?? {});
  if (actingAdminUid) {
    const shiftId = String((data ?? {}).shiftId ?? "");
    await recordActedByCallable({ uid, adminUid: actingAdminUid, kind: "hours_submitted", summary: "submitted your hours for a visit", sourcePath: `shifts/${shiftId}`, eventId: `hours_${shiftId}_${Date.now()}` })
      .catch((err) => console.warn("submitShiftHours: acted record failed", err instanceof Error ? err.message : err));
  }
  return result;
});

export interface SubmitShiftHoursInput { shiftId: string; startTime: string; endTime: string; lineItems?: any[] }
export async function submitShiftHoursAs(uid: string, data: Partial<SubmitShiftHoursInput>) {
  const { shiftId, startTime, endTime, lineItems: rawLineItems = [] } = data as SubmitShiftHoursInput;
  if (!shiftId || !startTime || !endTime) {
    throw new functions.https.HttpsError('invalid-argument', 'shiftId, startTime and endTime are required');
  }
  assertHoursNotInFuture(endTime);

  // Additional charges are allowed through now (Hamse, 2026-08-23) — they used
  // to be rejected outright here, discarding the base hours too. Server-side
  // validation mirrors the modal's own client-side checks (never trust
  // client-only validation for money data); sanitizeShiftLineItems then
  // produces the safe shape createValidatedShiftHours persists. Presence of
  // any line item forces requiresExplicitApproval (shiftBillingPolicy.ts) —
  // the client must explicitly approve, no 24h auto-approve fallback.
  if (Array.isArray(rawLineItems) && rawLineItems.length > 0) {
    const missingType = rawLineItems.find((li) => !li?.type);
    if (missingType) {
      throw new functions.https.HttpsError('invalid-argument', 'Please select a type for each additional charge');
    }
    const missingAmount = rawLineItems.find((li) => !(Number(li?.amount) > 0));
    if (missingAmount) {
      throw new functions.https.HttpsError('invalid-argument', 'Please enter an amount for each additional charge');
    }
    const missingCustomLabel = rawLineItems.find((li) => li?.type === 'custom' && !String(li?.label ?? '').trim());
    if (missingCustomLabel) {
      throw new functions.https.HttpsError('invalid-argument', 'Please enter a label for each Custom charge');
    }
  }
  const lineItems: ShiftLineItem[] = sanitizeShiftLineItems(rawLineItems);

  let appointmentId = shiftId;
  let useLegacyShiftPath = false;
  const appointmentSnap = await db.collection('appointments').doc(appointmentId).get();
  if (!appointmentSnap.exists) {
    const legacyShiftSnap = await db.collection('shifts').doc(shiftId).get();
    if (!legacyShiftSnap.exists) {
      throw new functions.https.HttpsError('not-found', 'Appointment not found');
    }
    const legacyShift = legacyShiftSnap.data()!;
    if (legacyShift.caregiverId !== uid) {
      throw new functions.https.HttpsError('permission-denied', 'Not your shift');
    }
    const linkedAppointmentId = typeof legacyShift.appointmentId === 'string' ? legacyShift.appointmentId : '';
    if (linkedAppointmentId) {
      // A real link exists (rare for this pipeline, but respect it if present)
      // — validate against the linked appointment as usual.
      appointmentId = linkedAppointmentId;
      const linkedSnap = await db.collection('appointments').doc(linkedAppointmentId).get();
      if (!linkedSnap.exists) {
        throw new functions.https.HttpsError('failed-precondition', 'The linked appointment could not be verified');
      }
    } else {
      // No appointments doc exists for this shift and never has — this is the
      // website's own booking_requests -> shiftGenerator.ts pipeline, which
      // has never written an appointmentId (restored capability, Hamse
      // 2026-08-24 — see createValidatedShiftHoursFromShift). Submit directly
      // off the shift doc's own fields instead of requiring a linked
      // appointment.
      useLegacyShiftPath = true;
    }
  }

  try {
    const result = useLegacyShiftPath
      ? await createValidatedShiftHoursFromShift({
          shiftId,
          actorUid: uid,
          submittedStartTime: startTime,
          submittedEndTime: endTime,
          source: 'web',
          lineItems,
        })
      : await createValidatedShiftHours({
          appointmentId,
          clockShiftId: appointmentId !== shiftId ? shiftId : undefined,
          actorUid: uid,
          submittedStartTime: startTime,
          submittedEndTime: endTime,
          source: 'web',
          lineItems,
        });
    return {
      success: true,
      shiftId,
      appointmentId,
      totalHours: result.totalHours,
      amountCents: result.grossPayCents,
      serviceFeeCents: serviceFeeCentsFor(result.grossPayCents),
      totalChargeCents: result.grossPayCents + serviceFeeCentsFor(result.grossPayCents),
      status: result.status,
      alreadyExisted: result.alreadyExisted,
    };
  } catch (error) {
    if (error instanceof ValidatedShiftHoursError) {
      const code = error.code === 'not_found'
        ? 'not-found'
        : error.code === 'forbidden'
          ? 'permission-denied'
          : error.code === 'conflict'
            ? 'already-exists'
          : error.code === 'outside_booked_window'
            ? 'invalid-argument'
            : 'failed-precondition';
      throw new functions.https.HttpsError(code, error.message);
    }
    throw error;
  }
}

// Hours are editable now (2026-12-10), so the end can't be later than "now" (a minute's slack for clock skew).
function assertHoursNotInFuture(endTime: string): void {
  const endMs = Date.parse(endTime);
  if (Number.isFinite(endMs) && endMs > Date.now() + 60_000) {
    throw new functions.https.HttpsError('invalid-argument', "Hours can't end in the future");
  }
}

/**
 * Care provider changes hours they already submitted (2026-12-10), while the family hasn't acted
 * on them yet (pending_client_review). The family's review starts over: new amounts, a fresh
 * approval text, and — when the hours differ from what the system recorded — no auto-approve.
 */
export const editSubmittedShiftHours = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }
  const { resolveActingCallerUid, recordActedByCallable } = await import("./agents/adminAssist");
  const { uid, actingAdminUid } = await resolveActingCallerUid(context.auth.uid, data);
  const result = await editSubmittedShiftHoursAs(uid, data ?? {});
  if (actingAdminUid) {
    const appointmentId = String((data ?? {}).appointmentId ?? "");
    await recordActedByCallable({ uid, adminUid: actingAdminUid, kind: "hours_edited", summary: "changed your submitted hours for a visit", sourcePath: `shifts/${appointmentId}`, eventId: `hours_edit_${appointmentId}_${Date.now()}` })
      .catch((err) => console.warn("editSubmittedShiftHours: acted record failed", err instanceof Error ? err.message : err));
  }
  return result;
});

export interface EditSubmittedShiftHoursInput { appointmentId: string; startTime: string; endTime: string }
export async function editSubmittedShiftHoursAs(uid: string, data: Partial<EditSubmittedShiftHoursInput>) {
  const { appointmentId, startTime, endTime } = data as EditSubmittedShiftHoursInput;
  if (!appointmentId || !startTime || !endTime || !Number.isFinite(Date.parse(startTime)) || !Number.isFinite(Date.parse(endTime))) {
    throw new functions.https.HttpsError('invalid-argument', 'appointmentId, startTime and endTime are required');
  }
  assertHoursNotInFuture(endTime);

  const ref = db.collection('shiftHours').doc(appointmentId);
  const outboxRef = db.collection('billingApprovalOutbox').doc(`${appointmentId}:approval-request:v1`);

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new functions.https.HttpsError('not-found', 'Timesheet not found');
    const sh = snap.data()!;
    if (sh.caregiverId !== uid) throw new functions.https.HttpsError('permission-denied', 'Not your timesheet');
    if (sh.status !== 'pending_client_review') {
      throw new functions.https.HttpsError('failed-precondition', 'The family has already responded to these hours, so they can no longer be changed here.');
    }
    const visitId = typeof sh.shiftId === 'string' && sh.shiftId ? sh.shiftId : appointmentId;
    const [shiftSnap, apptSnap] = await Promise.all([
      tx.get(db.collection('shifts').doc(visitId)),
      tx.get(db.collection('appointments').doc(appointmentId)),
    ]);
    const visit = (apptSnap.exists ? apptSnap.data() : null) ?? (shiftSnap.exists ? shiftSnap.data() : null) ?? {};

    const sameInterval = Date.parse(String(sh.submittedStartTime ?? '')) === Date.parse(startTime)
      && Date.parse(String(sh.submittedEndTime ?? '')) === Date.parse(endTime);
    if (sameInterval) return { changed: false as const, sh };

    // Timesheets from before 2026-12-10 carry no recorded times: read them from the visit.
    const recorded: RecordedHours | null = typeof sh.recordedStartTime === 'string' && typeof sh.recordedEndTime === 'string'
      ? { startIso: sh.recordedStartTime, endIso: sh.recordedEndTime, totalHours: Number(sh.recordedTotalHours ?? 0) }
      : recordedClockTimes(apptSnap.exists ? apptSnap.data() : null) ?? (shiftSnap.exists ? recordedClockTimes(shiftSnap.data()) : null);
    const hoursEdited = hoursEditedFromRecorded(recorded, startTime, endTime);

    const amount = resolveBillableOrHttpsError({
      startTime,
      endTime,
      bookedRateDollars: Number(sh.payRate),
      lineItems: sh.lineItems,
    });
    const bookedWindow = bookedWindowMillis(visit);
    const startMs = Date.parse(startTime);
    const endMs = Date.parse(endTime);
    const outsideScheduledWindow = !bookedWindow
      || startMs < bookedWindow.start - SUBMISSION_GRACE_MS
      || endMs > bookedWindow.end + SUBMISSION_GRACE_MS;
    const requiresExplicitApproval = amount.requiresExplicitApproval || outsideScheduledWindow || hoursEdited;
    const autoApproveAt = requiresExplicitApproval ? null : autoApproveAtIso();
    const now = nowIso();
    const hasHistory = Array.isArray(sh.correctionHistory) && sh.correctionHistory.length > 0;

    tx.update(ref, {
      submittedStartTime: startTime,
      submittedEndTime: endTime,
      submittedTotalHours: amount.totalHours,
      recordedStartTime: recorded?.startIso ?? null,
      recordedEndTime: recorded?.endIso ?? null,
      recordedTotalHours: recorded?.totalHours ?? null,
      hoursEdited,
      lineItems: amount.lineItems,
      lineItemsTotal: amount.lineItemsTotal,
      basePay: amount.basePay,
      grossPay: amount.grossPay,
      amountCents: amount.grossPayCents,
      serviceFeeCents: amount.serviceFeeCents,
      totalChargeCents: amount.totalChargeCents,
      requiresExplicitApproval,
      autoApproveAt,
      approvalNoticeState: 'pending',
      lastEditedAt: now,
      updatedAt: now,
      // The first edit also records what was originally submitted, so the history reads in order.
      correctionHistory: admin.firestore.FieldValue.arrayUnion(
        ...(hasHistory ? [] : [{
          by: 'caregiver',
          action: 'submitted',
          at: String(sh.submittedAt ?? now),
          startTime: sh.submittedStartTime ?? null,
          endTime: sh.submittedEndTime ?? null,
          hours: Number(sh.submittedTotalHours ?? 0),
          basePay: Number(sh.basePay ?? 0),
          lineItems: Array.isArray(sh.lineItems) ? sh.lineItems : [],
          lineItemsTotal: Number(sh.lineItemsTotal ?? 0),
          grossPay: Number(sh.grossPay ?? 0),
        }]),
        {
          by: 'caregiver',
          action: 'hours_edited',
          at: now,
          startTime,
          endTime,
          hours: amount.totalHours,
          basePay: amount.basePay,
          lineItems: amount.lineItems,
          lineItemsTotal: amount.lineItemsTotal,
          grossPay: amount.grossPay,
        },
      ),
    });

    // A changed timesheet is a fresh request to the family: overwrite the approval text, back to pending.
    tx.set(outboxRef, {
      operationKey: `${appointmentId}:approval-request:v1`,
      appointmentId,
      recipientUid: sh.clientId,
      templateVersion: 'shift-approval-v1',
      payloadSnapshot: {
        caregiverName: sh.caregiverName ?? 'Caregiver',
        date: visit.date ?? null,
        timeZone: careZoneOf(visit),
        totalHours: amount.totalHours,
        bookedRate: Number(sh.payRate),
        lineItems: amount.lineItems,
        grossPayCents: amount.grossPayCents,
        basePayCents: Math.round(amount.basePay * 100),
        lineItemsTotalCents: Math.round(amount.lineItemsTotal * 100),
        submittedStartTime: startTime,
        submittedEndTime: endTime,
        scheduledStartMs: bookedWindow?.start ?? null,
        scheduledEndMs: bookedWindow?.end ?? null,
        requiresExplicitApproval,
        outsideScheduledWindow,
        hoursEdited,
        recordedStartTime: recorded?.startIso ?? null,
        recordedEndTime: recorded?.endIso ?? null,
        resubmitted: true,
        autoApproveAt,
      },
      state: 'pending',
      attemptCount: 0,
      nextAttemptAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      providerMessageId: null,
      providerOperationId: null,
      providerStatus: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      lastErrorCode: null,
    });

    return { changed: true as const, sh, totalHours: amount.totalHours, grossPay: amount.grossPay, requiresExplicitApproval };
  });

  if (!outcome.changed) {
    return { success: true, changed: false, totalHours: Number(outcome.sh.submittedTotalHours ?? 0) };
  }
  // The family's bell; their text comes from the approval outbox above (the full receipt).
  await pushNotification(
    outcome.sh.clientId,
    'shift_hours_edited',
    'Care Provider changed their hours',
    `${outcome.sh.caregiverName ?? 'Your care provider'} changed the hours they submitted to ${fmtHours(outcome.totalHours)}. Please review them.`,
    { appointmentId },
  ).catch((err) => console.warn('editSubmittedShiftHours: family bell failed', err instanceof Error ? err.message : err));
  return { success: true, changed: true, totalHours: outcome.totalHours, grossPay: outcome.grossPay, requiresExplicitApproval: outcome.requiresExplicitApproval };
}

/**
 * Client approves, proposes a correction, accepts a counter-proposal, or escalates.
 */
export const reviewShiftHours = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }
  // The modal's four actions live in billing/reviewShiftHours.ts so Evia's
  // review_shift_hours tool runs the very same function (one write path).
  // Admin assist (2026-10-22): an admin inside the family's open consent window reviews AS them.
  const { resolveActingCallerUid, recordActedByCallable } = await import("./agents/adminAssist");
  const { uid, actingAdminUid } = await resolveActingCallerUid(context.auth.uid, data);
  const result = await reviewShiftHoursAs(uid, data ?? {});
  if (actingAdminUid) {
    const appointmentId = String((data ?? {}).appointmentId ?? "");
    await recordActedByCallable({ uid, adminUid: actingAdminUid, kind: "hours_reviewed", summary: "answered the hours review for a visit", sourcePath: `shifts/${appointmentId}`, eventId: `review_${appointmentId}_${Date.now()}` })
      .catch((err) => console.warn("reviewShiftHours: acted record failed", err instanceof Error ? err.message : err));
  }
  return result;
});

/**
 * Caregiver accepts the client's correction or sends a counter-proposal.
 */
export const respondToCorrection = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }
  // The Review-correction modal's two buttons live in respondToCorrectionAs so
  // Evia's REVIEW flow (agents/caregiverTimesheets.ts) runs the same function.
  // Admin assist (2026-10-22): an admin inside the care provider's open consent window answers AS them.
  const { resolveActingCallerUid, recordActedByCallable } = await import("./agents/adminAssist");
  const { uid, actingAdminUid } = await resolveActingCallerUid(context.auth.uid, data);
  const result = await respondToCorrectionAs(uid, data ?? {});
  if (actingAdminUid) {
    const appointmentId = String((data ?? {}).appointmentId ?? "");
    await recordActedByCallable({ uid, adminUid: actingAdminUid, kind: "correction_answered", summary: "answered the hours correction for a visit", sourcePath: `shifts/${appointmentId}`, eventId: `correction_${appointmentId}_${Date.now()}` })
      .catch((err) => console.warn("respondToCorrection: acted record failed", err instanceof Error ? err.message : err));
  }
  return result;
});

export interface RespondToCorrectionInput {
  appointmentId: string;
  action: 'accept' | 'counter_propose';
  counterStartTime?: string;
  counterEndTime?: string;
  counterNote?: string;
  counterLineItems?: any[];
}
export async function respondToCorrectionAs(uid: string, data: Partial<RespondToCorrectionInput>) {
  const { appointmentId, action, counterStartTime, counterEndTime, counterNote, counterLineItems: rawCounterLineItems } = data as RespondToCorrectionInput;
  if (!appointmentId || (action !== 'accept' && action !== 'counter_propose')) {
    throw new functions.https.HttpsError('invalid-argument', 'appointmentId and valid action (accept | counter_propose) required');
  }

  const ref = db.collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('not-found', 'Shift hours not found');
  }
  const shift = snap.data()!;

  if (shift.caregiverId !== uid) {
    throw new functions.https.HttpsError('permission-denied', 'Not your shift');
  }
  if (shift.status !== 'correction_proposed') {
    throw new functions.https.HttpsError('failed-precondition', 'Nothing to respond to');
  }

  const now = nowIso();

  if (action === 'accept') {
    const finalAmount = resolveBillableOrHttpsError({
      startTime: shift.proposedStartTime,
      endTime: shift.proposedEndTime,
      bookedRateDollars: Number(shift.payRate),
      lineItems: shift.proposedLineItems ?? shift.lineItems,
    });

    await ref.update({
      status: 'approved',
      finalStartTime: shift.proposedStartTime,
      finalEndTime: shift.proposedEndTime,
      finalTotalHours: finalAmount.totalHours,
      lineItems: finalAmount.lineItems,
      lineItemsTotal: finalAmount.lineItemsTotal,
      basePay: finalAmount.basePay,
      grossPay: finalAmount.grossPay,
      amountCents: finalAmount.grossPayCents,
      serviceFeeCents: finalAmount.serviceFeeCents,
      totalChargeCents: finalAmount.totalChargeCents,
      requiresExplicitApproval: finalAmount.requiresExplicitApproval,
      resolvedAt: now,
      resolvedBy: 'caregiver',
      updatedAt: now,
      correctionHistory: admin.firestore.FieldValue.arrayUnion({
        by: 'caregiver',
        action: 'accepted',
        at: now,
        startTime: shift.proposedStartTime,
        endTime: shift.proposedEndTime,
        hours: finalAmount.totalHours,
        lineItems: finalAmount.lineItems,
        lineItemsTotal: finalAmount.lineItemsTotal,
        basePay: finalAmount.basePay,
        grossPay: finalAmount.grossPay,
      }),
    });
    await pushNotification(
      shift.clientId,
      'shift_hours_approved',
      'Care Provider accepted correction',
      `${shift.caregiverName} accepted your proposed ${fmtHours(finalAmount.totalHours)}.`,
      { appointmentId }
    );
    // The family was promised a text as soon as the caregiver answers — a counter
    // and the 24h auto-accept already text them; an accept only left an in-app
    // notification (live-caught 2026-09-18). Same information as the card.
    await textClient(shift.clientId,
      `${shift.caregiverName ?? 'Your care provider'} accepted your correction: ${formatClockTime(Date.parse(shift.proposedStartTime), careZoneOf(shift))}–${formatClockTime(Date.parse(shift.proposedEndTime), careZoneOf(shift))}${zoneSuffix(shift, Date.parse(shift.proposedEndTime))} (${fmtHours(finalAmount.totalHours)}). $${finalAmount.grossPay.toFixed(2)} to ${shift.caregiverName ?? 'your care provider'}; $${(finalAmount.totalChargeCents / 100).toFixed(2)} goes on your card on file (incl. the $${(finalAmount.serviceFeeCents / 100).toFixed(2)} service fee).`);
    return { success: true };
  }

  // action === 'counter_propose'
  if (!counterStartTime || !counterEndTime) {
    throw new functions.https.HttpsError('invalid-argument', 'counterStartTime and counterEndTime are required for counter_propose');
  }
  const counter = resolveBillableOrHttpsError({
    startTime: counterStartTime,
    endTime: counterEndTime,
    bookedRateDollars: Number(shift.payRate),
    lineItems: rawCounterLineItems !== undefined ? rawCounterLineItems : shift.lineItems,
  });
  // Clamp/whitelist — a caregiver counter feeds counterGrossPay, which is
  // charged if the client accepts. Fall back to stored (already-sanitized)
  // items when none are sent.
  await ref.update({
    status: 'caregiver_counter_proposed' as ShiftHoursStatus,
    counterStartTime,
    counterEndTime,
    counterTotalHours: counter.totalHours,
    counterNote: counterNote || null,
    counterLineItems: counter.lineItems,
    counterLineItemsTotal: counter.lineItemsTotal,
    counterGrossPay: counter.grossPay,
    requiresExplicitApproval: counter.requiresExplicitApproval,
    updatedAt: now,
    correctionHistory: admin.firestore.FieldValue.arrayUnion({
      by: 'caregiver',
      action: 'counter_proposed',
      at: now,
      startTime: counterStartTime,
      endTime: counterEndTime,
      hours: counter.totalHours,
      basePay: counter.basePay,
      lineItems: counter.lineItems,
      lineItemsTotal: counter.lineItemsTotal,
      grossPay: counter.grossPay,
      note: counterNote || null,
    }),
  });

  await pushNotification(
    shift.clientId,
    'shift_hours_counter_proposed',
    'Care Provider sent a counter-proposal',
    `${shift.caregiverName} sent a counter-proposal of ${fmtHours(counter.totalHours)}${counter.lineItemsTotal !== (Number(shift.proposedLineItemsTotal ?? shift.lineItemsTotal) || 0) ? ` with additional charges of $${counter.lineItemsTotal.toFixed(2)}` : ''}. Review and accept or escalate.`,
    { appointmentId, counterTotalHours: counter.totalHours }
  );
  await textClient(shift.clientId, `${shift.caregiverName} sent a counter-proposal of ${fmtHours(counter.totalHours)} on their hours${counter.lineItemsTotal !== (Number(shift.proposedLineItemsTotal ?? shift.lineItemsTotal) || 0) ? ` with additional charges of $${counter.lineItemsTotal.toFixed(2)}` : ''}. Reply here to accept it, or ask me to escalate it to our team.`);

  return { success: true };
}

/**
 * Admin resolves a disputed shift.
 */
export const adminResolveShiftHours = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }
  await requireAdmin(context.auth.uid);

  const { appointmentId, finalStartTime, finalEndTime, note } = data;
  if (!appointmentId || !finalStartTime || !finalEndTime) {
    throw new functions.https.HttpsError('invalid-argument', 'appointmentId, finalStartTime, finalEndTime required');
  }

  const ref = db.collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('not-found', 'Shift hours not found');
  }
  const shift = snap.data()!;
  if (shift.status !== 'disputed_admin_review') {
    throw new functions.https.HttpsError('failed-precondition', 'Not in admin review');
  }

  const now = nowIso();

  const finalAmount = resolveBillableOrHttpsError({
    startTime: finalStartTime,
    endTime: finalEndTime,
    bookedRateDollars: Number(shift.payRate),
    lineItems: shift.lineItems,
  });
  await ref.update({
    status: 'approved',
    finalStartTime,
    finalEndTime,
    finalTotalHours: finalAmount.totalHours,
    basePay: finalAmount.basePay,
    lineItems: finalAmount.lineItems,
    lineItemsTotal: finalAmount.lineItemsTotal,
    grossPay: finalAmount.grossPay,
    amountCents: finalAmount.grossPayCents,
      serviceFeeCents: finalAmount.serviceFeeCents,
      totalChargeCents: finalAmount.totalChargeCents,
    requiresExplicitApproval: finalAmount.requiresExplicitApproval,
    resolvedAt: now,
    resolvedBy: 'admin',
    adminAssignedTo: context.auth.uid,
    adminResolutionNote: note || null,
    updatedAt: now,
    correctionHistory: admin.firestore.FieldValue.arrayUnion({
      by: 'admin',
      action: 'admin_resolved',
      at: now,
      startTime: finalStartTime,
      endTime: finalEndTime,
      hours: finalAmount.totalHours,
      lineItems: finalAmount.lineItems,
      lineItemsTotal: finalAmount.lineItemsTotal,
      basePay: finalAmount.basePay,
      grossPay: finalAmount.grossPay,
      note: note || null,
    }),
  });

  await tellCaregiver(shift.caregiverId, 'shift_hours_approved', 'Admin resolved your dispute', `Final: ${fmtHours(finalAmount.totalHours)}.`,
    `Our team resolved the dispute over your hours${fmtDay(shift.submittedStartTime, careZoneOf(shift)) ? ` for ${fmtDay(shift.submittedStartTime, careZoneOf(shift))}` : ''} with ${shift.clientName ?? 'the family'}. Final: ${fmtHours(finalAmount.totalHours)} — $${finalAmount.grossPay.toFixed(2)}. Payment is being processed.`,
    { appointmentId });
  await pushNotification(
    shift.clientId,
    'shift_hours_approved',
    'Our team resolved the dispute',
    `Final: ${fmtHours(finalAmount.totalHours)}.`,
    { appointmentId }
  );
  await textClient(shift.clientId,
    `our team resolved the dispute over ${shift.caregiverName || 'your care provider'}'s hours. Final: ${fmtHours(finalAmount.totalHours)}. The charge is on your Timesheets page.`);

  return { success: true };
});

/**
 * Retries a failed payment by resetting status to 'approved', re-triggering the payment flow.
 * Callable by the shift's own client or an admin.
 */
export const retryShiftPayment = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
  }

  const { appointmentId } = data;
  if (!appointmentId) {
    throw new functions.https.HttpsError('invalid-argument', 'appointmentId required');
  }

  const ref = db.collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('not-found', 'Shift hours not found');
  }
  const shift = snap.data()!;

  // Allow the shift's own client or an admin
  if (shift.clientId !== context.auth.uid) {
    await requireAdmin(context.auth.uid);
  }

  if (shift.status !== 'payment_failed') {
    throw new functions.https.HttpsError('failed-precondition', 'Not in payment_failed state');
  }

  // Reset to 'approved' — re-triggers the onShiftHoursApproved Firestore trigger
  await resetShiftPaymentForRetry({ appointmentId, shiftRef: ref, shift });
  return { success: true };
});

// ---------- scheduled ----------

/**
 * Auto-approve shifts the client hasn't touched within 24h.
 */
export const autoApproveShiftHours = functions.pubsub.schedule('every 1 hours').onRun(async () => {
  if (!timesheetAutoApprovalEnabled()) {
    console.info('[autoApproveShiftHours] disabled by TIMESHEET_AUTO_APPROVAL_ENABLED');
    return null;
  }

  const now = nowIso();
  const snap = await db.collection('shiftHours')
    .where('status', '==', 'pending_client_review')
    .where('autoApproveAt', '<=', now)
    .limit(200)
    .get();

  for (const doc of snap.docs) {
    if (doc.data().approvalNoticeState !== 'delivered' || doc.data().requiresExplicitApproval === true) {
      continue;
    }
    // Re-read INSIDE the write (caregiver sweep C9, 2026-10-11 — mirrors
    // billing/approvalNoticeDispatcher.ts): the query's snapshot is stale by the
    // time this row is reached; a family approval / correction or a caregiver
    // counter landing in the same window changes the status, and this write
    // used to overwrite it. Only a row STILL pending_client_review (and still
    // past its autoApproveAt, notice delivered, no explicit approval required)
    // is auto-approved; the amounts come from the fresh record.
    const applied = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      if (!fresh.exists) return null;
      const s = fresh.data()!;
      if (s.status !== 'pending_client_review' || s.approvalNoticeState !== 'delivered' || s.requiresExplicitApproval === true) return null;
      if (typeof s.autoApproveAt !== 'string' || s.autoApproveAt > now) return null;
      const autoBasePay        = Math.round(s.submittedTotalHours * s.payRate * 100) / 100;
      const autoLineItems      = Array.isArray(s.lineItems) ? s.lineItems : [];
      const autoLineItemsTotal = Math.round(autoLineItems.reduce((acc: number, li: any) => acc + (Number(li.amount) || 0), 0) * 100) / 100;
      const autoGrossPay       = s.grossPay ?? Math.round((autoBasePay + autoLineItemsTotal) * 100) / 100;
      tx.update(doc.ref, {
        status: 'auto_approved',
        finalStartTime: s.submittedStartTime,
        finalEndTime: s.submittedEndTime,
        finalTotalHours: s.submittedTotalHours,
        basePay: autoBasePay,
        lineItems: autoLineItems,
        lineItemsTotal: autoLineItemsTotal,
        grossPay: autoGrossPay,
        resolvedAt: now,
        resolvedBy: 'system_auto_approve',
        updatedAt: now,
      });
      return { shift: s, autoGrossPay };
    });
    if (!applied) { console.info(`[autoApproveShiftHours] ${doc.id} changed since the sweep read — left alone`); continue; }
    const { shift, autoGrossPay } = applied;

    await tellCaregiver(shift.caregiverId, 'shift_hours_auto_approved', 'Hours auto-approved', `Client did not respond in ${TIMESHEET_AUTO_APPROVE_HOURS}h; ${fmtHours(shift.submittedTotalHours)} auto-approved.`,
      `The ${TIMESHEET_AUTO_APPROVE_HOURS}-hour review window closed, so your ${fmtHours(shift.submittedTotalHours)} for ${shift.clientName ?? 'the family'} were auto-approved — $${Number(autoGrossPay).toFixed(2)}. Payment is being processed.`,
      { appointmentId: doc.id });
    await pushNotification(shift.clientId, 'shift_hours_auto_approved', 'Hours auto-approved', `The ${TIMESHEET_AUTO_APPROVE_HOURS}h review window closed; ${fmtHours(shift.submittedTotalHours)} auto-approved.`, { appointmentId: doc.id });
    await textClient(shift.clientId, `The ${TIMESHEET_AUTO_APPROVE_HOURS}-hour review window closed, so ${shift.caregiverName ?? 'your care provider'}'s ${fmtHours(shift.submittedTotalHours)} were auto-approved ($${Number(autoGrossPay).toFixed(2)} to them) and your card is being charged $${((Math.round(Number(autoGrossPay) * 100) + serviceFeeCentsFor(Math.round(Number(autoGrossPay) * 100))) / 100).toFixed(2)} (incl. the ${SERVICE_FEE_PERCENT_LABEL} service fee).`);
  }

  return null;
});

/**
 * Auto-accept client's proposed correction after 24h caregiver silence.
 */
export const autoAcceptCorrection = functions.pubsub.schedule('every 1 hours').onRun(async () => {
  const now = nowIso();
  const snap = await db.collection('shiftHours')
    .where('status', '==', 'correction_proposed')
    .where('correctionRespondByAt', '<=', now)
    .limit(200)
    .get();

  for (const doc of snap.docs) {
    // Re-read INSIDE the write (C9, mirrors billing/approvalNoticeDispatcher.ts):
    // a caregiver answer (accept / counter) or a family change landing in the
    // same window moves the row off correction_proposed; the sweep's snapshot
    // must never overwrite it. The fresh record decides and supplies the amounts.
    const decided = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      if (!fresh.exists) return null;
      const s = fresh.data()!;
      if (s.status !== 'correction_proposed') return null;
      if (typeof s.correctionRespondByAt !== 'string' || s.correctionRespondByAt > now) return null;
      let final: ReturnType<typeof resolveShiftBillableAmount> | null = null;
      let reason: string | null = null;
      try {
        final = resolveShiftBillableAmount({
          startTime: s.proposedStartTime,
          endTime: s.proposedEndTime,
          bookedRateDollars: Number(s.payRate),
          lineItems: s.proposedLineItems ?? s.lineItems,
        });
        if (final.requiresExplicitApproval || s.requiresExplicitApproval === true) {
          reason = 'Correction exceeds the automatic approval threshold';
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : 'Correction failed billing validation';
      }
      if (!final || reason) {
        tx.update(doc.ref, {
          status: 'disputed_admin_review',
          billingReviewReason: reason,
          updatedAt: now,
          correctionHistory: admin.firestore.FieldValue.arrayUnion({
            by: 'system',
            action: 'auto_accept_blocked',
            at: now,
            note: reason,
          }),
        });
        return { shift: s, autoFinal: null as ReturnType<typeof resolveShiftBillableAmount> | null, billingReviewReason: reason };
      }
      tx.update(doc.ref, {
        status: 'approved',
        finalStartTime: s.proposedStartTime,
        finalEndTime: s.proposedEndTime,
        finalTotalHours: final.totalHours,
        lineItems: final.lineItems,
        lineItemsTotal: final.lineItemsTotal,
        basePay: final.basePay,
        grossPay: final.grossPay,
        amountCents: final.grossPayCents,
        serviceFeeCents: final.serviceFeeCents,
        totalChargeCents: final.totalChargeCents,
        requiresExplicitApproval: false,
        resolvedAt: now,
        resolvedBy: 'system_auto_accept',
        updatedAt: now,
        correctionHistory: admin.firestore.FieldValue.arrayUnion({
          by: 'system',
          action: 'accepted',
          at: now,
          startTime: s.proposedStartTime,
          endTime: s.proposedEndTime,
          hours: final.totalHours,
          lineItems: final.lineItems,
          lineItemsTotal: final.lineItemsTotal,
          basePay: final.basePay,
          grossPay: final.grossPay,
        }),
      });
      return { shift: s, autoFinal: final, billingReviewReason: null as string | null };
    });
    if (!decided) { console.info(`[autoAcceptCorrection] ${doc.id} changed since the sweep read — left alone`); continue; }
    const { shift, autoFinal, billingReviewReason } = decided;

    if (!autoFinal || billingReviewReason) {
      await notifyAdmins(
        'shift_hours_billing_review',
        'Correction needs billing review',
        `Appointment ${doc.id} was blocked from auto-accept: ${billingReviewReason}.`,
        { appointmentId: doc.id, reason: billingReviewReason },
      );
      // Both Timesheets rows now read "Admin reviewing" — tell both sides (bell + text), 2026-10-01.
      {
        const day = fmtDay(shift.submittedStartTime, careZoneOf(shift));
        await tellCaregiver(shift.caregiverId, 'shift_hours_admin_review', "Correction needs our team's review", `${shift.clientName ?? 'The family'}'s correction on your hours${day ? ` for ${day}` : ''} needs our team's review before it can be finalized.`,
          `${shift.clientName ?? 'The family'}'s correction on your hours${day ? ` for ${day}` : ''} needs our team's review before it can be finalized. Nothing is paid until they decide; we'll text you the outcome.`,
          { appointmentId: doc.id });
        await pushNotification(shift.clientId, 'shift_hours_admin_review', "Correction needs our team's review", `Your correction on ${shift.caregiverName ?? 'your care provider'}'s hours${day ? ` for ${day}` : ''} needs our team's review before it can be finalized.`, { appointmentId: doc.id });
        await textClient(shift.clientId, `your correction on ${shift.caregiverName ?? 'your care provider'}'s hours${day ? ` for ${day}` : ''} needs our team's review before it can be finalized. We'll text you the outcome.`);
      }
      continue;
    }

    await tellCaregiver(shift.caregiverId, 'shift_hours_approved', 'Correction auto-accepted', `You did not respond in 24h; client's ${fmtHours(autoFinal.totalHours)} proposal was accepted.`,
      `You didn't respond to ${shift.clientName ?? 'the family'}'s correction in 24 hours, so their ${fmtHours(autoFinal.totalHours)} proposal is final — $${autoFinal.grossPay.toFixed(2)}.`,
      { appointmentId: doc.id });
    await pushNotification(shift.clientId, 'shift_hours_approved', 'Correction auto-accepted', `Care Provider did not respond; your proposed ${fmtHours(autoFinal.totalHours)} is final.`, { appointmentId: doc.id });
    await textClient(shift.clientId, `${shift.caregiverName ?? 'Your care provider'} didn't respond to your correction in 24 hours, so your proposed ${fmtHours(autoFinal.totalHours)} ($${autoFinal.grossPay.toFixed(2)} to them) is final and your card is being charged $${(autoFinal.totalChargeCents / 100).toFixed(2)} (incl. the $${(autoFinal.serviceFeeCents / 100).toFixed(2)} service fee).`);
  }

  return null;
});

/**
 * Retry failed payments up to MAX_PAYMENT_ATTEMPTS.
 */
export const retryFailedShiftPayments = functions.pubsub.schedule('every 6 hours').onRun(async () => {
  const now = nowIso();
  const snap = await db.collection('shiftHours')
    .where('status', '==', 'payment_failed')
    .where('nextPaymentAttemptAt', '<=', now)
    .orderBy('nextPaymentAttemptAt', 'asc')
    .limit(50)
    .get();

  for (const doc of snap.docs) {
    const shift = doc.data();
    if ((shift.paymentAttemptCount || 0) >= MAX_PAYMENT_ATTEMPTS) {
      continue;
    }
    await processShiftPayment(doc.id, shift);
  }

  return null;
});

/** Reconcile bounded pages of asynchronous charges when a webhook is missed. */
export const reconcileChargePendingShiftPayments = functions.pubsub
  .schedule('every 15 minutes')
  .onRun(async () => {
    const now = nowIso();
    const snap = await db.collection('shiftHours')
      .where('status', '==', 'charge_pending')
      .where('nextPaymentReconcileAt', '<=', now)
      .orderBy('nextPaymentReconcileAt', 'asc')
      .limit(50)
      .get();

    for (const doc of snap.docs) {
      const shift = doc.data();
      const paymentIntentId = shift.stripeChargeId as string | undefined;
      if (!paymentIntentId) {
        const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
        const retryAt = nextPaymentAttemptAt(Number(shift.paymentAttemptCount ?? 1));
        await doc.ref.update({
          status: 'payment_failed',
          stripeFailureReason: 'charge_pending_without_payment_intent',
          nextPaymentAttemptAt: retryAt,
          updatedAt: now,
        });
        await updateShiftPaymentOperation(shiftPaymentOperationKey(doc.id, generation), 'retry', {
          nextAttemptAt: retryAt,
          lastErrorCode: 'charge_pending_without_payment_intent',
        });
        continue;
      }

      try {
        const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
        const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
        const intentGeneration = Math.max(1, Number(intent.metadata?.paymentGeneration ?? 1));
        if (intentGeneration !== generation) {
          await doc.ref.update({
            status: 'requires_admin_review',
            autoApproveAt: null,
            stripeFailureReason: 'stale_payment_generation_on_reconcile',
            nextPaymentReconcileAt: null,
            updatedAt: now,
          });
          await updateShiftPaymentOperation(shiftPaymentOperationKey(doc.id, generation), 'requires_admin_review', {
            nextAttemptAt: null,
            lastErrorCode: 'stale_payment_generation_on_reconcile',
          });
        } else if (intent.status === 'succeeded') {
          await completeShiftPaymentAfterCharge(doc.id, intent.id, intentGeneration);
        } else if (isTerminalPaymentIntentStatus(intent.status)) {
          const retryAt = nextPaymentAttemptAt(Number(shift.paymentAttemptCount ?? 1));
          await doc.ref.update({
            status: 'payment_failed',
            stripeChargeStatus: intent.status,
            nextPaymentAttemptAt: retryAt,
            nextPaymentReconcileAt: null,
            updatedAt: now,
          });
          await updateShiftPaymentOperation(shiftPaymentOperationKey(doc.id, generation), 'retry', {
            nextAttemptAt: retryAt,
            providerOperationId: intent.id,
            lastErrorCode: `payment_intent_${intent.status}`,
          });
        } else {
          await doc.ref.update({
            stripeChargeStatus: intent.status,
            nextPaymentReconcileAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            updatedAt: now,
          });
        }
      } catch (error) {
        await doc.ref.update({
          nextPaymentReconcileAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          lastReconcileError: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
          updatedAt: now,
        });
      }
    }
    return null;
  });

// ---------- Firestore trigger ----------

/**
 * When a shift transitions to approved/auto_approved and is credit, run Stripe.
 */
export const onShiftHoursApproved = functions
  .firestore.document('shiftHours/{appointmentId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();

    const nowPayable = (after.status === 'approved' || after.status === 'auto_approved');
    const wasPayable = (before.status === 'approved' || before.status === 'auto_approved');
    if (!nowPayable || wasPayable) {
      return null;
    }
    // Re-approve guard: a shift that already has a transfer was already paid out.
    // Without this, an approved -> payment_failed -> re-approved cycle (before
    // is payment_failed, so wasPayable is false) would fire a second transfer.
    if (after.stripeTransferId) {
      return null;
    }

    await processShiftPayment(context.params.appointmentId, after);
    return null;
  });

// ---------- core Stripe flow ----------

// Resolve gross pay in cents. shiftHours docs come from three rails that
// historically disagreed on field names: in-app submitShiftHours writes
// `grossPay` (dollars); the Evia MCP tool and care-notes completion write
// `amountCents`. Fall back through the known shapes so every approved shift
// charges instead of dying on "grossPay not set".
function computeGrossCents(shift: any): number {
  const grossDollars =
    typeof shift.grossPay === 'number'   ? shift.grossPay
    : typeof shift.amountCents === 'number' ? shift.amountCents / 100
    : Number(shift.finalTotalHours ?? shift.submittedTotalHours ?? 0) *
      Number(shift.payRate ?? shift.hourlyRate ?? 0);
  const grossCents = Math.round(grossDollars * 100);
  // Number.isFinite guards against NaN/Infinity from malformed data: typeof NaN
  // is 'number' (so it passes the field-shape checks above) and NaN <= 0 is
  // false, so without this an invalid amount would slip through to Stripe.
  if (!Number.isFinite(grossDollars) || grossCents <= 0) {
    throw new Error('grossPay not set or invalid');
  }
  return grossCents;
}

function isTerminalPaymentIntentStatus(status: string | undefined): boolean {
  return status === 'canceled' || status === 'requires_payment_method';
}

/**
 * Create the Connect transfer to the caregiver, sync the appointment, mark the
 * shift paid, and notify. Called ONLY once the funding charge has actually
 * settled — synchronously in processShiftPayment, or later from the
 * payment_intent.succeeded webhook. Transfer creation is idempotency-keyed so
 * a double invocation never double-pays.
 */
export async function settleShiftTransfer(
  appointmentId: string,
  shift: any,
  grossCents: number,
  caregiverStripeAccountId: string,
  attempt: number,
): Promise<void> {
  const ref = db.collection('shiftHours').doc(appointmentId);
  const now = nowIso();
  const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));

  let transferId: string | undefined = shift.stripeTransferId;
  if (!transferId) {
    // A transfer Stripe already made for this timesheet (our Firestore write after it may have failed) is reused, never repeated.
    // Live 2026-11-17: the idempotency key used to be the same on every attempt, and Stripe replays the stored RESULT of a
    // key, errors included — so one "insufficient available funds" failure was replayed on every retry for 24 hours even after
    // the platform balance was topped up, and the care provider could never be paid. The existing-transfer lookup below is what
    // now guards against a double payout, so the key can change per attempt.
    try {
      const existing = await stripe.transfers.list({ transfer_group: appointmentId, destination: caregiverStripeAccountId, limit: 10 });
      const live = existing.data.find((t) => !t.reversed && t.metadata?.appointmentId === appointmentId);
      if (live) transferId = live.id;
    } catch { /* a failed lookup falls through to the keyed create below */ }
  }
  if (!transferId) {
    // Fund the payout FROM the family's charge. A charge's money is "pending" in Stripe for days, and a transfer that is not
    // tied to its charge is paid from the platform's AVAILABLE balance — so a timesheet approved today failed with
    // "insufficient available funds" until the charge settled (live-style failure seen again 2026-11-22). With
    // source_transaction the transfer is allowed against the pending charge. Falls back to the plain transfer if the charge
    // can't be looked up.
    let sourceCharge: string | undefined;
    try {
      const chargeRef = String(shift.stripeChargeId ?? '');
      if (chargeRef.startsWith('ch_')) sourceCharge = chargeRef;
      else if (chargeRef.startsWith('pi_')) {
        const pi = await stripe.paymentIntents.retrieve(chargeRef);
        sourceCharge = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
      }
    } catch { /* plain transfer below */ }
    const transfer = await stripe.transfers.create({
      amount: grossCents,
      currency: shift.currency || 'usd',
      destination: caregiverStripeAccountId,
      transfer_group: appointmentId,
      ...(sourceCharge ? { source_transaction: sourceCharge } : {}),
      metadata: { appointmentId, shiftHoursId: appointmentId },
    }, {
      // One key per attempt: Stripe replays a key's stored result (errors too), so a fixed key would repeat a transient
      // failure forever. Double payment is prevented by the existing-transfer lookup above and by the stored stripeTransferId.
      idempotencyKey: `shift-transfer-${appointmentId}-generation-${generation}-attempt-${attempt}`,
    });
    transferId = transfer.id;
  }

  // Sync the appointment's paymentStatus so the EarningsPanel and other
  // appointment-driven UIs reflect what really happened.
  const apptRef = db.collection('appointments').doc(appointmentId);
  const apptSnap = await apptRef.get();
  if (apptSnap.exists) {
    await apptRef.update({
      paymentStatus: 'pending',  // pending payout — money is in Connect balance, not yet to bank
      chargedAt: now,
      stripeChargeId: shift.stripeChargeId,
    });
  }

  await ref.update({
    status: 'paid',
    stripeChargeId: shift.stripeChargeId,
    stripeTransferId: transferId,
    stripeTransferGeneration: generation,
    stripeChargeStatus: 'succeeded',
    paymentAttemptCount: attempt,
    lastPaymentAttemptAt: now,
    updatedAt: now,
  });

  // The bell said "20.00 is on its way" — no "$" (C18).
  await tellCaregiver(shift.caregiverId, 'shift_hours_paid', 'Payment sent', `$${(grossCents / 100).toFixed(2)} is on its way.`,
    `$${(grossCents / 100).toFixed(2)} for your visit with ${shift.clientName ?? 'the family'} is on its way to your bank. It's marked Paid on your Timesheets.`,
    { appointmentId });
  // The family's Timesheets card flips to Paid on this write — tell them over
  // text too (client-notified-of-everything, founder 2026-09-23). Amount = what
  // the card was actually charged (stored at approval), not the caregiver gross.
  const chargedCents = Number(shift.totalChargeCents ?? (grossCents + serviceFeeCentsFor(grossCents)));
  await textClient(shift.clientId,
    `Your card was charged $${(chargedCents / 100).toFixed(2)} for ${shift.caregiverName ?? 'your care provider'}'s visit: $${(grossCents / 100).toFixed(2)} to them plus the service fee. It's marked Paid on your Timesheets page.`);
}

/**
 * Completion path for a charge that settled asynchronously — invoked by the
 * payment_intent.succeeded webhook. Idempotent: a shift already paid is a
 * no-op, and the transfer idempotency key guards a duplicate webhook delivery.
 */
export async function completeShiftPaymentAfterCharge(
  appointmentId: string,
  expectedPaymentIntentId?: string,
  expectedGeneration?: number,
): Promise<void> {
  const ref = db.collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const shift = snap.data()!;
  const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
  if (expectedGeneration != null && expectedGeneration !== generation) return;
  if (expectedPaymentIntentId && shift.stripeChargeId !== expectedPaymentIntentId) return;
  if (shift.status === 'paid' && shift.stripeTransferId) return; // already settled
  if (isOfflinePaymentMethod(shift.paymentMethod)) return;       // offline (cash/Venmo/Zelle) never transfers
  if (!shift.stripeChargeId) return;                             // no charge initiated

  const caregiverSnap = await db.collection('caregivers').doc(shift.caregiverId).get();
  const { getCaregiverPayoutFields } = await import('./caregiverPrivate');
  const payoutFields = await getCaregiverPayoutFields(shift.caregiverId, caregiverSnap.data() ?? null);
  const caregiverStripeAccountId = payoutFields.stripeAccountId as string | undefined;
  if (!caregiverStripeAccountId) return;

  const grossCents = computeGrossCents(shift);
  await settleShiftTransfer(appointmentId, shift, grossCents, caregiverStripeAccountId, (shift.paymentAttemptCount || 0));
  await updateShiftPaymentOperation(shiftPaymentOperationKey(appointmentId, generation), 'completed', {
    providerOperationId: shift.stripeChargeId,
  });
}

/**
 * Reverse a caregiver transfer when the funding charge later fails — the case
 * where the charge settled (transfer fired) but a subsequent
 * payment_intent.payment_failed means we paid from money we never collected.
 * Only acts when a transfer exists; idempotency-keyed against double-reversal.
 * Returns true when a reversal was issued.
 */
export async function reverseShiftTransfer(appointmentId: string, shift: any): Promise<boolean> {
  if (!shift.stripeTransferId) return false;
  const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
  await stripe.transfers.createReversal(shift.stripeTransferId, {
    metadata: { appointmentId, reason: 'charge_failed_after_payout' },
  }, {
    idempotencyKey: `shift-reversal-${appointmentId}-generation-${generation}`,
  });
  return true;
}

export async function processShiftPayment(appointmentId: string, inputShift: any): Promise<{ ok: boolean; error?: string }> {
  const ref = db.collection('shiftHours').doc(appointmentId);
  const claim = await claimShiftPaymentOperation(appointmentId, MAX_PAYMENT_ATTEMPTS);
  if (!claim) return { ok: true };
  const { shift, attempt, generation, operationKey } = claim;
  const now = nowIso();

  // Hard idempotency: never run the payment flow twice on a shift that's
  // already settled. The Stripe-side idempotencyKeys on charge/transfer below
  // are belt-and-suspenders — this short-circuits before we even hit Stripe.
  if (shift.status === 'paid' && shift.stripeChargeId && shift.stripeTransferId) {
    return { ok: true };
  }

  // Declared outside the try so the catch can record it on payment_failed —
  // a `let` scoped inside the try is invisible to the catch (ReferenceError).
  let paymentIntentId: string | undefined = shift.stripeChargeId;

  try {
    const caregiverSnap = await db.collection('caregivers').doc(shift.caregiverId).get();
    const { getCaregiverPayoutFields } = await import('./caregiverPrivate');
    const payoutFields = await getCaregiverPayoutFields(shift.caregiverId, caregiverSnap.data() ?? null);
    const caregiverStripeAccountId = payoutFields.stripeAccountId as string | undefined;
    if (!caregiverStripeAccountId) {
      throw new Error('Care Provider has no Stripe Connect account');
    }

    // ONE source of truth for the family's Stripe customer: customers/{clientId} —
    // the same record the Payment Method tab (v1-getPaymentMethodStatus /
    // getPaymentMethodStatusFor) and both checkout paths use. The old fallback
    // to users/{clientId}.stripeCustomerId let a family be charged while the
    // tab told them they had no card on file; removed 2026-09-17 (no live
    // clients predate the customers/{uid} write, so nothing to backfill).
    const stripeCustomerId = (await db.collection('customers').doc(shift.clientId).get()).data()?.stripeCustomerId;
    if (!stripeCustomerId) {
      throw new Error('Client has no Stripe customer');
    }

    // stripe.customers.retrieve returns Customer | DeletedCustomer. A deleted
    // customer has none of the billing fields, so guard explicitly before
    // reading invoice_settings rather than blind-casting to the live shape.
    const customer = await stripe.customers.retrieve(stripeCustomerId);
    if ((customer as Stripe.DeletedCustomer).deleted) {
      throw new Error('Client Stripe customer has been deleted');
    }
    const liveCustomer = customer as Stripe.Customer;
    const defaultPm = liveCustomer.invoice_settings?.default_payment_method
      || liveCustomer.default_source;
    if (!defaultPm) {
      throw new Error('Client has no default payment method');
    }

    const grossCents = computeGrossCents(shift);
    // The service fee — one calculation for the charge and every display (billing/shiftBillingAmounts.ts).
    const feeCents = serviceFeeCentsFor(grossCents);
    const totalChargeCents = grossCents + feeCents;
    // Recorded on the timesheet so the card, the texts and the Stripe dashboard all show the same three numbers.
    await ref.update({ serviceFeeCents: feeCents, totalChargeCents }).catch(() => {});

    // Charge the client, then capture whether it actually settled. An
    // off_session card charge usually returns 'succeeded' synchronously, but
    // some payment methods settle asynchronously ('processing'). We must NOT
    // pay the caregiver until the charge has truly settled — paying earlier
    // risks an un-recoverable payout if the charge later fails.
    let chargeStatus: string;
    if (paymentIntentId) {
      const existing = await stripe.paymentIntents.retrieve(paymentIntentId);
      chargeStatus = existing.status;
      if (isTerminalPaymentIntentStatus(chargeStatus)) {
        // Terminal (canceled / requires_payment_method): abandon this PI and
        // create a fresh one under the next attempt's key.
        paymentIntentId = undefined;
      }
    }

    if (!paymentIntentId) {
      const intent = await stripe.paymentIntents.create({
        amount: totalChargeCents,
        currency: shift.currency || 'usd',
        customer: stripeCustomerId,
        payment_method: typeof defaultPm === 'string' ? defaultPm : defaultPm.id,
        confirm: true,
        off_session: true,
        description: `RosalyCares shift ${appointmentId}`,
        metadata: { appointmentId, shiftHoursId: appointmentId, paymentGeneration: String(generation), grossCents: String(grossCents), serviceFeeCents: String(feeCents) },
      }, {
        // Key on (appointment, attempt) ALWAYS. `attempt` is derived from the
        // input snapshot's paymentAttemptCount, so:
        //  - re-firing the trigger on the same doc computes the SAME attempt →
        //    SAME key → Stripe dedupes → never a second charge for one shift;
        //  - a genuine retry (after a failure bumped paymentAttemptCount, or
        //    after replacing a terminal PI) computes a HIGHER attempt → new key
        //    → a fresh charge, as intended.
        // The previous base-vs-attempt branch could hand two concurrent
        // processors (trigger + scheduled retry sweep) DIFFERENT keys for the
        // same shift → two live PaymentIntents → the client charged twice.
        idempotencyKey: `shift-charge-${appointmentId}-generation-${generation}-attempt-${attempt}`,
      });
      paymentIntentId = intent.id;
      chargeStatus = intent.status;
    } else {
      // Retry path: a charge already exists — re-check whether it has settled
      // before deciding whether to pay out.
      const existing = await stripe.paymentIntents.retrieve(paymentIntentId);
      chargeStatus = existing.status;
    }

    if (chargeStatus !== 'succeeded') {
      // A charge that reached a TERMINAL failure state will never emit a
      // payment_intent.succeeded webhook, so it must not be parked in
      // charge_pending forever. 'canceled' is terminal; an off_session intent
      // that reverts to 'requires_payment_method' means the card was declined.
      // (The create path throws on decline and is handled by the catch below;
      // this guards the retrieve/retry path, where we read an already-failed
      // intent.) Throwing routes it through the payment_failed handling — and
      // retry/escalation — in the catch block.
      if (isTerminalPaymentIntentStatus(chargeStatus)) {
        throw new Error(`Charge ${paymentIntentId} is in terminal failure state '${chargeStatus}'`);
      }
      // Genuinely pending/processing (e.g. 'processing', 'requires_action').
      // Hold the payout in 'charge_pending'; the payment_intent.succeeded webhook
      // then calls completeShiftPaymentAfterCharge to create the transfer once the
      // money has actually moved. Retry jobs only act on 'payment_failed', so
      // they correctly leave a charge_pending shift alone (no double-charge).
      await ref.update({
        status: 'charge_pending',
        stripeChargeId: paymentIntentId,
        stripeChargeStatus: chargeStatus,
        paymentAttemptCount: attempt,
        paymentGeneration: generation,
        nextPaymentReconcileAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        lastPaymentAttemptAt: now,
        updatedAt: now,
      });
      await updateShiftPaymentOperation(operationKey, 'waiting_provider', {
        providerOperationId: paymentIntentId,
        nextAttemptAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
      return { ok: true };
    }

    // Charge settled synchronously — safe to pay the caregiver now.
    await settleShiftTransfer(
      appointmentId,
      { ...shift, stripeChargeId: paymentIntentId },
      grossCents,
      caregiverStripeAccountId,
      attempt,
    );
    await updateShiftPaymentOperation(operationKey, 'completed', { providerOperationId: paymentIntentId });

    return { ok: true };
  } catch (err: any) {
    const errorMessage = err?.message || 'Stripe error';
    const terminal = attempt >= MAX_PAYMENT_ATTEMPTS;
    const updates: any = {
      status: terminal ? 'requires_admin_review' : 'payment_failed',
      stripeFailureReason: errorMessage,
      paymentAttemptCount: attempt,
      paymentGeneration: generation,
      nextPaymentAttemptAt: terminal ? null : nextPaymentAttemptAt(attempt),
      lastPaymentAttemptAt: now,
      updatedAt: now,
    };
    if (paymentIntentId) updates.stripeChargeId = paymentIntentId;
    await ref.update(updates);
    await updateShiftPaymentOperation(
      operationKey,
      terminal ? 'requires_admin_review' : 'retry',
      {
        providerOperationId: paymentIntentId ?? null,
        nextAttemptAt: terminal ? null : updates.nextPaymentAttemptAt,
        lastErrorCode: errorMessage.slice(0, 100),
      },
    );

    // 2026-09-20 (live-caught: no card on file → "Payment Failed" on the card, but no
    // text until the 5th retry). The family hears on the FIRST failure, once; the
    // silent retries continue and the admin escalation below still fires at the end.
    if (attempt === 1 && !terminal && shift.clientId) {
      const failedGross = computeGrossCents(shift);
      const failedTotal = failedGross + serviceFeeCentsFor(failedGross);
      const cgFirst = String(shift.caregiverName ?? 'your care provider').split(' ')[0];
      const amount = `$${(failedTotal / 100).toFixed(2)}`;
      const cause = classifyPaymentFailure(errorMessage);
      if (cause === 'payout') {
        // The family's card is not the problem (live 2026-11-18: a missing payout account / platform balance was
        // reported as "the card was declined"). Nothing for them to do; the retry is automatic.
        await Promise.all([
          pushNotification(shift.clientId, 'shift_hours_payment_failed', 'Payment delayed', `The ${amount} payment for ${cgFirst}'s visit is delayed on our side. Your card is fine and you don't need to do anything — we'll retry automatically.`, { appointmentId }),
          textClient(shift.clientId, `The ${amount} payment for ${cgFirst}'s visit is delayed on our side. Your card is fine and you don't need to do anything. I'll retry it automatically and text you when it's done.`),
        ]).catch((err) => console.warn('first-failure notice failed (non-fatal)', err instanceof Error ? err.message : err));
      } else {
        const why = cause === 'no_card' ? "there's no card on file" : 'the card was declined';
        await Promise.all([
          pushNotification(shift.clientId, 'shift_hours_payment_failed', 'Payment failed', `The ${amount} charge for ${cgFirst}'s visit didn't go through — ${why}. Add or update your card under Payments › Payment Method and we'll retry.`, { appointmentId }),
          textClient(shift.clientId, `The ${amount} charge for ${cgFirst}'s visit didn't go through — ${why}. Say "update my card" and I'll send the link, or add one under Payments › Payment Method. I'll retry automatically once it's updated.`),
        ]).catch((err) => console.warn('first-failure notice failed (non-fatal)', err instanceof Error ? err.message : err));
      }
    }

    // The care provider hears too, once, on the first failure (they used to see only "Awaiting Payment" with no word
    // that the payment had failed, or that it is being handled). A payout-side problem is ours, not the family's.
    if (attempt === 1 && !terminal && shift.caregiverId) {
      const family = shift.clientName ?? 'the family';
      const day = fmtDay(shift.finalStartTime ?? shift.submittedStartTime, careZoneOf(shift));
      const visit = `your visit${day ? ` on ${day}` : ''} with ${family}`;
      const ours = classifyPaymentFailure(errorMessage) === 'payout';
      await tellCaregiver(shift.caregiverId, 'shift_hours_payment_failed',
        'Payment delayed',
        ours ? `The payment for ${visit} is delayed on our side. We'll retry automatically.` : `${family}'s payment for ${visit} didn't go through. We've told them and will retry.`,
        ours
          ? `The payment for ${visit} is delayed on our side, not because of anything you did. I'll retry it automatically and text you as soon as it's on its way.`
          : `${family}'s payment for ${visit} didn't go through. I've told them, and I'll retry automatically once it's fixed. You don't need to do anything.`,
        { appointmentId },
      ).catch((err) => console.warn('caregiver payment-failed notice failed (non-fatal)', err instanceof Error ? err.message : err));
    }

    if (attempt >= MAX_PAYMENT_ATTEMPTS) {
      await notifyAdmins(
        'shift_hours_payment_failed_escalated',
        'Shift payment failed after retries',
        `Appointment ${appointmentId}: ${errorMessage}`,
        { appointmentId, attempt }
      );
      const capCause = classifyPaymentFailure(errorMessage);
      await Promise.all([
        pushNotification(shift.clientId, 'shift_hours_payment_failed', 'Payment needs review', 'We could not complete this visit payment. RosalyCares support is reviewing it.', { appointmentId }),
        textClient(shift.clientId, capCause === 'payout'
          ? `We couldn't finish the payment for ${shift.caregiverName ?? 'your care provider'}'s visit, and it's on our side, not your card. Our team is on it and you don't need to do anything.`
          : `We couldn't complete the payment for ${shift.caregiverName ?? 'your care provider'}'s visit. Please check the card on file (say "update my card" and I'll send the link), then tell me to retry the payment.`),
        tellCaregiver(shift.caregiverId, 'shift_hours_payment_failed', 'Payment needs review', 'This visit payment could not be completed automatically. RosalyCares support is reviewing it.',
          `The payment for your visit${fmtDay(shift.finalStartTime ?? shift.submittedStartTime, careZoneOf(shift)) ? ` on ${fmtDay(shift.finalStartTime ?? shift.submittedStartTime, careZoneOf(shift))}` : ''} with ${shift.clientName ?? 'the family'} couldn't be completed automatically. Our team is reviewing it; we'll text you when it's resolved.`,
          { appointmentId }),
      ]);
    }

    return { ok: false, error: errorMessage };
  }
}

// confirmCashReceived (caregiver confirms receipt of an offline cash/Venmo/
// Zelle payment) was removed along with cash itself (Hamse, 2026-08-23) —
// every shift is now settled by Stripe, so there's nothing left to confirm.

/**
 * Approve shift hours on behalf of the client via iMessage reply.
 */
export async function approveShiftHoursForClient(appointmentId: string): Promise<void> {
  // The APPROVE keyword reply = the Timesheets modal's Approve button: the same
  // shared write (final times, billable amounts, correctionHistory, the
  // caregiver's notification) — not a separate Evia-only approval shape.
  const snap = await db.collection("shiftHours")
    .where("appointmentId", "==", appointmentId)
    .where("status", "==", "pending_client_review")
    .limit(1)
    .get();
  if (snap.empty) return;
  const doc = snap.docs[0];
  await reviewShiftHoursAs(String(doc.data().clientId ?? ""), { appointmentId: doc.id, action: "approve" });
}
