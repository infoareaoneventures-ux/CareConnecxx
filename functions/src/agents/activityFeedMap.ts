// Policy for projecting audit events into the family-facing "Evia Activity"
// feed (Track C / U8). This module is PURE (no firebase-admin) so it can be
// unit-tested, and it is the single source of truth for three security
// guarantees the doc-review surfaced:
//
//  1. OPT-IN allow-list. `ACTIVITY_FEED_EVENTS` is typed `Record<AuditEventType,…>`,
//     so the functions build FAILS if a new audit event is added without an
//     explicit include/exclude decision. Unmapped/sensitive events never leak in.
//  2. NO data interpolation. Descriptions are STATIC per event type — they never
//     embed `data` (no names, message content, health details), so the feed
//     cannot carry PII no matter what the source event holds.
//  3. Owner resolution, not passthrough. `userId` on an audit event is NOT a
//     uniform Firebase Auth uid (it may be a phone, a caregiverId, 'system', or
//     empty). `ownerResolutionPlan` says how the trigger should resolve the
//     OWNING FAMILY's uid; the allow-list contains only family-side events, so a
//     resolved uid is always the family, never a caregiver.

import type { AuditEventType } from "../observability/auditLog";

/** A whitelisted, family-safe activity entry. No free-form/`data`-derived fields. */
export interface ActivityFeedEntry {
  ownerUid: string;
  eventType: AuditEventType;
  description: string;
  timestamp: string;
}

interface ActivityPolicy {
  /** Whether this event type is shown to families at all. */
  included: boolean;
  /** Static, PII-free description shown in the feed (only when included). */
  description?: string;
}

