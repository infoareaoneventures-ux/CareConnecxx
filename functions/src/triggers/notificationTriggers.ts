import * as functions from 'firebase-functions/v1';
import * as admin from 'firebase-admin';
import { sendToPhone } from '../linq/client';
import { sendViaInteractionAgent } from '../agents/caraAgent';
import { formatDateForDisplay, formatHHMMForDisplay } from '../utils/scheduledTime';
import { recordVisitProgress, buildVisitCompletionText, buildFamilyUpdateText, queuedItems } from './familyVisitUpdates';
import { isFirstCompletedVisit, firstVisitReviewPromptLine, firstVisitReviewNotification, setReviewPromptAnchor } from '../agents/reviewPrompt';
import { writeUserNotification } from '../notifications/userNotification';

const db = admin.firestore();

type Bell = { type: string; title: string; body: string; data?: Record<string, any> };

// Bell ⇄ text in lockstep (caregiver sweep C11, 2026-10-11): every bell in this
// file is written through writeUserNotification (idempotent on the source doc +
// the trigger's eventId + recipient + transition) and ONLY after its text went —
// `tell` sends first and writes the bell on success. A text another sender owns
// (an Evia tool that already texted and stamped the doc, the Meet-link trigger)
// still earns the bell: the text did go, through that sender. A dropped text
// (no phone, opted out, blocked) writes no bell.
async function addNotification(
  userId: string,
  notification: Bell,
  key: { sourcePath: string; eventId?: string; transitionType?: string },
): Promise<boolean> {
  return writeUserNotification({
    sourcePath: key.sourcePath,
    eventId: key.eventId || `no-event:${Date.now()}`,
    recipientId: userId,
    transitionType: key.transitionType || notification.type,
    type: notification.type,
    title: notification.title,
    body: notification.body,
    ...(notification.data ? { data: notification.data } : {}),
  }).catch((err) => { console.error(`[notificationTriggers] bell (${notification.type}) failed for ${userId}:`, err); return false; });
}

async function tell(
  who: 'caregiver' | 'client',
  userId: string,
  bell: Bell,
  text: string | null,
  key: { sourcePath: string; eventId?: string; transitionType?: string },
  opts: { stamp?: Record<string, unknown>; textOwnedElsewhere?: boolean } = {},
): Promise<{ bell: boolean; text: boolean }> {
  if (!userId) return { bell: false, text: false };
  let sent = false;
  if (opts.textOwnedElsewhere || text === null) {
    sent = true; // the text goes (or went) through another sender — the bell still belongs beside it
    // …and so does the reply protocol: the parked decision / noticed-record
    // stamp describes the reply the OTHER sender's text asked for (the same
    // sentence on both paths), so it is written here even when the text is not
    // (2026-10-11: reschedule_interview's own proposal text left no park, so a
    // KEEP/CONFIRM reply went to the agent instead of the matcher).
    if (opts.stamp) {
      const snap = await db.collection(who === 'caregiver' ? 'caregivers' : 'users').doc(userId).get().catch(() => null);
      const phone = snap?.data()?.phone as string | undefined;
      if (phone) await stampSession(phone, opts.stamp);
    }
  } else {
    sent = who === 'caregiver' ? await textCaregiverSent(userId, text, opts.stamp) : await textClientSent(userId, text, opts.stamp);
  }
  if (!sent) return { bell: false, text: false };
  const wrote = await addNotification(userId, bell, key);
  return { bell: wrote, text: !(opts.textOwnedElsewhere || text === null) };
}

// Single source of truth for "tell the other party by text" on the
// booking_requests/shifts/booking_amendments pipeline (2026-08-30) — fires
// for a write from EITHER the website or Evia, since this is a plain
// Firestore trigger. Evia's own MCP tools deliberately do NOT also send this
// text themselves (see manage_booking / request_schedule_amendment) — doing
// it here instead of in every caller is what keeps a cancellation made
// through Evia from producing two texts for one event.
// sendViaInteractionAgent (Evia's own voice, DND/opt-out/supervisor-checked)
// with a plain sendToPhone fallback — matches onAppointmentUpdated's own
// send pattern for the legacy collection, rather than a raw unchecked text.
// urgency: 'immediate', canDrop: false — 2026-09-06 fix (second pass): every
// call site below is a one-time transactional business event (new applicant,
// booking request/decline, interview request/decline/cancel, caregiver
// arrived, …), never a "use your judgment" proactive check-in, so it must
// match the canDrop:false pattern every other must-always-deliver send in
// this codebase uses (see notifications/caregiverAccountEvents.ts,
// appointmentUpdated.ts). The first pass here (canDrop:true, still gated on
// shouldSend's judgment call) was itself the bug it was written to fix: a
// live test found a client-requested interview never reached the caregiver
// at all. Root cause was two-fold — canDrop:true still runs the message
// through shouldSend's "is now a good time?" gate even at 'immediate'
// urgency (only the daily cap is truly bypassed by urgency alone), AND
// sendViaInteractionAgent RESOLVES false (missing agent_sessions doc,
// opted-out, shouldSend said no, dedup) rather than rejecting for every one
// of those cases — so the `.catch(() => sendToPhone(...))` fallback below
// never ran for exactly the caregiver who most needs it: one who has never
// texted Evia yet, and so has no agent_sessions doc at all. Now checks
// session existence explicitly (mirrors caregiverAccountEvents.ts) so a
// session-less recipient reliably gets the plain sendToPhone text instead of
// being silently dropped by a resolved (not thrown) false.
// A notice about ONE record remembers that record on the session, so a bare
// "accept" / "yes confirm" reply resolves to it (2026-09-27 live: the model
// guessed an interview id — wrong interview on one side, NOT_FOUND on the other).
async function stampSession(phone: string, patch: Record<string, unknown> | undefined): Promise<void> {
  if (!patch) return;
  try { await db.collection('agent_sessions').doc(phone).set(patch, { merge: true }); } catch { /* best effort */ }
}
export const noticedInterview = (interviewId: string) => ({ lastNoticedInterviewId: interviewId, lastNoticedInterviewAt: new Date().toISOString() });
// Decision notices park the expected reply (agents/decisionNotices.ts).
import { parkedDecision, parkDecision } from '../agents/decisionNotices';
import { normalizeBookingRequest, requestCardLines, requestDetailsLines, amendmentCardLines } from '../agents/caregiverBookingRequests';

// The caregiver's Requests-tab card, whole, in the notice itself (founder,
// 2026-09-27: "why didn't I get the full details of the booking") — the tab
// shows the card the moment it appears; the text does too. No DETAILS step.
function bookingRequestText(id: string, doc: Record<string, unknown>, lead: string): string {
  const req = normalizeBookingRequest(id, doc);
  const lines = [...requestCardLines(req), ...(() => { const d = requestDetailsLines(req); return d.length ? ["", ...d] : []; })()];
  // A replacement request dies after 30 minutes (shiftGenerator.ts
  // expireStaleShiftReplacements) — the family is then free to ask someone
  // else, so the caregiver is told the clock up front (B6, 2026-10-11).
  const clock = doc.isShiftReplacement === true ? " Heads up, this one expires in 30 minutes." : "";
  return `${lead}\n\n${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n\nWant to accept it, or decline?${clock}`;
}

// Resolves true only when the text actually went (handed to the transport or to
// our durable queue, which delivers it and pages ops if it cannot) — the bell
// beside it is written on that answer (C11).
async function sendTransactionalText(phone: string, message: string, sourceAgent: string, stamp?: Record<string, unknown>): Promise<boolean> {
  const sessSnap = await db.collection('agent_sessions').doc(phone).get().catch(() => null);
  const went = (outcome: unknown) => outcome === 'sent' || outcome === 'queued';
  if (sessSnap?.exists) {
    await stampSession(phone, stamp);
    try {
      // These are the pages' own sentences (fixed strings): reviewed for a block, never rephrased (C12).
      return await sendViaInteractionAgent(phone, {
        content: message, urgency: 'immediate', sourceAgent, canDrop: false, fixedString: true,
      });
    } catch (err) {
      try { return went(await sendToPhone(phone, message)); } catch (err2) {
        console.error(`[notificationTriggers] ${sourceAgent} failed:`, err, err2);
        return false;
      }
    }
  }
  try { return went(await sendToPhone(phone, message)); } catch (err) {
    console.error(`[notificationTriggers] ${sourceAgent} failed (no agent session):`, err);
    return false;
  }
}

/** Text the caregiver; resolves whether it went (the lockstep answer). */
export async function textCaregiverSent(caregiverId: string, message: string, stamp?: Record<string, unknown>): Promise<boolean> {
  const snap = await db.collection('caregivers').doc(caregiverId).get().catch(() => null);
  const phone = snap?.data()?.phone as string | undefined;
  if (!phone) return false;
  return sendTransactionalText(phone, message, 'notification_trigger', stamp);
}

/** Text the family; resolves whether it went. */
export async function textClientSent(clientId: string, message: string, stamp?: Record<string, unknown>): Promise<boolean> {
  const snap = await db.collection('users').doc(clientId).get().catch(() => null);
  const phone = snap?.data()?.phone as string | undefined;
  if (!phone) return false;
  return sendTransactionalText(phone, message, 'notification_trigger', stamp);
}

// Fire-and-forget shape kept for the callers that pass these as a Sender
// (familyVisitUpdates, membershipLapse, flushFamilyVisitUpdates, index.ts).
export async function notifyCaregiverByText(caregiverId: string, message: string, stamp?: Record<string, unknown>): Promise<void> {
  await textCaregiverSent(caregiverId, message, stamp);
}

export async function notifyClientByText(clientId: string, message: string, stamp?: Record<string, unknown>): Promise<void> {
  await textClientSent(clientId, message, stamp);
}