// Exhaustive policy map. `Record<AuditEventType, …>` forces every event type to
// appear — adding a new AuditEventType without a decision here breaks the build.
//
// INCLUDED = family-side actions Evia took on the family's behalf, with no
// sensitive content. EXCLUDED = sensitive (crisis/safety/health), caregiver-only,
// internal/system, failure-bookkeeping, and user-relayed actions (a user's own
// review/like/comment is not something "Evia did").
export const ACTIVITY_FEED_EVENTS: Record<AuditEventType, ActivityPolicy> = {
  // ── included: family-facing agent actions ───────────────────────────────
  message_sent:               { included: true,  description: "RosalyCares sent a message to your care team." },
  booking_created:            { included: true,  description: "RosalyCares booked a visit." },
  booking_cancelled:          { included: true,  description: "RosalyCares cancelled a visit." },
  caregiver_matched:          { included: true,  description: "RosalyCares matched you with a care provider." },
  interview_scheduled:        { included: true,  description: "RosalyCares scheduled an interview." },
  // interview_responded is logged keyed to the CAREGIVER (mcp/server.ts), not the
  // family — it can never resolve to the family owner, so it is excluded (like the
  // already-excluded caregiver-side interview_feedback_submitted). The projector's
  // family-only gate would skip it anyway; excluding here is clearer.
  interview_responded:        { included: false },
  appointment_rescheduled:    { included: true,  description: "RosalyCares rescheduled a visit." },
  recurring_schedule_updated: { included: true,  description: "RosalyCares updated your recurring schedule." },
  care_update_shared:         { included: true,  description: "RosalyCares shared a care update with your family." },
  care_plan_restored:         { included: true,  description: "RosalyCares restored a previous care plan version." },
  subscription_cancelled:     { included: true,  description: "RosalyCares cancelled your subscription." },
  subscription_reactivated:   { included: true,  description: "RosalyCares reactivated your subscription." },

  // ── excluded: sensitive / clinical ───────────────────────────────────────
  health_data_accessed:       { included: false },
  crisis_detected:            { included: false },
  safety_violation:           { included: false },

  // ── excluded: caregiver-only or caregiver-keyed ──────────────────────────
  caregiver_sent_message:     { included: false },
  caregiver_availability_updated: { included: false },
  instant_payout_requested:   { included: false },
  shift_hours_submitted:      { included: false },
  shift_hours_reviewed:       { included: false },
  job_application_submitted:  { included: false },
  job_application_responded:  { included: false },
  interview_feedback_submitted: { included: false },
  job_post_edited:            { included: false },
  job_post_cancelled:         { included: false },

  // ── excluded: internal / system / bookkeeping ────────────────────────────
  message_received:           { included: false },
  session_created:            { included: false },
  permissions_updated:        { included: false },
  profile_updated:            { included: false },
  senior_profile_updated:     { included: false },
  billing_portal_opened:      { included: false },
  email_change_requested:     { included: false },
  support_ticket_created:     { included: false },
  referral_invited:           { included: false },

  // ── excluded: user-relayed (the user's own action, not Evia's) ───────────
  // conversation_deleted: the family clearing their own Inbox view (mcp
  // delete_conversation, mirrors the website's "Delete conversation" menu
  // action) — their own housekeeping, not an action Evia took for them.
  conversation_deleted:       { included: false },
  review_submitted:           { included: false },
  care_journal_created:       { included: false },
  favorite_saved:             { included: false },
  favorite_removed:           { included: false },
  user_blocked:               { included: false },
  user_unblocked:             { included: false },
  user_reported:              { included: false },
  journal_liked:              { included: false },
  journal_unliked:            { included: false },
  journal_comment_added:      { included: false },
  journal_comment_deleted:    { included: false },
  review_edited:              { included: false },
  followup_cancelled:         { included: false },
  invoice_created:            { included: false },
  invoice_sent:               { included: false },
  invoice_approved:           { included: false },
  invoice_rejected:           { included: false },
  invoice_auto_approved:      { included: false },
  invoice_deleted:            { included: false },

  // ── excluded: codified 2026-07-21 (U0 typecheck-baseline repair) ──────────
  // These event types existed in (or were added to) AuditEventType without an
  // entry here; at runtime an unmapped event was already treated as excluded
  // (describeForFeed returned null), so every entry below preserves current
  // behavior exactly. Upgrading any of them to included is a product decision
  // that must add a static, PII-free description.
  care_journal_updated:               { included: false },
  caregiver_exception_reviewed:       { included: false },
  caregiver_document_reviewed:        { included: false },
  user_suspended:                     { included: false },
  user_restored:                      { included: false },
  support_ticket_responded:           { included: false },
  dispute_resolved:                   { included: false },
  invoice_exception_reviewed:         { included: false },
  agent_action_retry_attempted:       { included: false },
  linq_delivery_retry_attempted:      { included: false },
  pending_action_replay_attempted:    { included: false },
  pending_action_cancelled:           { included: false },
  recovery_owner_assigned:            { included: false },
  recovery_marked_complete:           { included: false },
  job_application_withdrawn:          { included: false },
  booking_request_responded:          { included: false },
  shift_started:                      { included: false },
  shift_completed:                    { included: false },
  shift_task_updated:                 { included: false },

  visit_note_added:                 { included: false },
  media_update_submitted:             { included: false },
  shift_hour_correction_responded:    { included: false },
  standard_payout_requested:          { included: false },
  senior_profile_archived:            { included: false },
  interview_cancelled:                { included: false },
  interview_rescheduled:              { included: false },
  interview_reschedule_accepted:      { included: false },
  interview_time_kept:                { included: false },
  memory_file_deleted:                { included: false },
  cash_payment_confirmed:             { included: false },
  memory_fact_corrected:              { included: false },
  memory_fact_forgotten:              { included: false },
  callout_backup_selected:            { included: false },
  callout_refund_requested:           { included: false },
  // A person's message to the team (or Evia's handoff note) — internal, never in the family feed.
  support_message_relayed:            { included: false },
  // withdraw_replacement_request (client) uses the same event type regardless
  // of which side calls it in principle, but is currently client-only —
  // excluded for consistency with its callout_backup_* siblings above.
  callout_backup_withdrawn:           { included: false },
  // Logged with userId set to whichever side (client's manage_booking or the
  // caregiver's manage_shift_reschedule) called it — same "can't resolve to
  // a single family owner" reason amendment_declined/accepted are excluded.
  shift_reschedule_proposed:          { included: false },
  shift_reschedule_accepted:          { included: false },
  shift_reschedule_cleared:           { included: false },
  referral_sent:                      { included: false },
  senior_profile_created:             { included: false },
  review_deleted:                     { included: false },
  care_journal_hidden:                { included: false },
  support_ticket_updated:             { included: false },
  match_feedback_logged:              { included: false },
  job_post_created:                   { included: false },
  shift_payment_retried:              { included: false },
  booking_payment_method_updated:     { included: false },
  journal_comment_edited:             { included: false },
  // Evia booking-pipeline parity (2026-08-30): family-initiated actions on
  // booking_requests/shifts/booking_amendments, mirroring the website's own
  // My Bookings / Calendar actions.
  booking_request_cancelled:          { included: true,  description: "RosalyCares cancelled your booking request." },
  shift_cancelled:                    { included: true,  description: "RosalyCares cancelled a visit." },
  booking_resent:                     { included: true,  description: "RosalyCares resent your booking request." },
  amendment_requested:                { included: true,  description: "RosalyCares requested a schedule change." },
  amendment_cancelled:                { included: true,  description: "RosalyCares cancelled your schedule change request." },
  // amendment_declined/accepted are logged keyed to the CAREGIVER (their
  // response to the family's request), so — like booking_request_responded —
  // they can never resolve to the family owner and are excluded.
  amendment_declined:                 { included: false },
  amendment_accepted:                 { included: false },
  interview_completed:                { included: true,  description: "RosalyCares marked an interview as completed." },
  // Admin assist (2026-10-22): the team's consent trail + sent links are for the admin audit tab, not the family feed;
  // user_notified is the notification itself, already shown to the person.
  admin_assist_requested:             { included: false },
  admin_assist_granted:               { included: false },
  admin_assist_declined:              { included: false },
  admin_assist_ended:                 { included: false },
  admin_assist_expired:               { included: false },
  admin_link_sent:                    { included: false },
  admin_acted:                        { included: false },
  admin_viewed:                       { included: false },
  name_mismatch_held:                 { included: false },
  name_decided:                       { included: false },
  human_mode_on:                      { included: false },
  human_mode_off:                     { included: false },
  team_text_sent:                     { included: false },
  user_notified:                      { included: false },
};