// ── video_interviews ────────────────────────────────────────────────────────
// Handles: new request → caregiver, accept → client, decline → other party,
//          cancel → other party (based on cancelledBy / declinedBy field)
export const onVideoInterviewWrite = functions.firestore
  .document('video_interviews/{interviewId}')
  .onWrite(async (change, context) => {
    const before = change.before.exists ? change.before.data() : null;
    const after  = change.after.exists  ? change.after.data()  : null;
    if (!after) return;

    const statusBefore = before?.status;
    const statusAfter  = after.status;
    const iv = { sourcePath: `video_interviews/${context.params.interviewId}`, eventId: context.eventId as string | undefined };

    try {
      // New interview created → notify caregiver. Parse scheduledTime tz-aware
      // and render in PT — Z-form values rendered without a timeZone showed the
      // UTC clock (7-8h wrong) in the notification.
      if (!before && statusAfter === 'requested' && after.caregiverId) {
        const { parseScheduledTimeMs, formatInterviewTimeShort } = await import('../utils/scheduledTime');
        const { zoneForUser } = await import('../utils/personZone');
        // The care provider is told the time in THEIR OWN zone (2026-11-09, all U.S. zones).
        const displayTime = formatInterviewTimeShort(parseScheduledTimeMs(String(after.scheduledTime ?? '')), await zoneForUser(after.caregiverId));
        // The Interviews tab card, as one line: family, job, date + time, type,
        // and the family's note (2026-09-27 — the note used to be missing).
        const ivType = after.interviewType === 'in-person' ? 'In Person' : after.interviewType === 'phone' ? 'Phone' : 'Video';
        const forJob = after.jobTitle ? ` for "${after.jobTitle}"` : '';
        const note = typeof after.notes === 'string' && after.notes.trim() ? ` Note: "${after.notes.trim()}"` : '';
        const body = `${after.clientName || 'A family'} requested an interview with you${forJob} on ${displayTime} (${ivType}).${note}`;
        await tell('caregiver', after.caregiverId, {
          type: 'interview_request',
          title: 'New Interview Request',
          body,
          data: { interviewId: context.params.interviewId },
        }, `${body} Want to accept, decline, or propose a different time?`, iv, { stamp: {
          ...noticedInterview(context.params.interviewId),
          ...parkDecision(parkedDecision("interview_request", context.params.interviewId, `an interview request from ${after.clientName || 'a family'}`, "caregiver")),
        } });
        return;
      }

      // Rescheduled (proposed) — a NEW or CHANGED reschedulePendingTime.
      // 2026-09-09 (live-caught, second pass): this used to detect a
      // reschedule via a scheduledTime CHANGE — but that meant the write
      // itself changed the confirmed meeting time before the other party
      // ever agreed to it. The site now stores a proposal separately
      // (reschedulePendingTime) and leaves scheduledTime untouched until
      // explicitly accepted, so detect the proposal itself instead. Notify
      // whichever party did NOT make this proposal — rescheduledBy is
      // stamped by whichever side's UI wrote it (PostsPage.tsx /
      // JobBoard.tsx); the site's Reschedule/Propose new time actions are
      // the only writers of this field.
      if (
        after.reschedulePendingTime &&
        before?.reschedulePendingTime !== after.reschedulePendingTime
      ) {
        const { parseScheduledTimeMs, formatInterviewTimeShort } = await import('../utils/scheduledTime');
        // With the zone's name ("Mon, Nov 16, 1:00 AM PT"): the person reading it may be on another clock (2026-11-15).
        // Each reader sees the time in THEIR own zone (the proposal goes to the other party, not the proposer).
        const { zoneForUser: zoneOfReader } = await import('../utils/personZone');
        const pendingMs = parseScheduledTimeMs(String(after.reschedulePendingTime ?? ''));
        const displayTime = formatInterviewTimeShort(
          pendingMs,
          await zoneOfReader(after.rescheduledBy === 'caregiver' ? after.clientId : after.caregiverId),
        );
        if (after.rescheduledBy === 'caregiver' && after.clientId) {
          // reschedule_interview (mcp/server.ts) already texts this direction
          // itself and stamps rescheduledViaAgent — skip to avoid a double text.
          await tell('client', after.clientId, {
            type: 'interview_rescheduled',
            title: 'New Time Proposed',
            body: `${after.caregiverName || 'Your care provider'} proposed a new time: ${displayTime}. Please confirm.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.caregiverName || 'Your care provider'} proposed a new interview time: ${displayTime}. Want to confirm it, keep the current time, or suggest another?`,
          { ...iv, transitionType: `interview_proposed:${after.reschedulePendingTime}` },
          { textOwnedElsewhere: !!after.rescheduledViaAgent, stamp: { ...noticedInterview(context.params.interviewId),
            ...parkDecision(parkedDecision("interview_proposal", context.params.interviewId, `a new interview time ${after.caregiverName || 'your care provider'} proposed (${displayTime})`, "client", Date.now(), after.caregiverName || undefined)) } });
        } else if (after.caregiverId) {
          await tell('caregiver', after.caregiverId, {
            type: 'interview_rescheduled',
            title: 'New Time Proposed',
            body: `${after.clientName || 'The family'} proposed a new time: ${displayTime}. Please confirm.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.clientName || 'The family'} proposed a new interview time: ${displayTime}. Want to confirm it, keep the current time, or propose another?`,
          { ...iv, transitionType: `interview_proposed:${after.reschedulePendingTime}` },
          { textOwnedElsewhere: !!after.rescheduledViaAgent, stamp: { ...noticedInterview(context.params.interviewId),
            ...parkDecision(parkedDecision("interview_proposal", context.params.interviewId, `a new interview time ${after.clientName || 'the family'} proposed (${displayTime})`, "caregiver", Date.now(), after.clientName || undefined)) } });
        }
        return;
      }

      // Reschedule ACCEPTED — the pending proposal is gone and the real
      // scheduledTime actually moved: notify whoever originally proposed it
      // (before.rescheduledBy, since rescheduledBy is cleared on accept)
      // that their proposed time is now confirmed.
      if (
        before?.reschedulePendingTime &&
        !after.reschedulePendingTime &&
        after.scheduledTime &&
        before.scheduledTime !== after.scheduledTime
      ) {
        const { parseScheduledTimeMs, formatInterviewTimeShort } = await import('../utils/scheduledTime');
        const { zoneForUser } = await import('../utils/personZone');
        const scheduledMs = parseScheduledTimeMs(String(after.scheduledTime ?? ''));
        // Told in the RECIPIENT's zone: the care provider's confirmation in theirs, the family's in theirs (2026-11-09).
        const recipientIsCaregiver = before.rescheduledBy === 'caregiver';
        const displayTime = formatInterviewTimeShort(scheduledMs, await zoneForUser(recipientIsCaregiver ? after.caregiverId : after.clientId));
        // accept_interview_reschedule (mcp/server.ts) already texts this
        // direction itself and stamps acceptedRescheduleViaAgent — skip to
        // avoid a double text. rescheduledViaAgent itself is already
        // cleared by the accept write, so it can't be checked here.
        if (before.rescheduledBy === 'caregiver' && after.caregiverId) {
          await tell('caregiver', after.caregiverId, {
            type: 'interview_rescheduled',
            title: 'Time Confirmed',
            body: `${after.clientName || 'The family'} confirmed the new interview time: ${displayTime}.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.clientName || 'The family'} confirmed the new interview time: ${displayTime}.`,
          { ...iv, transitionType: `interview_time_confirmed:${after.scheduledTime}` }, { textOwnedElsewhere: !!after.acceptedRescheduleViaAgent });
        } else if (after.clientId) {
          await tell('client', after.clientId, {
            type: 'interview_rescheduled',
            title: 'Time Confirmed',
            body: `${after.caregiverName || 'Your care provider'} confirmed the new interview time: ${displayTime}.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.caregiverName || 'Your care provider'} confirmed the new interview time: ${displayTime}.`,
          { ...iv, transitionType: `interview_time_confirmed:${after.scheduledTime}` }, { textOwnedElsewhere: !!after.acceptedRescheduleViaAgent });
        }
        return;
      }

      // Proposal DECLINED (or withdrawn) — the pending time is gone but the
      // interview itself is unchanged (same status, same scheduledTime). That
      // is what separates it from an accept (above) and from a decline / cancel
      // / complete of the whole interview (the status branches below, which
      // clear the proposal as part of the terminal write). Tell whoever
      // proposed it that the original time stands — the shifts trigger has had
      // this branch since 2026-09; interviews had none (sweep B5, 2026-10-11).
      // The write that lands here is "Keep current time" — both Interviews
      // tabs (PostsPage.tsx / JobBoard.tsx handleKeepCurrentTime), Evia's KEEP
      // reply and the accept_interview_reschedule tool's action:"keep" all
      // write the same field set (agents/interviewProposal.ts): the proposal
      // cleared, status and scheduledTime untouched. None of them texts the
      // proposer itself — this is the one notice, bell + text, either direction.
      if (
        before?.reschedulePendingTime &&
        !after.reschedulePendingTime &&
        statusBefore === statusAfter &&
        before.scheduledTime === after.scheduledTime
      ) {
        const { parseScheduledTimeMs } = await import('../utils/scheduledTime');
        const keptMs = parseScheduledTimeMs(String(after.scheduledTime ?? ''));
        // The notice goes to whoever proposed the time: show it in their zone, with the zone's name.
        const { formatInterviewTimeShort: fmtKept } = await import('../utils/scheduledTime');
        const { zoneForUser: zoneOfProposer } = await import('../utils/personZone');
        const kept = Number.isFinite(keptMs) && keptMs > 0
          ? fmtKept(keptMs, await zoneOfProposer(before.rescheduledBy === 'caregiver' ? after.caregiverId : after.clientId))
          : '';
        const declinedKey = { ...iv, transitionType: `interview_time_declined:${before.reschedulePendingTime}` };
        if (before.rescheduledBy === 'caregiver' && after.caregiverId) {
          const line = `${after.clientName || 'The family'} isn't able to move the interview${kept ? ` — it's staying at ${kept}` : ''}.`;
          await tell('caregiver', after.caregiverId, {
            type: 'interview_rescheduled',
            title: 'Time Change Declined',
            body: line,
            data: { interviewId: context.params.interviewId },
          }, line, declinedKey);
        } else if (before.rescheduledBy === 'client' && after.clientId) {
          const line = `${after.caregiverName || 'Your care provider'} isn't able to move the interview${kept ? ` — it's staying at ${kept}` : ''}.`;
          await tell('client', after.clientId, {
            type: 'interview_rescheduled',
            title: 'Time Change Declined',
            body: line,
            data: { interviewId: context.params.interviewId },
          }, line, declinedKey);
        }
        return;
      }

      if (statusBefore === statusAfter) return;

      // Accepted → notify client
      if (statusAfter === 'accepted' && after.clientId) {
        // The family's ONE text for this event is the confirmed-time + Meet link
        // message from interviewLinkTrigger.ts (it fires on the same accept and
        // retries until delivered). Texting here too made it two or three.
        // The bell carries what the care provider's does (2026-11-11: it had neither the time nor what happens next):
        // the time in the FAMILY's own zone and that Evia texts the call link.
        const { parseScheduledTimeMs: parseMs, formatInterviewTimeShort: fmtShort } = await import('../utils/scheduledTime');
        const { zoneForUser: zoneOf } = await import('../utils/personZone');
        const whenMs = parseMs(String(after.scheduledTime ?? ''));
        const whenText = Number.isFinite(whenMs) ? ` for ${fmtShort(whenMs, await zoneOf(after.clientId))}` : '';
        await tell('client', after.clientId, {
          type: 'interview_accepted',
          title: 'Interview Accepted',
          body: `${after.caregiverName} accepted your interview request${whenText}. RosalyCares will text you the call link before it starts.`,
          data: { interviewId: context.params.interviewId },
        }, null, { ...iv, transitionType: 'interview_accepted' }, { textOwnedElsewhere: true });
      }

      // Declined — direction depends on who declined
      if (statusAfter === 'declined') {
        if (after.declinedBy === 'client' && after.caregiverId) {
          // Client marked "Not Selected" → notify caregiver.
          // "Not Selected" fires from both the website button and Evia's
          // submit_interview_feedback (fitLevel:'no') — neither path texts the
          // caregiver today, unlike the 'strong' path (which does), so a
          // caregiver waiting to hear back had nothing but a bell icon.
          // Found 2026-09-06, same gap class as the decline-direction fix above.
          await tell('caregiver', after.caregiverId, {
            type: 'hire_decision',
            title: 'Interview Update',
            body: `${after.clientName || 'A client'} has decided not to move forward at this time.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.clientName || 'The family'} has decided not to move forward at this time.`, { ...iv, transitionType: 'hire_decision' });
        } else if (after.clientId) {
          // Caregiver declined → notify client.
          // respond_to_interview_request (mcp/server.ts) already texts this
          // direction itself and stamps respondedViaAgent — skip to avoid a
          // double text. A website-button decline has nothing else telling
          // the client by phone, unlike accept (interviewLinkTrigger) and
          // cancel (below) — found 2026-09-06, this SMS never existed.
          await tell('client', after.clientId, {
            type: 'interview_declined',
            title: 'Interview Declined',
            body: `${after.caregiverName} is unable to make the scheduled interview.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.caregiverName || 'Your care provider'} isn't able to make the scheduled interview.`, { ...iv, transitionType: 'interview_declined' }, { textOwnedElsewhere: !!after.respondedViaAgent });
        }
      }

      // Cancelled — direction depends on who cancelled
      if (statusAfter === 'cancelled') {
        // cancel_interview (mcp/server.ts) already texts the other party itself
        // and stamps cancelledViaAgent — the bell still goes beside that text.
        if (after.cancelledBy === 'caregiver' && after.clientId) {
          await tell('client', after.clientId, {
            type: 'interview_cancelled',
            title: 'Interview Cancelled',
            body: `${after.caregiverName} cancelled the scheduled interview.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.caregiverName || 'Your care provider'} cancelled the scheduled interview.`, { ...iv, transitionType: 'interview_cancelled' }, { textOwnedElsewhere: !!after.cancelledViaAgent });
        } else if (after.caregiverId) {
          // Client cancelled (or unknown)
          await tell('caregiver', after.caregiverId, {
            type: 'interview_cancelled',
            title: 'Interview Cancelled',
            body: `${after.clientName || 'A client'} cancelled the scheduled interview.`,
            data: { interviewId: context.params.interviewId },
          }, `${after.clientName || 'A client'} cancelled the scheduled interview.`, { ...iv, transitionType: 'interview_cancelled' }, { textOwnedElsewhere: !!after.cancelledViaAgent });
        }
      }
    } catch (err) {
      console.error('[onVideoInterviewWrite] error:', err);
    }
  });

// ── job_applications ────────────────────────────────────────────────────────
// New application → notify client
export const onJobApplicationCreate = functions.firestore
  .document('job_applications/{applicationId}')
  .onCreate(async (snap, context) => {
    const data = snap.data();
    if (!data?.clientId) return;
    try {
      // The ONE text for this event (same words as the bell). The Apply flow
      // (agents/caregiverJobFlows.ts) deliberately does not send its own, and the second
      // LLM-worded trigger that used to fire on the same create was removed.
      // The applicant row's buttons as the reply words, parked so a one-word reply runs the page's own action
      // (decisionNotices.ts) — never the agent's guess, and never another prompt's interceptor (2026-10-07).
      const applicantName = String(data.caregiverName || 'A care provider');
      await tell('client', data.clientId, {
        type: 'job_application',
        title: 'New Applicant',
        body: `${data.caregiverName} applied to your post: "${data.jobTitle}".`,
        data: { applicationId: context.params.applicationId, jobId: data.jobId },
      }, `${applicantName} applied to your post "${data.jobTitle || 'your care request'}". Want to see their profile, set up an interview, or pass?`,
      { sourcePath: `job_applications/${context.params.applicationId}`, eventId: context.eventId as string | undefined, transitionType: 'job_application_created' },
      { stamp: parkDecision(parkedDecision("job_application", context.params.applicationId, `${applicantName}'s application to "${data.jobTitle || 'your post'}"`, "client", Date.now(), applicantName)) });
    } catch (err) {
      console.error('[onJobApplicationCreate] error:', err);
    }
  });

// Application outcome → notify the caregiver (founder, 2026-09-27: "we do the
// notification. no details though. something simple"). The family's Posts
// page writes `rejected` ("Applicant declined") and `accepted` (when they send
// a booking after the interview); the caregiver's My Applications tab flips
// the badge to "Declined by client" / "Accepted" but nothing told them —
// no bell, no text. One bell entry + one text per outcome, same words as the
// tab's badge, nothing more. A withdraw (the caregiver's own action) is silent.
export const onJobApplicationStatusChange = functions.firestore
  .document('job_applications/{applicationId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after  = change.after.data();
    if (!after?.caregiverId || before?.status === after.status) return;
    const title = after.jobTitle ? `"${after.jobTitle}"` : 'a job';
    let bell: { type: string; title: string; body: string } | null = null;
    if (after.status === 'accepted') {
      bell = { type: 'job_application_accepted', title: 'Application accepted', body: `Your application for ${title} was accepted.` };
    } else if (after.status === 'rejected') {
      bell = { type: 'job_application_declined', title: 'Application declined', body: `Your application for ${title} was declined by the family.` };
    }
    if (!bell) return;
    try {
      await tell('caregiver', after.caregiverId, { ...bell, data: { applicationId: context.params.applicationId, jobId: after.jobId } }, bell.body,
        { sourcePath: `job_applications/${context.params.applicationId}`, eventId: context.eventId as string | undefined, transitionType: bell.type });
    } catch (err) {
      console.error('[onJobApplicationStatusChange] error:', err);
    }
  });

// ── booking_requests ────────────────────────────────────────────────────────
// New request → notify caregiver
// Accepted → text client (in-app bell is written by onBookingAccepted in
//   shiftGenerator.ts; that trigger never texted, so a website-button accept
//   reached the family's phone nowhere — live-caught 2026-09-14)
// Declined → notify client
// Cancelled → notify caregiver
export const onBookingRequestWrite = functions.firestore
  .document('booking_requests/{bookingId}')
  .onWrite(async (change, context) => {
    const before = change.before.exists ? change.before.data() : null;
    const after  = change.after.exists  ? change.after.data()  : null;
    if (!after) return;

    const statusBefore = before?.status;
    const statusAfter  = after.status;
    const br = { sourcePath: `booking_requests/${context.params.bookingId}`, eventId: context.eventId as string | undefined };

    try {
      // New booking request created → notify caregiver
      if (!before && statusAfter === 'pending' && after.caregiverId) {
        const isResend = after.isResend === true;
        // agentTaskId only exists on legacy docs from the retired Evia-only
        // booking pipeline (removed 2026-09-17), which texted the caregiver its
        // own YES/NO offer. Every booking created now — website or Evia — is a
        // plain booking_requests doc and gets this one text. A legacy doc gets
        // no text — and so no bell either (bell ⇄ text, C11).
        if (after.agentTaskId) return;
        await tell('caregiver', after.caregiverId, {
          type: 'booking_request',
          title: isResend ? 'Booking Request Resent' : 'New Booking Request',
          body: `${after.clientName || 'A client'} ${isResend ? 'resent their' : 'sent you a'} booking request.`,
          data: { bookingId: context.params.bookingId },
        }, bookingRequestText(context.params.bookingId, after as Record<string, unknown>, `${after.clientName || 'A client'} ${isResend ? 'resent their' : 'sent you a'} booking request.`),
        { ...br, transitionType: 'booking_request_created' },
        { stamp: parkDecision(parkedDecision("booking_request", context.params.bookingId, `a booking request from ${after.clientName || 'a family'}`, "caregiver", Date.now(), after.clientName)) });
        return;
      }

      if (statusBefore === statusAfter) return;

      // Resent (declined/cancelled → pending again, isResend) → notify the
      // caregiver. 2026-09-16: the site's own Resend button (PostsPage.tsx)
      // updates the existing doc, so it never hit the "new doc" branch above
      // — the caregiver was never told. Same wording as a resent new doc.
      if (statusAfter === 'pending' && after.isResend === true && after.caregiverId) {
        if (after.agentTaskId) return; // legacy pipeline doc: no text, no bell
        await tell('caregiver', after.caregiverId, {
          type: 'booking_request',
          title: 'Booking Request Resent',
          body: `${after.clientName || 'A client'} resent their booking request.`,
          data: { bookingId: context.params.bookingId },
        }, bookingRequestText(context.params.bookingId, after as Record<string, unknown>, `${after.clientName || 'A client'} resent their booking request.`),
        { ...br, transitionType: 'booking_request_resent' },
        { stamp: parkDecision(parkedDecision("booking_request", context.params.bookingId, `a booking request from ${after.clientName || 'a family'}`, "caregiver", Date.now(), after.clientName)) });
        return;
      }

      // Accepted → text client. An Evia-negotiated booking (agentTaskId set)
      // was accepted through the retired shiftOffer.ts (removed 2026-09-28), which texted the family
      // "Great news — X accepted!" itself — only a website-button accept has
      // nothing else reaching the family's phone.
      if (statusAfter === 'accepted' && after.clientId && !after.agentTaskId) {
        await notifyClientByText(after.clientId,
          `${after.caregiverName || 'Your care provider'} accepted your booking request — the visits are on your My Bookings page.`);
      }

      // Declined → notify client. Same reasoning as above — an Evia-negotiated
      // decline (legacy agentTaskId) was texted by the retired shiftOffer.ts; no text, no bell.
      if (statusAfter === 'declined' && after.clientId && !after.agentTaskId) {
        await tell('client', after.clientId, {
          type: 'booking_declined',
          title: 'Booking Declined',
          body: `${after.caregiverName || 'Your care provider'} is unable to accept your booking request.`,
          data: { bookingId: context.params.bookingId },
        }, `${after.caregiverName || 'Your care provider'} isn't able to accept that booking request. Text me if you'd like me to find another care provider.`, { ...br, transitionType: 'booking_declined' });
      }

      // Cancelled → notify caregiver
      if (statusAfter === 'cancelled' && after.caregiverId) {
        const noun = statusBefore === 'accepted' ? 'booking' : 'booking request';
        await tell('caregiver', after.caregiverId, {
          type: 'booking_cancelled',
          title: 'Booking Cancelled',
          body: `${after.clientName || 'A client'} cancelled their ${noun}.`,
          data: { bookingId: context.params.bookingId },
        }, `${after.clientName || 'A client'} cancelled their ${noun}.${noun === 'booking' ? ' Every upcoming visit on it is cancelled too, so you can clear those times.' : ''} Sorry for the inconvenience.`, { ...br, transitionType: 'booking_cancelled' });
      }

      // Expired — a replacement request nobody answered in 30 minutes
      // (shiftGenerator.ts expireStaleShiftReplacements; B6, 2026-10-11). Until
      // now nothing told the caregiver, her parked ACCEPT stayed live for three
      // days, and the family only saw the Find replacement button come back.
      // Both sides get ONE factual sentence (bell ⇄ text), and the caregiver's
      // parked decision is taken down so a late ACCEPT gets "it expired", not a
      // write (agents/decisionNotices.ts expireParkedDecision).
      if (statusAfter === 'expired' && after.isShiftReplacement === true) {
        const sch = (after.schedule ?? {}) as { startDate?: string; dayShiftTimes?: Record<string, Array<{ start?: string; end?: string }>> };
        const block = Object.values(sch.dayShiftTimes ?? {}).flat()[0];
        const whenText = sch.startDate
          ? ` on ${formatDateForDisplay(sch.startDate)}${block?.start ? ` at ${formatHHMMForDisplay(block.start)}` : ''}`
          : '';
        const family = after.clientName || 'The family';
        if (after.caregiverId) {
          const line = `${family}'s replacement request for the visit${whenText} has expired — no reply came in time, so nothing was sent.`;
          // The park comes down whether or not the text goes — the record IS expired.
          try {
            const { resolveCaregiverPhone } = await import('../utils/caregiverPhone');
            const { expireParkedDecision } = await import('../agents/decisionNotices');
            const cgPhone = await resolveCaregiverPhone(after.caregiverId);
            if (cgPhone) await expireParkedDecision(cgPhone, context.params.bookingId, { kind: 'booking_request', line: `${family}'s replacement request has already expired, so nothing was sent.` });
          } catch (err) { console.error('[onBookingRequestWrite] expire park failed:', err); }
          await tell('caregiver', after.caregiverId, {
            type: 'booking_request_expired',
            title: 'Replacement Request Expired',
            body: line,
            data: { bookingId: context.params.bookingId },
          }, line, { ...br, transitionType: 'booking_request_expired' });
        }
        if (after.clientId) {
          const cg = after.caregiverName || 'The care provider';
          const line = `${cg} didn't respond to the replacement request${whenText} in time — find another replacement or skip that visit.`;
          await tell('client', after.clientId, {
            type: 'booking_request_expired',
            title: 'Replacement Request Expired',
            body: line,
            data: { bookingId: context.params.bookingId, shiftId: after.replacementForShiftId ?? null },
          }, line, { ...br, transitionType: 'booking_request_expired' });
        }
      }
    } catch (err) {
      console.error('[onBookingRequestWrite] error:', err);
    }
  });

// ── booking_amendments ──────────────────────────────────────────────────────
// New amendment → notify caregiver
// Accepted → notify client
// Declined → notify client
// Cancelled → notify caregiver
export const onBookingAmendmentWrite = functions.firestore
  .document('booking_amendments/{amendmentId}')
  .onWrite(async (change, context) => {
    const before = change.before.exists ? change.before.data() : null;
    const after  = change.after.exists  ? change.after.data()  : null;
    if (!after) return;

    const statusBefore = before?.status;
    const statusAfter  = after.status;
    const am = { sourcePath: `booking_amendments/${context.params.amendmentId}`, eventId: context.eventId as string | undefined };

    try {
      // New amendment created → notify caregiver
      if (!before && after.caregiverId) {
        const days = Object.keys(after.newDays || {}).join(', ');
        const isOneDay = !after.ongoing && after.startDate && after.endDate && after.startDate === after.endDate;
        // Single source of truth for this text — request_schedule_amendment
        // (mcp/server.ts) deliberately does not also send it, to avoid a
        // double text when a family requests this through Evia.
        // The tab's schedule-change card, whole, in the notice (same rule as booking requests).
        await tell('caregiver', after.caregiverId, {
          type: 'amendment_request',
          title: isOneDay ? 'Extra Visit Requested' : 'Schedule Change Requested',
          body: isOneDay
            ? `${after.clientName || 'Your client'} requested an extra visit on ${new Date(after.startDate + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}.`
            : `${after.clientName || 'Your client'} wants to add ${days} to your regular schedule.`,
          data: { amendmentId: context.params.amendmentId },
        }, `${isOneDay
            ? `${after.clientName || 'A family'} would like to add a visit on ${formatDateForDisplay(after.startDate)}.`
            : `${after.clientName || 'A family'} would like to add ${days} to your regular schedule.`}\n\n${
            amendmentCardLines({ ...(after as Record<string, unknown>), id: context.params.amendmentId } as Parameters<typeof amendmentCardLines>[0]).join("\n")
          }\n\nWant to accept it, or decline?`,
        { ...am, transitionType: 'amendment_request_created' },
        { stamp: parkDecision(parkedDecision("amendment", context.params.amendmentId, `a schedule change from ${after.clientName || 'a family'}`, "caregiver", Date.now(), after.clientName)) });
        return;
      }

      if (statusBefore === statusAfter) return;

      // Accepted → notify client
      if (statusAfter === 'accepted' && after.clientId) {
        const days = Object.keys(after.newDays || {}).join(', ');
        // A ONE-DAY request is an extra visit, not a change to the regular schedule (2026-11-11: the family was told
        // "add Thu to your regular schedule" though only that one visit was added).
        const oneDay = !after.ongoing && after.startDate && after.endDate && after.startDate === after.endDate;
        const dayLabel = oneDay ? new Date(`${after.startDate}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '';
        await tell('client', after.clientId, {
          type: 'amendment_accepted',
          title: oneDay ? 'Extra Visit Accepted' : 'Schedule Change Accepted',
          body: oneDay
            ? `${after.caregiverName} accepted your request for an extra visit on ${dayLabel}.`
            : `${after.caregiverName} accepted your request to add ${days} to your regular schedule.`,
          data: { amendmentId: context.params.amendmentId },
        }, oneDay
          ? `${after.caregiverName || 'Your care provider'} accepted your request for an extra visit on ${dayLabel}.`
          : `${after.caregiverName || 'Your care provider'} accepted your request to add ${days} to the schedule.`, { ...am, transitionType: 'amendment_accepted' });
      }

      // Declined → notify client
      if (statusAfter === 'declined' && after.clientId) {
        await tell('client', after.clientId, {
          type: 'amendment_declined',
          title: 'Schedule Change Declined',
          body: `${after.caregiverName || 'Your care provider'} is unable to accept your schedule change request.`,
          data: { amendmentId: context.params.amendmentId },
        }, `${after.caregiverName || 'Your care provider'} isn't able to accept that schedule change request.`, { ...am, transitionType: 'amendment_declined' });
      }

      // Cancelled (the family withdrew it) → notify caregiver — ONE sentence for
      // the bell and the text (C18: they used to differ).
      if (statusAfter === 'cancelled' && after.caregiverId) {
        const withdrawn = `${after.clientName || 'A client'} withdrew their schedule change request — no need to respond.`;
        await tell('caregiver', after.caregiverId, {
          type: 'amendment_cancelled',
          title: 'Change Request Withdrawn',
          body: withdrawn,
          data: { amendmentId: context.params.amendmentId },
        }, withdrawn, { ...am, transitionType: 'amendment_cancelled' });
      }
    } catch (err) {
      console.error('[onBookingAmendmentWrite] error:', err);
    }
  });

// ── shifts ──────────────────────────────────────────────────────────────────
// in-progress → notify client (caregiver started shift)
// completed   → notify client (caregiver ended shift)
// cancelled by client → notify caregiver (individual shift only;
//   bulk booking cancellations handled by onBookingRequestWrite)
// MERGED handler (bug-audit §7.1): this is the SINGLE onShiftStatusChanged for
// shifts/{shiftId} onUpdate. It previously collided with an identically-named
// export in shiftStatusTrigger.ts — index.ts re-exported that one explicitly, so
// ES-module rules dropped THIS one and in-app shift notifications never deployed.
// Both concerns now live here: (1) in-app shift_started/_completed/_cancelled
// notifications, and (2) marking a booking_requests doc completed once its last
// scheduled shift reaches a terminal state. Each concern has its own try/catch so
// one failing never suppresses the other.
export const onShiftStatusChanged = functions.firestore
  .document('shifts/{shiftId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after  = change.after.data();

    const shiftId = context.params.shiftId;
    const sh = { sourcePath: `shifts/${shiftId}`, eventId: context.eventId as string | undefined };

    // In-progress activity — tasks checked off / visit notes added on the
    // caregiver's pages — reaches the family as ONE grouped text per burst
    // (familyVisitUpdates.ts). Status is unchanged on these writes, so this
    // must run before the statusBefore === statusAfter return below.
    if (before?.status === 'in-progress' && after.status === 'in-progress') {
      const handled = await recordVisitProgress(change.after.ref, before, after, notifyClientByText);
      if (handled) return;
    }

    // Rescheduled (proposed) — a NEW or CHANGED reschedulePendingDate, same
    // pattern as video_interviews' reschedulePendingTime (see
    // notificationTriggers.ts's onVideoInterviewWrite): the real date/
    // startTime/endTime never change on this write, so status is untouched
    // and would otherwise be swallowed by the statusBefore===statusAfter
    // check below — these two branches must run before that return.
    if (
      after.reschedulePendingDate &&
      (before?.reschedulePendingDate !== after.reschedulePendingDate ||
       before?.reschedulePendingStartTime !== after.reschedulePendingStartTime ||
       before?.reschedulePendingEndTime !== after.reschedulePendingEndTime)
    ) {
      const displayTime = new Date(after.reschedulePendingDate + 'T12:00:00').toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric',
      }) + `, ${formatHHMMForDisplay(after.reschedulePendingStartTime)}${after.reschedulePendingEndTime ? `–${formatHHMMForDisplay(after.reschedulePendingEndTime)}` : ''}`;
      const proposedKey = { ...sh, transitionType: `shift_proposed:${after.reschedulePendingDate}:${after.reschedulePendingStartTime ?? ''}` };
      if (after.rescheduledBy === 'caregiver' && after.clientId) {
        await tell('client', after.clientId, {
          type: 'shift_rescheduled',
          title: 'New Time Proposed',
          body: `${after.caregiverName || 'Your care provider'} proposed moving this visit to ${displayTime}. Please confirm.`,
          data: { shiftId },
        }, `${after.caregiverName || 'Your care provider'} proposed moving this visit to ${displayTime}. Want to confirm it, or suggest another time?`, proposedKey);
      } else if (after.rescheduledBy === 'client' && after.caregiverId) {
        // The Active Bookings strip's three buttons as the reply words (B1,
        // 2026-10-11): the decision is parked so ACCEPT / DECLINE run the page's
        // Accept new time / Decline (agents/caregiverShiftProposal.ts) and
        // PROPOSE opens a counter-proposal — no tool choice, no id guessing.
        // "this visit" is named over text, where no card is in view.
        const currentTime = new Date(after.date + 'T12:00:00').toLocaleDateString('en-US', {
          weekday: 'short', month: 'short', day: 'numeric',
        }) + `, ${formatHHMMForDisplay(after.startTime)}${after.endTime ? `–${formatHHMMForDisplay(after.endTime)}` : ''}`;
        const family = after.clientName || 'The family';
        await tell('caregiver', after.caregiverId, {
          type: 'shift_rescheduled',
          title: 'New Time Proposed',
          body: `${family} proposed moving this visit to ${displayTime}. Please confirm.`,
          data: { shiftId },
        }, `${family} proposed moving your visit on ${currentTime} to ${displayTime}. Want to accept the new time, keep the current one, or propose another?`, proposedKey,
        { stamp: { lastNoticedShiftId: shiftId, ...parkDecision(parkedDecision("shift_proposal", shiftId, `a new visit time ${family} proposed (${displayTime})`, "caregiver", Date.now(), after.clientName || undefined)) } });
      }
      return;
    }

    // Reschedule ACCEPTED — the pending proposal is gone and the real date/
    // time actually moved: notify whoever originally proposed it (before.
    // rescheduledBy, since rescheduledBy is cleared on accept) that their
    // proposed time is now confirmed.
    if (
      before?.reschedulePendingDate &&
      !after.reschedulePendingDate &&
      (before.date !== after.date || before.startTime !== after.startTime || before.endTime !== after.endTime)
    ) {
      const displayTime = new Date(after.date + 'T12:00:00').toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric',
      }) + `, ${formatHHMMForDisplay(after.startTime)}${after.endTime ? `–${formatHHMMForDisplay(after.endTime)}` : ''}`;
      const confirmedKey = { ...sh, transitionType: `shift_time_confirmed:${after.date}:${after.startTime ?? ''}` };
      if (before.rescheduledBy === 'caregiver' && after.caregiverId) {
        await tell('caregiver', after.caregiverId, {
          type: 'shift_rescheduled',
          title: 'Time Confirmed',
          body: `${after.clientName || 'The family'} confirmed the new visit time: ${displayTime}.`,
          data: { shiftId },
        }, `${after.clientName || 'The family'} confirmed the new visit time: ${displayTime}.`, confirmedKey);
      } else if (before.rescheduledBy === 'client' && after.clientId) {
        await tell('client', after.clientId, {
          type: 'shift_rescheduled',
          title: 'Time Confirmed',
          body: `${after.caregiverName || 'Your care provider'} confirmed the new visit time: ${displayTime}.`,
          data: { shiftId },
        }, `${after.caregiverName || 'Your care provider'} confirmed the new visit time: ${displayTime}.`, confirmedKey);
      }
      return;
    }

    // Reschedule DECLINED (or withdrawn) — the pending proposal is gone but
    // the real date/time did NOT change (that's what distinguishes this from
    // the ACCEPTED branch above). Notify whoever originally proposed it
    // (before.rescheduledBy, cleared on this write too) that the original
    // time stands, so they're not left silently wondering why their
    // proposal disappeared.
    if (
      before?.reschedulePendingDate &&
      !after.reschedulePendingDate &&
      before.date === after.date && before.startTime === after.startTime && before.endTime === after.endTime
    ) {
      const displayTime = new Date(after.date + 'T12:00:00').toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric',
      }) + `, ${formatHHMMForDisplay(after.startTime)}${after.endTime ? `–${formatHHMMForDisplay(after.endTime)}` : ''}`;
      const declinedKey = { ...sh, transitionType: `shift_time_declined:${before.reschedulePendingDate}:${before.reschedulePendingStartTime ?? ''}` };
      if (before.rescheduledBy === 'caregiver' && after.caregiverId) {
        await tell('caregiver', after.caregiverId, {
          type: 'shift_rescheduled',
          title: 'Time Change Declined',
          body: `${after.clientName || 'The family'} kept the original visit time: ${displayTime}.`,
          data: { shiftId },
        }, `${after.clientName || 'The family'} isn't able to move the visit — it's staying at ${displayTime}.`, declinedKey);
      } else if (before.rescheduledBy === 'client' && after.clientId) {
        await tell('client', after.clientId, {
          type: 'shift_rescheduled',
          title: 'Time Change Declined',
          body: `${after.caregiverName || 'Your care provider'} kept the original visit time: ${displayTime}.`,
          data: { shiftId },
        }, `${after.caregiverName || 'Your care provider'} isn't able to move the visit — it's staying at ${displayTime}.`, declinedKey);
      }
      return;
    }

    if (before.status === after.status) return;

    const fmtDate = after.date
      ? ` on ${new Date(after.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}`
      : '';

    // ── 1. In-app notifications on status change ────────────────────────────
    try {
      // Caregiver started shift → notify client (parity with onAppointmentUpdated's
      // arrival ping — start_shift/complete_shift never message the family
      // themselves, so this trigger is the only place this text comes from).
      // (The "extra visit" branch — a caregiver answering a pending shift —
      // was removed 2026-09-28: nothing creates a pending shift any more;
      // Request Visit writes a booking_amendments doc instead.)
      if (after.status === 'in-progress' && after.clientId) {
        // The Start button has no location check on either side — the system knows
        // the visit started, not that anyone arrived (2026-09-17).
        await tell('client', after.clientId, {
          type: 'shift_started',
          title: 'Shift Started',
          body: `${after.caregiverName || 'Your care provider'} has started your visit.`,
          data: { shiftId: context.params.shiftId },
        }, `${after.caregiverName || 'Your care provider'} started the visit.`, { ...sh, transitionType: 'shift_started' });
      } else if (after.status === 'completed' && after.clientId) {
        // Caregiver ended shift → notify client (text first, then the bell — below).
        // The Past Booking card in words (tasks done / not done per recipient,
        // the visit log, the closing note, what happens next). Anything still
        // waiting in the grouped-update window rides along first. (The old
        // "care journal entry will be posted shortly" promised something nothing
        // wrote any more — removed 2026-09-17.)
        const pendingItems = queuedItems(after);
        let completionText = (pendingItems.length ? buildFamilyUpdateText(after.caregiverName, pendingItems) + '\n\n' : '') + buildVisitCompletionText(after);
        // First completed visit with this caregiver and no review yet → the one
        // review prompt (founder, 2026-09-19): dashboard card + bell on the site,
        // one closing line here; a star reply starts reviewFlow.ts. Never again
        // for the same caregiver — the button stays on the profile page.
        const firstVisit = !!after.caregiverId && await isFirstCompletedVisit(after.clientId, after.caregiverId, context.params.shiftId).catch(() => false);
        if (firstVisit) completionText += '\n\n' + firstVisitReviewPromptLine(after.caregiverName);
        const told = await tell('client', after.clientId, {
          type: 'shift_completed',
          title: 'Shift Completed',
          body: `${after.caregiverName || 'Your care provider'} has completed your visit.`,
          data: { shiftId: context.params.shiftId },
        }, completionText, { ...sh, transitionType: 'shift_completed' });
        if (firstVisit && told.text) {
          await addNotification(after.clientId, firstVisitReviewNotification(after.caregiverName, after.caregiverId, context.params.shiftId), { ...sh, transitionType: 'review_prompt' });
          await setReviewPromptAnchor(after.clientId, after.caregiverId, String(after.caregiverName || '')).catch(() => {});
        }
        if (pendingItems.length || after.familyUpdateQueuedAt) {
          await change.after.ref.update({
            familyUpdateQueue: admin.firestore.FieldValue.delete(),
            familyUpdateQueuedAt: admin.firestore.FieldValue.delete(),
          }).catch(() => {});
        }
      } else if (after.status === 'needs_replacement' && after.clientId) {
        // Caregiver cancelled with < 24h notice (site rule: CaregiverBookingsPage's
        // handleCancelShift / ClientVisitsPage's caregiver-side cancel both set
        // needs_replacement instead of cancelled for an urgent shift) — this is
        // what makes the Find Replacement / Skip buttons appear on the real My
        // Bookings page. Family gets a text pointing at the same replacement
        // flow (get_callout_backups/select_callout_backup) instead of silence.
        const whenText = fmtDate || ' for an upcoming date';
        // A 'system' release (the caregiver got locked — renewal lock, membership
        // canceled; triggers/caregiverAccountEvents.ts releaseUpcomingVisitsOnLock,
        // C8): the family is told the visit is released and offered the same
        // replacement — the caregiver didn't cancel it and the reason is never stated.
        const released = after.cancelledBy === 'system';
        const cg = after.caregiverName || 'Your care provider';
        await tell('client', after.clientId, {
          type: 'shift_needs_replacement',
          title: 'Visit Needs a Replacement',
          body: released
            ? `${cg} isn't available for the visit${whenText} — find a replacement or skip it.`
            : `${cg} cancelled the visit${whenText} — find a replacement or skip it.`,
          data: { shiftId: context.params.shiftId },
        }, released
          ? `${cg} isn't available for the visit${whenText}. Text me to find a replacement, or to skip that visit.`
          : `${cg} cancelled the visit${whenText}. Text me to find a replacement, or to skip that visit.`,
        { ...sh, transitionType: 'shift_needs_replacement' });
        // ONE candidate list for both surfaces (founder, 2026-10-04): the server
        // computes it here with the full rules — busy that hour, blocked, gate,
        // Transportation, radius — which the browser cannot (other families'
        // shifts are not readable). The site's Find a replacement reads it off
        // the shift; Evia's flow calls the same function live.
        if (after.caregiverId) {
          try {
            const { findReplacementCandidates } = await import('../agents/shiftReplacement');
            const replacementCandidates = await findReplacementCandidates(after.clientId, after.caregiverId, after);
            await change.after.ref.update({ replacementCandidates, replacementCandidatesAt: new Date().toISOString() });
          } catch (err) {
            console.error('[onShiftStatusChanged] replacement candidates failed:', err);
          }
        }
      } else if (after.status === 'cancelled' && after.supersededByBookingId) {
        // The original visit closed out because a REPLACEMENT was accepted
        // (shiftGenerator writes cancelled + supersededByBookingId). The family
        // already got "X accepted your booking request" — a second "cancelled
        // the visit" text here read as a new cancellation (live, 2026-09-28).
      } else if (after.status === 'cancelled' && before?.status === 'needs_replacement' && after.cancelledBy !== 'caregiver') {
        // The family SKIPPED a visit the caregiver had already dropped (Skip on the
        // site / Evia's skip both write cancelled + cancelledBy:'client' over the
        // caregiver's own cancellation). Nobody is told: the caregiver cancelled it
        // and the family closed it — live 2026-10-07 Mahad was texted "Basra cancelled
        // the visit. Sorry for the inconvenience." for a visit he had cancelled.
      } else if (after.status === 'cancelled' && !after.bulkCancelled) {
        // Cancelled — direction depends on who cancelled. (fmtDate is hoisted
        // above and already includes the " on <date>" prefix, or '' if no date.)
        const whenText = fmtDate || ' for an upcoming date';
        const key = { ...sh, transitionType: 'shift_cancelled' };

        if (after.cancelledBy === 'system' && after.clientId) {
          // The caregiver got LOCKED (renewal lock / membership canceled) and the
          // visit was released to the family through the page's cancel write
          // (releaseUpcomingVisitsOnLock, cancelledBy 'system') — C8. Before this
          // the branch below read it as a client cancellation: the CAREGIVER was
          // texted "a client cancelled… sorry" and the family heard nothing. The
          // family is told the visit is released and offered another caregiver;
          // the reason is never stated; the caregiver is not texted.
          const cg = after.caregiverName || 'Your care provider';
          await tell('client', after.clientId, {
            type: 'shift_cancelled',
            title: 'Visit Released',
            body: `${cg} isn't available for the visit${whenText} — it's been released. Book another care provider or skip it.`,
            data: { shiftId: context.params.shiftId },
          }, `${cg} isn't available for the visit${whenText}, so it's been released. Text me to find another care provider for that day, or to skip it.`, key);
        } else if (after.cancelledBy === 'caregiver' && after.clientId) {
          // Caregiver cancelled, but with enough notice (site rule: > 24h) that the site shows no Find
          // Replacement button. The heads-up still says what the family can do next (live 2026-11-18: it
          // ended at "cancelled the visit", and "find me a replacement" then hit a dead end).
          await tell('client', after.clientId, {
            type: 'shift_cancelled',
            title: 'Shift Cancelled',
            body: `${after.caregiverName || 'Your care provider'} cancelled the shift${whenText}.`,
            data: { shiftId: context.params.shiftId },
          }, `${after.caregiverName || 'Your care provider'} cancelled the visit${whenText}. Text me if you'd like me to find another care provider for that day.`, key);
        } else if (after.cancelledBy !== 'system' && after.caregiverId) {
          // Client cancelled → notify caregiver
          await tell('caregiver', after.caregiverId, {
            type: 'shift_cancelled',
            title: 'Shift Cancelled',
            body: `${after.clientName || 'A client'} cancelled the shift${whenText}.`,
            data: { shiftId: context.params.shiftId },
          }, `${after.clientName || 'A client'} cancelled the visit${whenText}. Sorry for the inconvenience.`, key);
        }
      }
    } catch (err) {
      console.error('[onShiftStatusChanged] notification error:', err);
    }

    // ── 2. Booking completion: when the last scheduled shift for a booking
    //      reaches a terminal state, mark the booking completed so the client
    //      and caregiver UIs move it to Past (formerly shiftStatusTrigger.ts) ──
    try {
      const terminal = ['completed', 'cancelled'];
      if (!terminal.includes(after.status)) return;

      const bookingRequestId: string | undefined = after.bookingRequestId;
      if (!bookingRequestId) return;

      const remainingSnap = await db
        .collection('shifts')
        .where('bookingRequestId', '==', bookingRequestId)
        .where('status', '==', 'scheduled')
        .limit(1)
        .get();
      if (!remainingSnap.empty) return; // still active shifts — nothing to do

      const bookingRef = db.collection('booking_requests').doc(bookingRequestId);
      const bookingSnap = await bookingRef.get();
      if (!bookingSnap.exists) return;
      if (bookingSnap.data()!.status !== 'accepted') return; // don't overwrite cancelled

      // An ONGOING booking is never ended by its visits running out or one being cancelled (2026-11-09,
      // Wave 2): create the next two weeks now and leave it accepted. A dated booking is completed only
      // when there is nothing left to create. If visits cannot be created (frozen membership / locked care
      // provider) the booking is left exactly as it is — those paths own that state.
      const booking = bookingSnap.data()!;
      const { extendBookingShifts } = await import('../scheduled/shiftGenerator');
      const extended = await extendBookingShifts(bookingRequestId, booking);
      if (extended.skipped) return;
      if (extended.created > 0) return;
      if (booking.schedule?.ongoing === true) return;

      await bookingRef.update({
        status: 'completed',
        completedAt: new Date().toISOString(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      console.log(`[onShiftStatusChanged] booking ${bookingRequestId} marked completed — no scheduled shifts remain`);
    } catch (err) {
      console.error('[onShiftStatusChanged] booking-completion error:', err);
    }
  });