/** The static, PII-free description for an included event, or null if excluded. */
export function describeForFeed(eventType: AuditEventType): string | null {
  const policy = ACTIVITY_FEED_EVENTS[eventType];
  if (!policy || !policy.included) return null;
  return policy.description ?? null;
}

/** A phone-number-shaped string (E.164 or bare digits), not a Firebase uid. */
export function looksLikePhone(s: string | undefined | null): boolean {
  if (!s) return false;
  return /^\+?\d{7,15}$/.test(s.trim());
}

/**
 * How the trigger should resolve the OWNING FAMILY's Firebase Auth uid for an
 * audit event. Returns the phone to look up and/or a uid candidate to validate.
 * Because the allow-list contains only family-side events, a uid candidate here
 * is the family's uid — never a caregiver's.
 */
export function ownerResolutionPlan(
  event: { userId?: string; phone?: string }
): { phone?: string; uidCandidate?: string } {
  const plan: { phone?: string; uidCandidate?: string } = {};
  if (event.phone && looksLikePhone(event.phone)) plan.phone = event.phone.trim();
  if (looksLikePhone(event.userId)) {
    plan.phone = plan.phone ?? (event.userId as string).trim();
  } else if (event.userId && event.userId !== "system") {
    plan.uidCandidate = event.userId;
  }
  return plan;
}
