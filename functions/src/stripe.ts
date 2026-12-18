import * as functions from "firebase-functions/v1";
import * as admin from 'firebase-admin';
import Stripe from 'stripe';
import { getStripeSecretKey } from "./stripeConfig";
import { invoiceSubscriptionId, withTopLevelPeriod } from "./stripeCompat";
import { claimWebhookEvent, settleWebhookEvent, STRIPE_EVENTS_COLLECTION } from './utils/webhookLedger';
import { appLink } from './config/appUrl';
import { createCaregiverMembershipCheckout, markCaregiverMembershipPaid, createCaregiverBillingPortalUrl, NoBillingAccountError, resolveCaregiverAnnualPriceId } from './caregiverMembershipBilling';
import { businessTodayStr, DEFAULT_TZ, formatDateWithWeekday } from './utils/scheduledTime';
import { resolveCaregiverPhone } from './utils/caregiverPhone';
import { LIVE_SUBSCRIPTION_STATUSES, pickLiveSubscription } from './utils/liveSubscription';

// Initialize Stripe with secret key
const stripe = new Stripe(getStripeSecretKey(), {
  apiVersion: '2023-10-16',
  timeout: 10_000, // cap SDK calls (default 80s) so a slow Stripe response can't hold a webhook claim open to the function deadline
});

export function getStripeClient(): Stripe { return stripe; }

// Webhook secret for verifying Stripe events
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';

// The family membership price. No hard-coded fallback: the old one was the live $29.95 price, and a missing setting must stop the
// checkout rather than charge an amount the site no longer shows (2026-12-12).
const MEMBERSHIP_PRICE_ID = process.env.STRIPE_MEMBERSHIP_PRICE_ID || process.env.STRIPE_PRICE_MONTHLY || '';

// Caregiver membership: ONE flat annual fee (founder, 2026-09-25 — $69.99/yr)
// that covers the criminal background check and, for a caregiver whose profile
// offers Transportation, the bundled MVR as well. The former $11.50 MVR add-on
// line item and its standalone "Approved Driver" checkout are gone. The site
// asks for this by `plan: 'caregiver_annual'` — the server picks the price, so
// a stale VITE price id in the bundle can never charge a caregiver a family plan
// (the fallback to MEMBERSHIP_PRICE_ID did exactly that before this change).
const CAREGIVER_ANNUAL_PRICE_ID = resolveCaregiverAnnualPriceId();

// Allowed price IDs for the family plans + caregiver membership.
const ALLOWED_PRICE_IDS = [
  process.env.STRIPE_PRICE_MONTHLY        || '',
  process.env.STRIPE_PRICE_QUARTERLY      || '',
  process.env.STRIPE_PRICE_ANNUAL         || '',
  // Caregiver annual membership (flat fee — see CAREGIVER_ANNUAL_PRICE_ID).
  // Older prices ($66.49 → $54.99) are archived in Stripe; existing
  // subscriptions keep billing on them, but new checkouts must not use them.
  CAREGIVER_ANNUAL_PRICE_ID,
  MEMBERSHIP_PRICE_ID,
].filter(Boolean);

/**
 * Create a Stripe Checkout session for membership subscription
 */
export const createCheckoutSession = functions.https.onCall(async (data, context) => {
  // Verify authentication
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { successUrl, cancelUrl, priceId, plan } = data;
  const userId = context.auth.uid;

  // Caregiver membership: the ONE checkout path shared with every link Evia
  // texts (caregiverMembershipBilling.ts) — customer reused from customers/{uid},
  // the server-picked flat annual price, metadata the webhook reads from either origin.
  if (plan === 'caregiver_annual') {
    try {
      // The site's checkout carries the caregiver's phone too (caregiver sweep C5,
      // 2026-10-11): the payment webhook reads it to run the SAME session advance
      // an Evia-texted checkout runs (consent page by text, cursor past the
      // membership gate). Resolved from the record — never a browser-sent value.
      const phone = await resolveCaregiverPhone(userId).catch(() => undefined);
      const session = await createCaregiverMembershipCheckout(stripe, { uid: userId, successUrl, cancelUrl, ...(phone ? { phone } : {}) });
      return { sessionId: session.id, url: session.url };
    } catch (error: any) {
      const stripeMsg = error?.raw?.message || error?.message || String(error);
      console.error('Error creating caregiver membership checkout:', stripeMsg, error);
      throw new functions.https.HttpsError('internal', `Failed to create checkout session: ${stripeMsg}`);
    }
  }

  // Resolve which price to charge. A caregiver membership is always the flat
  // annual price (server-chosen); family plans validate the requested price
  // against the allowed list.
  const resolvedPriceId = plan === 'caregiver_annual'
    ? CAREGIVER_ANNUAL_PRICE_ID
    : (priceId && ALLOWED_PRICE_IDS.includes(priceId)) ? priceId : MEMBERSHIP_PRICE_ID;
  if (!resolvedPriceId) {
    console.error('createCheckoutSession: no membership price configured (STRIPE_MEMBERSHIP_PRICE_ID)');
    throw new functions.https.HttpsError('failed-precondition', 'Membership checkout is not available right now.');
  }

  try {
    // Get or create Stripe customer
    const userRef = admin.firestore().collection('customers').doc(userId);
    const userDoc = await userRef.get();

    let customerId = userDoc.data()?.stripeCustomerId;

    if (!customerId) {
      // Get user email from Auth
      const user = await admin.auth().getUser(userId);

      // Create new Stripe customer
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: {
          firebaseUID: userId,
        },
      });

      customerId = customer.id;

      // Save to Firestore
      await userRef.set({
        stripeCustomerId: customerId,
        email: user.email,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
      { price: resolvedPriceId, quantity: 1 },
    ];

    // Create checkout session
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      line_items: lineItems,
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      subscription_data: {
        metadata: {
          firebaseUID: userId,
        },
      },
      metadata: {
        firebaseUID: userId,
      },
    });

    return { sessionId: session.id, url: session.url };
  } catch (error: any) {
    const stripeMsg = error?.raw?.message || error?.message || String(error);
    console.error('Error creating checkout session:', stripeMsg, error);
    throw new functions.https.HttpsError('internal', `Failed to create checkout session: ${stripeMsg}`);
  }
});

/**
 * Stripe webhook handler for subscription events
 */
export const stripeWebhook = functions.https.onRequest(async (req, res) => {
  const sig = req.headers['stripe-signature'];

  if (!sig) {
    res.status(400).send('Missing stripe-signature header');
    return;
  }

  if (!webhookSecret) {
    console.error('STRIPE_WEBHOOK_SECRET is not configured — refusing to process webhook');
    res.status(500).send('Webhook secret not configured');
    return;
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
  } catch (err: any) {
    console.error('Webhook signature verification failed:', err.message);
    res.status(400).send(`Webhook Error: ${err.message}`);
    return;
  }

  // Handle the event
  try {
    // Exactly-once guard: atomically claim the event id before any side effect.
    // The claim is only stamped "processed" after the handler succeeds — a
    // failed run releases it so Stripe's retry can reprocess.
    if (await claimWebhookEvent(STRIPE_EVENTS_COLLECTION, event.id) === 'duplicate') {
      console.log(`Event ${event.id} already processed. Skipping.`);
      res.json({ received: true, status: 'already_processed' });
      return;
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutSessionCompleted(session);
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoicePaymentSucceeded(invoice);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoicePaymentFailed(invoice);
        break;
      }

      case 'customer.subscription.created': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionCreated(await freshSubscription(subscription), event.created);
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdated(await freshSubscription(subscription), event.created);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(withTopLevelPeriod(subscription), event.created);
        break;
      }

      case 'identity.verification_session.verified':
      case 'identity.verification_session.processing':
      case 'identity.verification_session.requires_input':
      case 'identity.verification_session.canceled': {
        const session = event.data.object as Stripe.Identity.VerificationSession;
        await handleIdentityVerificationEvent(session);
        break;
      }

      case 'payment_intent.succeeded': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await handleShiftPaymentIntentSucceeded(intent);
        break;
      }

      case 'payment_intent.payment_failed': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await handleShiftPaymentIntentFailed(intent);
        break;
      }

      case 'payment_method.attached': {
        const pm = event.data.object as Stripe.PaymentMethod;
        await handlePaymentMethodAttached(pm);
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    await settleWebhookEvent(STRIPE_EVENTS_COLLECTION, event.id, 'processed');
    res.json({ received: true });
  } catch (error) {
    console.error('Error handling webhook event:', error);
    // Release the claim so Stripe's retry of this 500 actually reprocesses.
    await settleWebhookEvent(STRIPE_EVENTS_COLLECTION, event.id, 'failed');
    res.status(500).send('Internal server error');
  }
});

/**
 * Handle checkout.session.completed
 * For caregiver payments: auto-initiate Checkr background check + set verificationStatus submitted
 */
async function handleCheckoutSessionCompleted(session: Stripe.Checkout.Session) {
  // Evia iMessage onboarding — advance step when client finishes payment setup
  if (session.metadata?.task === 'client_payment_setup' && session.metadata?.phone) {
    try {
      const phone = session.metadata.phone;
      const subscriptionId = typeof session.subscription === 'string'
        ? session.subscription
        : (session.subscription as any)?.id ?? '';
      const customerId = typeof session.customer === 'string'
        ? session.customer
        : (session.customer as any)?.id ?? '';
      if (subscriptionId || customerId) {
        await admin.firestore().collection('agent_sessions').doc(phone).update({
          ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
          ...(customerId ? { stripeCustomerId: customerId } : {}),
        }).catch(() => {});
      }
      if (!subscriptionId) {
        console.error(`client_payment_setup completed without subscription id for phone=${phone}; membership remains inactive`);
        await admin.firestore().collection('admin_alerts').add({
          type: 'client_membership_missing_subscription',
          phone,
          stripeCheckoutSessionId: session.id,
          stripeCustomerId: customerId || null,
          severity: 'high',
          resolved: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        return;
      }
      // Pass the subscription id through so the user doc records a REAL subscription.
      const { advanceOnboardingStep } = await import('./agents/onboardingConversation');
      await advanceOnboardingStep(phone, 'payment', subscriptionId);
    } catch (err) {
      console.error('advanceOnboardingStep(payment) error:', err);
    }
    return;
  }

  // Caregiver membership payment complete — ONE path for both doors (C5): an
  // Evia-texted checkout carries the phone in its metadata; a site checkout
  // carries the uid (and, since 2026-10-11, the phone too) — when only the uid
  // is there, the phone is resolved from the record so the Evia session gets
  // the same advance. No phone resolvable → the uid-only path below.
  const caregiverCheckoutPhone = session.metadata?.task === 'caregiver_membership'
    ? (session.metadata.phone || (session.metadata.firebaseUID ? await resolveCaregiverPhone(session.metadata.firebaseUID).catch(() => undefined) : undefined))
    : undefined;
  if (session.metadata?.task === 'caregiver_membership' && caregiverCheckoutPhone) {
    try {
      const phone = caregiverCheckoutPhone;
      const subscriptionId = typeof session.subscription === 'string'
        ? session.subscription
        : (session.subscription as any)?.id ?? '';
      const customerId = typeof session.customer === 'string'
        ? session.customer
        : (session.customer as any)?.id ?? '';
      const update: Record<string, unknown> = {};
      // If MVR was included in the checkout, flag the session so Checkr uses the MVR package
      if (session.metadata?.includeMVR === 'true') update.mvrPaid = true;
      if (subscriptionId) update.caregiverSubscriptionId = subscriptionId;
      // Stamped so advanceOnboardingStep can mirror it to customers/{uid} —
      // the caregiver billing portal (createCaregiverBillingPortalSession)
      // resolves the Stripe customer from that doc.
      if (customerId) update.stripeCustomerId = customerId;
      // The record gets the paid writes HERE, by uid, independent of the onboarding
      // step machine below — advanceOnboardingStep dedupes 'membership' per session,
      // so a rejoin after a lapse would otherwise never reach the record (and never
      // re-run the background check — founder rule 2026-10-03). Same function as the
      // site-origin branch; the stamp tells advanceOnboardingStep not to write twice.
      if (subscriptionId) {
        try {
          const sessSnap = await admin.firestore().collection('agent_sessions').doc(phone).get();
          const sess = (sessSnap.data() ?? {}) as Record<string, unknown>;
          let uid = (session.metadata?.firebaseUID as string | undefined)
            || (sess.caregiverId as string | undefined) || (sess.userId as string | undefined);
          if (!uid) uid = await admin.auth().getUserByPhoneNumber(phone).then((u) => u.uid).catch(() => undefined);
          if (uid) {
            // Stamped BEFORE the record flips: onCaregiverAccountChange reads it to let
            // the step handler (not the lifecycle text) deliver the consent page —
            // one text per gate (notifications/caregiverAccountEvents.ts lifecycleTextOwnedByGate).
            // Only when a session exists AND its membership step has not already run (a
            // rejoin / renewal is idempotent there and would send nothing) — otherwise the
            // lifecycle text is the one text.
            const stepAlreadyRan = Array.isArray(sess.processedWebhookTasks) && (sess.processedWebhookTasks as string[]).includes('membership');
            if (sessSnap.exists && !stepAlreadyRan) {
              await admin.firestore().collection('agent_sessions').doc(phone)
                .update({ membershipRecordedAt: new Date().toISOString() }).catch(() => {});
            }
            await markCaregiverMembershipPaid(uid, { subscriptionId, customerId: customerId || null, phone });
          }
        } catch (err) {
          console.error(`caregiver_membership: record mark failed for phone=${phone} (non-fatal):`, err);
        }
      }
      if (Object.keys(update).length) {
        await admin.firestore().collection('agent_sessions').doc(phone).update(update).catch(() => {});
      }
      if (!subscriptionId) {
        console.error(`caregiver_membership completed without subscription id for phone=${phone}; membership remains inactive`);
        await admin.firestore().collection('admin_alerts').add({
          type: 'caregiver_membership_missing_subscription',
          phone,
          stripeCheckoutSessionId: session.id,
          stripeCustomerId: customerId || null,
          severity: 'high',
          resolved: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
        return;
      }
      const { advanceOnboardingStep } = await import('./agents/onboardingConversation');
      await advanceOnboardingStep(phone, 'membership', '');
    } catch (err) {
      console.error('advanceOnboardingStep(membership) error:', err);
    }
    return;
  }

  const userId = session.metadata?.firebaseUID;
  if (!userId) return;

  const subscriptionId = typeof session.subscription === 'string'
    ? session.subscription
    : (session.subscription as any)?.id ?? '';
  if (!subscriptionId) {
    console.error(`Membership checkout ${session.id} completed without subscription id for user=${userId}; membership remains inactive`);
    await admin.firestore().collection('admin_alerts').add({
      type: 'membership_missing_subscription',
      userId,
      stripeCheckoutSessionId: session.id,
      severity: 'high',
      resolved: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});
    return;
  }

  await admin.firestore().collection('users').doc(userId).set({
    membershipStatus: 'active',
    subscriptionActive: true,
    subscriptionId,
    stripeCustomerId: session.customer,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  // Only continue for caregivers
  const caregiverSnap = await admin.firestore().collection('caregivers').doc(userId).get();
  if (!caregiverSnap.exists) {
    console.log(`Checkout completed for client user: ${userId}`);
    // Site plan-modal checkout: tell the family (text + bell), once per account.
    const { notifyClientMembershipActivatedOnce } = await import('./membershipNotify');
    await notifyClientMembershipActivatedOnce(userId).catch((err) => console.warn('membership notice failed', err instanceof Error ? err.message : err));
    return;
  }

  // The record a paid membership gets — the SAME writes Evia's payment step makes
  // (caregiverMembershipBilling.markCaregiverMembershipPaid): paid + verification
  // 'submitted', mvrPaid when the profile offers Transportation (the flat fee covers
  // the MVR), the subscription id, the customer, then parked on "authorize your
  // background check" (consent BEFORE any Checkr call — bgcheckConsentRequest.ts).
  await markCaregiverMembershipPaid(userId, {
    subscriptionId,
    customerId: typeof session.customer === 'string' ? session.customer : (session.customer as any)?.id ?? null,
  });
  console.log(`Membership paid for caregiver ${userId} — awaiting background-check consent`);
}

/**
 * The subscription's CURRENT state from Stripe (caregiver sweep C14, 2026-10-11):
 * webhook deliveries are not ordered, so a handler that mirrors the PAYLOAD's
 * status can write an older state over a newer one (an 'active' update arriving
 * after the cancellation). Retrieving it gives the live status; a retrieve
 * failure falls back to the payload, where the event-ordering guard below
 * (subscriptionEventIsStale) still refuses to go backwards.
 */
async function freshSubscription(subscription: Stripe.Subscription): Promise<Stripe.Subscription> {
  try {
    const live = await stripe.subscriptions.retrieve(subscription.id);
    if (live && typeof live === 'object' && (live as Stripe.Subscription).status) {
      // Keep the identity metadata the payload carried if Stripe's copy lacks it (SMS checkouts).
      return withTopLevelPeriod({ ...(live as Stripe.Subscription), metadata: { ...(subscription.metadata ?? {}), ...((live as Stripe.Subscription).metadata ?? {}) } });
    }
  } catch (err) {
    console.warn(`freshSubscription: retrieve failed for ${subscription.id}, using the webhook payload:`, err instanceof Error ? err.message : err);
  }
  // The payload may be in the newer API shape (period dates on the item) — normalise so the handlers read real dates.
  return withTopLevelPeriod(subscription);
}

/** Pure (C14): is this event older than the last subscription event already mirrored? */
export function subscriptionEventIsStale(lastMirrored: unknown, eventCreated: number | undefined): boolean {
  if (typeof eventCreated !== 'number' || !Number.isFinite(eventCreated)) return false;
  const last = typeof lastMirrored === 'number' ? lastMirrored : Number(lastMirrored);
  return Number.isFinite(last) && last > 0 && eventCreated < last;
}

/**
 * Resolve the Firebase uid behind a subscription. Web-created subscriptions
 * carry firebaseUID metadata; Evia SMS checkouts only carry `phone`
 * (subscription_data.metadata, onboardingConversation.ts) — resolve those via
 * the agent session / Auth / the recorded subscription id so renewal,
 * payment-failure, and cancellation webhooks aren't blind to SMS members.
 */
async function resolveSubscriptionUserId(subscription: Stripe.Subscription): Promise<string | null> {
  const direct = subscription.metadata?.firebaseUID;
  if (direct) return direct;

  const phone = subscription.metadata?.phone;
  if (phone) {
    try {
      const sess = await admin.firestore().collection('agent_sessions').doc(phone).get();
      const viaSession = (sess.data()?.userId ?? sess.data()?.caregiverId) as string | undefined;
      if (viaSession) return viaSession;
    } catch { /* fall through */ }
    try {
      return (await admin.auth().getUserByPhoneNumber(phone)).uid;
    } catch { /* fall through */ }
  }

  // Last resort: the onboarding mirrors recorded the subscription id on the docs.
  try {
    const cg = await admin.firestore().collection('caregivers')
      .where('membershipSubscriptionId', '==', subscription.id).limit(1).get();
    if (!cg.empty) return cg.docs[0].id;
    const us = await admin.firestore().collection('users')
      .where('subscriptionId', '==', subscription.id).limit(1).get();
    if (!us.empty) return us.docs[0].id;
  } catch { /* fall through */ }

  return null;
}

/**
 * Mirror a membership status change onto caregivers/{uid} — the caregiver
 * webapp (CaregiverProgressCard, useCaregiverGate) reads membershipStatus /
 * membershipPaid from the CAREGIVERS doc, not users. No-op for clients.
 */
// Text a FAMILY member about their membership (2026-09-18, Membership page
// parity): the page shows cancel-scheduled / reactivated / renewed states the
// family was never told about by text — only payment failure and full
// cancellation were. Same session lookup as the dunning path; never dropped.
async function textMember(userId: string, content: string): Promise<void> {
  try {
    const sessionSnap = await admin.firestore().collection("agent_sessions")
      .where("userId", "==", userId).where("optedOut", "==", false).limit(1).get();
    if (sessionSnap.empty) return;
    const { sendViaInteractionAgent } = await import("./agents/caraAgent");
    await sendViaInteractionAgent(sessionSnap.docs[0].id, { content, urgency: "standard", sourceAgent: "membership", canDrop: false });
  } catch (err) {
    console.error(`textMember failed for ${userId}:`, err);
  }
}
const membershipDay = (unixSeconds: number) => formatDateWithWeekday(businessTodayStr(DEFAULT_TZ, new Date(unixSeconds * 1000)));
// The bell beside every family membership text (both route to /client/membership).
async function addMemberBell(userId: string, type: string, title: string, body: string): Promise<void> {
  await admin.firestore().collection('users').doc(userId).collection('notifications').add({
    userId, type, title, body, isRead: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch((err) => console.warn(`membership bell (${type}) failed for ${userId}:`, err));
}

async function mirrorMembershipToCaregiverDoc(userId: string, membershipStatus: string): Promise<boolean> {
  try {
    const ref = admin.firestore().collection('caregivers').doc(userId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.set({
      membershipStatus,
      ...(membershipStatus === 'active' || membershipStatus === 'trialing' ? { membershipPaid: true } : {}),
    }, { merge: true });
    return true;
  } catch (err) {
    console.error(`mirrorMembershipToCaregiverDoc failed for ${userId}:`, err);
    return false;
  }
}

/**
 * Handle invoice.payment_succeeded
 */
async function handleInvoicePaymentSucceeded(invoice: Stripe.Invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice); // old or new (2025+) payload shape
  if (!subscriptionId) return;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId as string);
  const userId = await resolveSubscriptionUserId(subscription);

  if (!userId) return;

  // Record payment
  await admin.firestore().collection('payments').add({
    userId,
    stripeInvoiceId: invoice.id,
    stripeSubscriptionId: subscriptionId,
    amount: invoice.amount_paid,
    currency: invoice.currency,
    status: 'succeeded',
    periodStart: new Date(invoice.period_start * 1000),
    periodEnd: new Date(invoice.period_end * 1000),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Restore membership status on renewal
  await admin.firestore().collection('users').doc(userId).set({
    membershipStatus: 'active',
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  const isCaregiverMember = await mirrorMembershipToCaregiverDoc(userId, 'active');
  // A membership paid through the site's plan modal while Evia was waiting on it
  // (Evia-started checkouts are advanced by checkout.session.completed; the
  // step guard inside makes a second call a no-op).
  const subIdForEvia = typeof subscriptionId === 'string' ? subscriptionId : (subscriptionId as { id?: string } | null)?.id ?? '';
  if (!isCaregiverMember && subIdForEvia) await advanceEviaSessionForUid(userId, 'client_awaiting_payment', 'payment', subIdForEvia);

  // Notify caregiver of successful payment
  const amountPaid = (invoice.amount_paid / 100).toFixed(2);
  const isRenewal = invoice.billing_reason === 'subscription_cycle';
  // First activation seen here first (this event can beat checkout.session.completed): same once-only notice.
  if (!isCaregiverMember && !isRenewal) {
    const { notifyClientMembershipActivatedOnce } = await import('./membershipNotify');
    await notifyClientMembershipActivatedOnce(userId).catch((err) => console.warn('membership notice failed', err instanceof Error ? err.message : err));
  }
  // A family's first payment already got its one bell + text above
  // (membership_activated); writing this one too showed two bells for one event.
  // A caregiver's events go through notifications/caregiverAccountEvents.ts:
  // the first payment is announced by the record change (membershipPaid), the
  // renewal by the invoice below — one bell + one text each, never twice.
  if (isRenewal && !isCaregiverMember) {
    await admin.firestore().collection('users').doc(userId).collection('notifications').add({
      userId,
      type: 'membership_payment_succeeded',
      title: 'Membership Renewed',
      body: `Your RosalyCares membership has been renewed. ${amountPaid} was charged.`,
      isRead: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  // The family's monthly renewal — the in-app notice above was the only word of
  // it (2026-09-18). First payments are already texted by the signup flow.
  if (!isCaregiverMember && isRenewal) {
    await textMember(userId,
      `Your RosalyCares membership renewed — $${amountPaid} was charged to your card on file. Next billing date: ${membershipDay(invoice.period_end)}.`);
  }

  // Only re-initiate Checkr on annual renewal, not on first subscription payment
  if (invoice.billing_reason !== 'subscription_cycle') {
    console.log(`Invoice succeeded for ${userId} — billing_reason: ${invoice.billing_reason}, skipping Checkr re-initiation`);
    return;
  }

  // …and only for an ANNUAL plan. Caregiver membership is yearly only (founder,
  // 2026-09-25; the monthly caregiver plan was removed from the code
  // 2026-10-11 — no caregiver ever billed on it). `subscription_cycle` fires on
  // every renewal regardless of interval, so the interval is still the gate for
  // the yearly Checkr refresh (a safety check, robust to price-ID drift).
  //
  // The renewal CHARGE is told on every caregiver renewal (caregiver sweep B8,
  // 2026-10-11): keyed on the subscription being a caregiver membership (the
  // record, or the plan family on the subscription), the amount from the
  // invoice — never a hard-coded price. A family's renewal was already told
  // above and is untouched here.
  const caregiverPlan = isCaregiverMember || isCaregiverMembershipSubscription(subscription);
  const renewalInterval = subscription.items?.data?.[0]?.price?.recurring?.interval;
  if (renewalInterval !== 'year') {
    console.log(`Renewal for ${userId} is interval='${renewalInterval}', not annual — skipping Checkr re-initiation`);
    return;
  }

  // Yearly refresh (founder, 2026-09-25: "the renewal would have to happen
  // yearly"), consent-first: reset the verified state, park the account on
  // "authorize this year's check", and tell the caregiver. The consent form
  // then mints a fresh invitation on the existing candidate — with the MVR
  // bundled when the profile offers Transportation (the old direct re-invite
  // always ran the criminal-only package and skipped consent).
  const { requestBackgroundCheckConsent } = await import('./bgcheckConsentRequest');
  const asked = await requestBackgroundCheckConsent(userId, 'renewal')
    .catch((err) => { console.error(`requestBackgroundCheckConsent(renewal) failed for ${userId}:`, err); return false; });
  // Asked → the renewed text carries this year's consent ask; not asked but a caregiver
  // plan (a refresh already waiting, a clear younger than ~10 months) → the charge alone (B8).
  if (caregiverPlan) await notifyCaregiverRenewalCharge(userId, invoice, amountPaid, asked);
  console.log(`Annual renewal for caregiver ${userId} — ${asked ? 'consent requested for the yearly background check' : (caregiverPlan ? 'refresh not due, charge told' : 'no caregiver record, nothing to refresh')}`);
}

/**
 * Pure (B8): is this subscription a caregiver membership by its plan family —
 * the metadata both checkout origins write (`kind: caregiver_membership`,
 * caregiverMembershipBilling.ts) or the flat annual caregiver price id (the
 * only caregiver plan — yearly, founder 2026-09-25). The caregiver record is
 * the first signal; this is the belt for a record that is missing or not yet
 * mirrored.
 */
export function isCaregiverMembershipSubscription(subscription: Pick<Stripe.Subscription, 'metadata' | 'items'>): boolean {
  const meta = (subscription.metadata ?? {}) as Record<string, string | undefined>;
  if (meta.kind === 'caregiver_membership' || meta.task === 'caregiver_membership') return true;
  const caregiverPriceIds = new Set([CAREGIVER_ANNUAL_PRICE_ID].filter(Boolean));
  for (const item of subscription.items?.data ?? []) {
    const price = item.price as Stripe.Price | undefined;
    if (price?.id && caregiverPriceIds.has(price.id)) return true;
    const pm = (price?.metadata ?? {}) as Record<string, string | undefined>;
    if (pm.plan === 'caregiver_membership' || pm.role === 'caregiver' || pm.audience === 'caregiver') return true;
  }
  return false;
}

/** One bell + one text for a caregiver renewal charge (notifications/caregiverAccountEvents.ts, keyed on the invoice). */
async function notifyCaregiverRenewalCharge(userId: string, invoice: Stripe.Invoice, amountPaid: string, checkRefresh: boolean): Promise<void> {
  const { notifyCaregiverAccountEvent } = await import('./notifications/caregiverAccountEvents');
  await notifyCaregiverAccountEvent(userId, 'membership_renewed', {
    eventId: `invoice:${invoice.id}`,
    ctx: { amount: amountPaid, ...(checkRefresh ? {} : { checkRefresh: false, date: membershipDay(invoice.period_end) }) },
  }).catch((err) => console.error(`membership_renewed notice failed for ${userId}:`, err));
}

/**
 * Handle invoice.payment_failed
 */
async function handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice); // old or new (2025+) payload shape
  if (!subscriptionId) return;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId as string);
  const userId = await resolveSubscriptionUserId(subscription);

  if (!userId) return;

  // Record failed payment
  await admin.firestore().collection('payments').add({
    userId,
    stripeInvoiceId: invoice.id,
    stripeSubscriptionId: subscriptionId,
    amount: invoice.amount_due,
    currency: invoice.currency,
    status: 'failed',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Stripe Smart Retries drive the actual retry attempts; each failed attempt
  // re-fires this webhook. `attempt_count` tells us which attempt this is, and a
  // null `next_payment_attempt` means Stripe has exhausted retries (final notice).
  const attemptCount = invoice.attempt_count ?? 1;
  const isFinalAttempt = invoice.next_payment_attempt == null;
  const nextRetryDate = invoice.next_payment_attempt
    ? new Date(invoice.next_payment_attempt * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" })
    : null;

  // Update user status. set/merge, not update — an SMS-onboarded member's
  // users doc may not exist yet, and update() would 500 the whole webhook.
  await admin.firestore().collection('users').doc(userId).set({
    membershipStatus:    'payment_failed',
    paymentFailureCount: attemptCount,
    lastPaymentFailedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt:           admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  // Caregiver webapp reads the caregivers doc — surfaces the "Payment failed"
  // card with the update-payment CTA. Returns false for clients (no doc).
  const isCaregiverMember = await mirrorMembershipToCaregiverDoc(userId, 'payment_failed');

  // Escalating dunning communication — tone sharpens with each failed attempt,
  // and the final attempt warns that access is about to end.
  const billingUrl = appLink(isCaregiverMember ? "/care-provider/settings" : "/client/membership");
  let dunningMsg: string;
  if (isFinalAttempt) {
    dunningMsg =
      "We weren't able to process your RosalyCares membership payment after several tries, " +
      `so your membership is now at risk of being canceled. To keep your access, please update your ` +
      `payment method at ${billingUrl} today. If you need a hand, just ask.`;
  } else if (attemptCount <= 1) {
    dunningMsg =
      "Heads up — we couldn't process your RosalyCares membership payment. " +
      `No action needed if your card just needs a moment, but you can update billing anytime at ${billingUrl}.` +
      (nextRetryDate ? ` We'll retry on ${nextRetryDate}.` : "");
  } else {
    dunningMsg =
      "We still haven't been able to process your RosalyCares membership payment. " +
      `Please update your payment method at ${billingUrl} to avoid an interruption.` +
      (nextRetryDate ? ` Next retry: ${nextRetryDate}.` : "") +
      " If you need a hand, just ask.";
  }

  // Caregiver: one bell + one text per attempt, same words, through the
  // shared account-event path (idempotent on the invoice + attempt).
  if (isCaregiverMember) {
    const { notifyCaregiverAccountEvent } = await import('./notifications/caregiverAccountEvents');
    await notifyCaregiverAccountEvent(userId, 'membership_payment_failed', {
      eventId: `invoice:${invoice.id}:attempt:${attemptCount}`,
      ctx: { attempt: attemptCount, finalAttempt: isFinalAttempt, nextRetry: nextRetryDate ?? undefined },
    }).catch((err) => console.error(`membership_payment_failed notice failed for ${userId}:`, err));
    console.log(`Payment failed for caregiver: ${userId} (attempt ${attemptCount}, final: ${isFinalAttempt})`);
    return;
  }

  // Proactively text the client via Evia
  try {
    const sessionSnap = await admin.firestore()
      .collection("agent_sessions")
      .where("userId", "==", userId)
      .where("optedOut", "==", false)
      .limit(1)
      .get();
    if (!sessionSnap.empty) {
      const clientPhone = sessionSnap.docs[0].id;
      const { sendViaInteractionAgent } = await import("./agents/caraAgent");
      await sendViaInteractionAgent(clientPhone, {
        content:     dunningMsg,
        urgency:     "immediate",
        sourceAgent: "billing",
        canDrop:     false,
        // Billing/legal notice — force SMS for reliable delivery, never iMessage.
        preferredService: "SMS",
      });
    }
  } catch (err) {
    console.error(`handleInvoicePaymentFailed: failed to notify client ${userId}:`, err);
  }

  // In-app notification in addition to SMS
  try {
    const notifBody = isFinalAttempt
      ? 'We were unable to process your membership payment. Your access is at risk — please update your payment method.'
      : `We couldn't process your membership payment (attempt ${attemptCount}).${nextRetryDate ? ` We'll retry on ${nextRetryDate}.` : ' Please update your payment method.'}`;
    await admin.firestore().collection('users').doc(userId).collection('notifications').add({
      userId,
      type: 'membership_payment_failed',
      title: 'Membership Payment Failed',
      body: notifBody,
      isRead: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error(`handleInvoicePaymentFailed: failed to write in-app notification for ${userId}:`, err);
  }

  console.log(`Payment failed for user: ${userId} (attempt ${attemptCount}, final: ${isFinalAttempt})`);
}

/**
 * Handle customer.subscription.created
 */
async function handleSubscriptionCreated(subscription: Stripe.Subscription, eventCreated?: number) {
  const userId = await resolveSubscriptionUserId(subscription);
  if (!userId) return;

  // Save subscription to Firestore (set/merge — an 'updated' delivered first must not be overwritten by an older 'created').
  const subRef = admin.firestore().collection('customers').doc(userId).collection('subscriptions').doc(subscription.id);
  const prev = await subRef.get().catch(() => null);
  if (subscriptionEventIsStale(prev?.data()?.lastEventCreated, eventCreated)) {
    console.info(`handleSubscriptionCreated: stale event for ${subscription.id} (older than the last mirrored) — ignored`);
    return;
  }
  await subRef.set({
      id: subscription.id,
      status: subscription.status,
      price_id: subscription.items.data[0]?.price.id,
      current_period_start: new Date(subscription.current_period_start * 1000),
      current_period_end: new Date(subscription.current_period_end * 1000),
      created: new Date(subscription.created * 1000),
      cancel_at_period_end: subscription.cancel_at_period_end,
      metadata: subscription.metadata,
      ...(typeof eventCreated === 'number' ? { lastEventCreated: eventCreated } : {}),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

  // Update user document. set/merge — the SMS path's users doc may not exist
  // yet when this event races checkout.session.completed.
  await admin.firestore().collection('users').doc(userId).set({
    membershipStatus: subscription.status,
    subscriptionId: subscription.id,
    // Derive from status, NOT hardcoded true: a subscription created
    // 'incomplete'/'past_due' (3DS-pending or API-created before first
    // payment) is NOT paid. A hardcoded true here marks such users paid and
    // trips downstream gates that publish their job / blast caregivers before
    // payment (the exact case aiMatchTriggers gates on subscriptionActive).
    // Self-heals on the next subscription.updated, but must not open the gate
    // in the interim. Matches handleSubscriptionUpdated below.
    subscriptionActive: subscription.status === 'active' || subscription.status === 'trialing',
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  console.log(`Subscription created for user: ${userId}`);
}

/**
 * Handle customer.subscription.updated
 */
async function handleSubscriptionUpdated(subscription: Stripe.Subscription, eventCreated?: number) {
  const userId = await resolveSubscriptionUserId(subscription);
  if (!userId) return;

  // Update subscription in Firestore. set/merge — SMS-created subscriptions
  // have no customers/{uid}/subscriptions doc (that's written by the web
  // flow's created-handler), and update() on a missing doc throws.
  const subRef = admin.firestore().collection('customers').doc(userId).collection('subscriptions').doc(subscription.id);
  const prevSnap = await subRef.get().catch(() => null);
  // Ordering guard (C14): an event older than the last one mirrored is not applied.
  if (subscriptionEventIsStale(prevSnap?.data()?.lastEventCreated, eventCreated)) {
    console.info(`handleSubscriptionUpdated: stale event for ${subscription.id} (older than the last mirrored) — ignored`);
    return;
  }
  const prevCancelScheduled = prevSnap?.data()?.cancel_at_period_end === true;
  const hadRecord = !!prevSnap?.exists;
  await subRef
    .set({
      status: subscription.status,
      current_period_start: new Date(subscription.current_period_start * 1000),
      current_period_end: new Date(subscription.current_period_end * 1000),
      cancel_at_period_end: subscription.cancel_at_period_end,
      canceled_at: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
      ...(typeof eventCreated === 'number' ? { lastEventCreated: eventCreated } : {}),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

  // Update user document
  const userRef = admin.firestore().collection('users').doc(userId);
  await userRef.set({
    membershipStatus: subscription.status,
    subscriptionActive: subscription.status === 'active' || subscription.status === 'trialing',
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  const isCaregiverMember = await mirrorMembershipToCaregiverDoc(userId, subscription.status);

  // The Membership page's two transitions a member could only see by opening
  // the site: cancel scheduled ("Your membership ends on …" + Reactivate) and
  // reactivated ("Next billing date: …"). Fires for the site's buttons, Evia's
  // set_subscription_status AND the Stripe portal alike — the webhook is where
  // every channel meets. Caregivers (2026-09-27): same two events through the
  // shared account-event path (bell + text, once per subscription event).
  if (isCaregiverMember && hadRecord) {
    const isLive = subscription.status === 'active' || subscription.status === 'trialing';
    const { notifyCaregiverAccountEvent } = await import('./notifications/caregiverAccountEvents');
    if (isLive && !prevCancelScheduled && subscription.cancel_at_period_end) {
      await notifyCaregiverAccountEvent(userId, 'membership_cancel_scheduled', { eventId: `sub:${subscription.id}:cancel:${subscription.current_period_end}`, ctx: { date: membershipDay(subscription.current_period_end) } })
        .catch((err) => console.error(`membership_cancel_scheduled notice failed for ${userId}:`, err));
    } else if (isLive && prevCancelScheduled && !subscription.cancel_at_period_end) {
      await notifyCaregiverAccountEvent(userId, 'membership_reactivated', { eventId: `sub:${subscription.id}:reactivated:${subscription.current_period_end}`, ctx: { date: membershipDay(subscription.current_period_end) } })
        .catch((err) => console.error(`membership_reactivated notice failed for ${userId}:`, err));
    }
  }
  if (!isCaregiverMember && hadRecord) {
    const isLive = subscription.status === 'active' || subscription.status === 'trialing';
    if (isLive && !prevCancelScheduled && subscription.cancel_at_period_end) {
      const endsOn = membershipDay(subscription.current_period_end);
      await addMemberBell(userId, 'membership_cancel_scheduled', 'Membership ending',
        `Your RosalyCares membership is set to end on ${endsOn}. You can reactivate anytime from the Membership page.`);
      await textMember(userId,
        `Your RosalyCares membership is set to end on ${endsOn}. You keep everything until then, and you can reactivate anytime — just tell me, or use the Membership page: ${appLink('/client/membership')}`);
    } else if (isLive && prevCancelScheduled && !subscription.cancel_at_period_end) {
      const nextBilling = membershipDay(subscription.current_period_end);
      await addMemberBell(userId, 'membership_reactivated', 'Membership reactivated',
        `Your RosalyCares membership is active again. Next billing date: ${nextBilling}.`);
      await textMember(userId,
        `Welcome back — your RosalyCares membership is active again. Next billing date: ${nextBilling}.`);
    }
  }

  // Repair a stuck Evia SMS session (2026-09-03): agent_sessions.onboardingStep
  // only advances to "complete" via advanceOnboardingStep('payment', ...),
  // which fires from checkout.session.completed ONLY when the checkout was
  // itself created by Evia's own SMS flow (session.metadata.task ===
  // 'client_payment_setup'). A client who finishes membership through the
  // WEBSITE's own checkout instead never gets that call — this webhook
  // (customer.subscription.updated) fires either way, so it's the one place
  // both channels are guaranteed to meet. Left unrepaired, the session stays
  // parked on an early client_* step forever, and any later text the family
  // sends keeps re-firing that step's scripted handler against stale
  // onboarding-time data (see handleClientShowCaregivers's live-location fix,
  // same session). Only flips the routing flag — never re-runs
  // advanceOnboardingStep's own side effects (those already happened for
  // real, through whichever channel the family actually used), and only once
  // identity is ALSO genuinely verified, so a client who did membership first
  // and still owes an identity check is correctly left mid-pipeline.
  if (subscription.status === 'active' || subscription.status === 'trialing') {
    try {
      const userSnap = await userRef.get();
      const identityVerified = userSnap.data()?.identityCheckStatus === 'verified';
      if (identityVerified) {
        const stuckSessionSnap = await admin.firestore()
          .collection('agent_sessions')
          .where('userId', '==', userId)
          .limit(1)
          .get();
        if (!stuckSessionSnap.empty) {
          const stuckDoc = stuckSessionSnap.docs[0];
          const step = stuckDoc.data().onboardingStep as string | undefined;
          const prePaymentClientSteps = [
            'client_confirm_intake', 'client_ask_plan', 'client_payment', 'client_identity',
          ];
          if (step && prePaymentClientSteps.includes(step)) {
            await stuckDoc.ref.update({ onboardingStep: 'complete' });
            console.log(`handleSubscriptionUpdated: resynced stuck onboardingStep (${step} -> complete) for user ${userId}`);
          }
        }
      }
    } catch (err) {
      console.error(`handleSubscriptionUpdated: onboardingStep resync failed for ${userId}:`, err);
    }
  }

  console.log(`Subscription updated for user: ${userId}`);
}

/**
 * Handle customer.subscription.deleted
 */
async function handleSubscriptionDeleted(subscription: Stripe.Subscription, eventCreated?: number) {
  const userId = await resolveSubscriptionUserId(subscription);
  if (!userId) return;

  // Update subscription in Firestore. set/merge — see handleSubscriptionUpdated.
  // A deletion is terminal: it is mirrored even when an 'updated' with a later
  // clock was seen (Stripe's canceled state is what a retrieve would return).
  await admin.firestore()
    .collection('customers')
    .doc(userId)
    .collection('subscriptions')
    .doc(subscription.id)
    .set({
      status: 'canceled',
      canceled_at: new Date(),
      ...(typeof eventCreated === 'number' ? { lastEventCreated: eventCreated } : {}),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

  // Update user document
  await admin.firestore().collection('users').doc(userId).set({
    membershipStatus: 'canceled',
    subscriptionActive: false,
    subscriptionId: null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  // Caregiver webapp reads the caregivers doc — surfaces the "Membership
  // canceled" card with the reactivate CTA. Returns false for clients (no doc).
  const isCaregiverMember = await mirrorMembershipToCaregiverDoc(userId, 'canceled');

  // Caregiver (2026-09-27): the record flip to 'canceled' above is announced
  // by onCaregiverAccountChange (bell + text, once) — nothing more here.
  if (isCaregiverMember) {
    console.log(`Subscription canceled for caregiver: ${userId}`);
    return;
  }

  // Proactively text via Evia — this used to be silent (in-app notice only),
  // so a client whose membership fully lapsed had no way to find out unless
  // they happened to open the website. Mirrors the same dunning pattern
  // handleInvoicePaymentFailed already uses.
  try {
    const sessionSnap = await admin.firestore()
      .collection("agent_sessions")
      .where("userId", "==", userId)
      .where("optedOut", "==", false)
      .limit(1)
      .get();
    if (!sessionSnap.empty) {
      const phone = sessionSnap.docs[0].id;
      const billingUrl = appLink(isCaregiverMember ? "/care-provider/settings" : "/client/membership");
      const { sendViaInteractionAgent } = await import("./agents/caraAgent");
      await sendViaInteractionAgent(phone, {
        content:
          "Your RosalyCares membership has been cancelled. " +
          `You can reactivate anytime at ${billingUrl}. If you need a hand, just ask.`,
        urgency:     "immediate",
        sourceAgent: "billing",
        canDrop:     false,
        // Billing/legal notice — force SMS for reliable delivery, never iMessage.
        preferredService: "SMS",
      });
    }
  } catch (err) {
    console.error(`handleSubscriptionDeleted: failed to notify ${userId}:`, err);
  }

  await admin.firestore().collection('users').doc(userId).collection('notifications').add({
    userId,
    type: 'membership_cancelled',
    title: 'Membership Cancelled',
    body: 'Your RosalyCares membership has been cancelled.',
    isRead: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  console.log(`Subscription canceled for user: ${userId}`);
}

/**
 * Get user's subscription details
 */
export const getSubscriptionDetails = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const userId = context.auth.uid;

  try {
    // The live record — ONE rule with the site's getSubscriptionStatus /
    // listenToSubscriptionStatus and Evia's Membership section / page
    // (utils/liveSubscription.ts, 2026-10-11): active, trialing AND Stripe's
    // retry states past_due / payment_failed, most recent wins.
    const subscriptions = await admin.firestore()
      .collection('customers')
      .doc(userId)
      .collection('subscriptions')
      .where('status', 'in', [...LIVE_SUBSCRIPTION_STATUSES])
      .get();

    const subscription = pickLiveSubscription(subscriptions.docs.map(d => d.data()));
    if (!subscription) {
      return { hasSubscription: false };
    }

    return {
      hasSubscription: true,
      subscription: {
        id: subscription.id,
        status: subscription.status,
        currentPeriodEnd: subscription.current_period_end?.toDate(),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        priceId: subscription.price_id,
      },
    };
  } catch (error) {
    console.error('Error getting subscription details:', error);
    throw new functions.https.HttpsError('internal', 'Failed to get subscription details');
  }
});

/**
 * Live check of whether the client actually has a usable payment method on
 * file — NOT the same as customers/{uid}.stripeCustomerId existing, which
 * gets written the moment checkout STARTS, before any card is entered. A
 * client who abandons checkout before submitting a card, or whose card was
 * later removed via the Billing Portal, would still have a stripeCustomerId
 * in Firestore with no actual charge-able card. This asks Stripe directly,
 * live, every call — no webhook/trigger needed, this is purely a read for
 * whoever is looking at the Payments page right now (Hamse, 2026-08-23).
 */
// The Payment Method tab's "Card on file" check (Payments.tsx → v1-getPaymentMethodStatus),
// shared with Evia's get_payment_update_link so both read the same thing.
export async function getPaymentMethodStatusFor(userId: string): Promise<{ hasCard: boolean; brand?: string | null; last4?: string | null }> {
  const customerDoc = await admin.firestore().collection('customers').doc(userId).get();
  const customerId = customerDoc.data()?.stripeCustomerId as string | undefined;
  if (!customerId) return { hasCard: false };

  const customer = await stripe.customers.retrieve(customerId, {
    expand: ['invoice_settings.default_payment_method'],
  });
  if (customer.deleted) return { hasCard: false };

  let pm = customer.invoice_settings?.default_payment_method as Stripe.PaymentMethod | string | null | undefined;
  if (!pm || typeof pm === 'string') {
    const methods = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 1 });
    pm = methods.data[0];
  }
  if (!pm || typeof pm === 'string') return { hasCard: false };

  return {
    hasCard: true,
    brand: pm.card?.brand ?? null,
    last4: pm.card?.last4 ?? null,
  };
}

/**
 * Test accounts only (founders, 2026-12-18): an admin sets `users/{uid}.noCardNeeded` so a booking request
 * goes out with no card on file. Only an admin can set it (firestore.rules). Visits on such an account
 * cannot be charged: the visit payment fails as it does for any family with no card.
 */
export async function noCardNeededFor(userId: string): Promise<boolean> {
  const snap = await admin.firestore().collection('users').doc(userId).get();
  return snap.data()?.noCardNeeded === true;
}

export const getPaymentMethodStatus = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }
  try {
    const [status, noCardNeeded] = await Promise.all([
      getPaymentMethodStatusFor(context.auth.uid),
      noCardNeededFor(context.auth.uid),
    ]);
    return { ...status, noCardNeeded };
  } catch (error) {
    console.error('Error getting payment method status:', error);
    throw new functions.https.HttpsError('internal', 'Failed to get payment method status');
  }
});

/**
 * Cancel subscription
 */
// Shared core (2026-08-31, Membership page audit) — Evia's cancel_subscription
// MCP tool used to reimplement this exact Stripe call+lookup separately, which
// meant a future change here (extra validation, refund handling, etc.)
// wouldn't automatically apply to the SMS path. Both now call this one
// function. Deliberately writes NOTHING to Firestore itself — matches the
// website's own behavior exactly: the customer.subscription.updated webhook
// (handleSubscriptionUpdated) is the single source of truth for
// membershipStatus/subscriptionActive, whether the cancel came from the site
// or from Evia.
export interface CancelSubscriptionResult { alreadyCancelling?: boolean; cancelled?: boolean; periodEnd: string | null; subId?: string }
export async function cancelSubscriptionForUser(userId: string): Promise<CancelSubscriptionResult> {
  // The live record = the ONE rule (utils/liveSubscription.ts, 2026-10-11): a
  // member whose payment Stripe is retrying (past_due / payment_failed) can
  // still cancel — that subscription IS the live one.
  const subsSnap = await admin.firestore()
    .collection('customers').doc(userId).collection('subscriptions')
    .where('status', 'in', [...LIVE_SUBSCRIPTION_STATUSES]).get();
  const picked = pickLiveSubscription(subsSnap.docs.map((d) => ({ __id: d.id, ...d.data() })));
  if (!picked) throw new Error('No active subscription found');
  const subDoc  = { id: picked.__id as string };
  const subData = picked as Record<string, unknown>;
  const periodEnd = (subData.current_period_end as admin.firestore.Timestamp | undefined)?.toDate?.()?.toISOString?.() ?? null;
  if (subData.cancel_at_period_end === true) return { alreadyCancelling: true, periodEnd };
  await stripe.subscriptions.update(subDoc.id, { cancel_at_period_end: true });
  return { cancelled: true, periodEnd, subId: subDoc.id };
}

export const cancelSubscription = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  try {
    const result = await cancelSubscriptionForUser(context.auth.uid);
    return { success: true, ...result };
  } catch (error: any) {
    if (error instanceof Error && error.message === 'No active subscription found') {
      throw new functions.https.HttpsError('not-found', error.message);
    }
    console.error('Error canceling subscription:', error);
    throw new functions.https.HttpsError('internal', 'Failed to cancel subscription');
  }
});

/**
 * Create a Stripe Identity verification session and return the hosted URL.
 * Client should redirect the browser to `url`; Stripe sends the user back to
 * `returnUrl` once they finish (or abandon) the flow.
 */
export const createIdentityVerificationSession = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const userId = context.auth.uid;
  const { returnUrl } = data as { returnUrl?: string };

  if (!returnUrl || typeof returnUrl !== 'string') {
    throw new functions.https.HttpsError('invalid-argument', 'returnUrl is required');
  }

  try {
    // 2026-09-19 (founder): the same Stripe Identity check as Evia's text link —
    // government ID photo + selfie ('document'), not the records-only
    // 'id_number' lookup this button used to request.
    const session = await stripe.identity.verificationSessions.create({
      type: 'document',
      metadata: { firebaseUID: userId },
      return_url: returnUrl,
    });

    await admin.firestore().collection('users').doc(userId).set({
      identityCheckStatus: 'processing',
      stripeIdentityVerificationId: session.id,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    return { id: session.id, url: session.url, clientSecret: session.client_secret };
  } catch (error: any) {
    console.error('Error creating identity verification session:', error);
    throw new functions.https.HttpsError('internal', error.message || 'Failed to create verification session');
  }
});

/**
 * Handle Stripe Identity webhook events — mirror session status onto the user doc
 * so the client can unblock gated actions as soon as the webhook lands.
 */
// 2026-09-20: a gate cleared from the SITE (identity button / plan modal) used to
// advance Evia's conversation only when the family next texted (the awaiting
// steps re-check live state). Now the webhook finds the session by uid and
// advances it at once, so the family gets the next text the moment it clears.
export async function advanceEviaSessionForUid(userId: string, awaitingStep: string, task: string, taskData: string): Promise<void> {
  try {
    const q = await admin.firestore().collection('agent_sessions').where('userId', '==', userId).limit(1).get();
    const sess = q.docs[0];
    if (!sess || sess.data().onboardingStep !== awaitingStep) return;
    const { advanceOnboardingStep } = await import('./agents/onboardingConversation');
    await advanceOnboardingStep(sess.id, task as any, taskData);
  } catch (err) {
    console.error(`advanceEviaSessionForUid(${task}) failed:`, err);
  }
}

async function handleIdentityVerificationEvent(session: Stripe.Identity.VerificationSession) {
  const userId = session.metadata?.firebaseUID;
  const phone  = session.metadata?.phone;

  const statusMap: Record<string, string> = {
    verified:       'verified',
    processing:     'processing',
    requires_input: 'requires_input',
    canceled:       'canceled',
  };
  const status = statusMap[session.status] || session.status;

  // Name binding (2026-10-24): the name on the ID document must match the account name, else the
  // verification is HELD (identityCheckStatus "name_review" + admin alert + the person told) until the
  // team decides from the admin page (nameBinding.applyNameDecision then applies the verified state).
  if (status === 'verified') {
    try {
      const uidForName = userId ?? (phone ? ((await admin.firestore().collection('agent_sessions').doc(phone).get()).data()?.userId as string | undefined) : undefined);
      if (uidForName) {
        const full = await stripe.identity.verificationSessions.retrieve(session.id, { expand: ['verified_outputs'] });
        const vo = full.verified_outputs;
        const vf = String(vo?.first_name ?? '').trim();
        const vl = String(vo?.last_name ?? '').trim();
        if (vf || vl) {
          const nb = await import('./nameBinding');
          const usersRef = admin.firestore().collection('users').doc(uidForName);
          const u = (await usersRef.get()).data() ?? {};
          const account = (u.firstName || u.lastName)
            ? { first: String(u.firstName ?? ''), last: String(u.lastName ?? '') }
            : nb.splitAccountName(u.name ?? u.displayName);
          if (!nb.namesMatch(account, { first: vf, last: vl })) {
            await usersRef.set({ identityCheckStatus: 'name_review', stripeIdentityVerificationId: session.id, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
            if ((u.nameReview as { status?: string } | undefined)?.status !== 'mismatch') {
              await nb.holdNameMismatch({
                uid: uidForName, role: 'client', source: 'stripe_identity', phone: typeof u.phone === 'string' ? u.phone : phone,
                accountName: nb.fullName(account.first, account.last), verifiedFirst: vf, verifiedLast: vl,
              });
            }
            console.log(`Identity verification held for name review: user ${uidForName}`);
            return;
          }
          await usersRef.set({ nameLocked: true, verifiedLegalName: nb.fullName(vf, vl) }, { merge: true });
        }
      }
    } catch (err) {
      console.error('identity name binding failed (non-fatal, verifying as before):', err instanceof Error ? err.message : err);
    }
  }

  // ── iMessage onboarding flow (phone metadata, no firebaseUID yet) ──────────
  if (phone) {
    const { advanceOnboardingStep } = await import('./agents/onboardingConversation');
    const { sendToPhone }           = await import('./linq/client');

    if (status === 'verified') {
      try {
        await advanceOnboardingStep(phone, 'identity', '');
      } catch (err) {
        console.error('advanceOnboardingStep(identity) error:', err);
      }
      // Clear the identity-gate-skipped flag (set when session creation once
      // failed and the flow fell back to payment) — the user is verified now.
      await admin.firestore().collection('agent_sessions').doc(phone).set({
        onboardingData: {
          needsIdentityVerification: false,
          identityVerifiedAt: new Date().toISOString(),
        },
      }, { merge: true }).catch((err: unknown) => console.error('clear needsIdentityVerification error:', err));
    } else if (status === 'requires_input' || status === 'canceled') {
      // Let the client retry — send a FRESH link (the original may have scrolled
      // off or been consumed), not just "tap the link above".
      await sendToPhone(phone,
        "Hmm, that ID check didn't go through — it happens. Here's a fresh link to try again:"
      ).catch((err: unknown) => console.error('identity retry message error:', err));
      try {
        const { sendOnboardingLink } = await import('./agents/onboardingConversation');
        await sendOnboardingLink(phone, 'client_identity');
      } catch (err) {
        console.error('identity retry link error:', err);
      }
    }
    // Don't return — also update Firestore users doc if firebaseUID is present
  }

  // ── Firebase user doc update (web-app flow or post-auth iMessage users) ─────
  if (!userId) {
    if (!phone) console.warn('Identity session missing both firebaseUID and phone metadata:', session.id);
    return;
  }

  const update: Record<string, unknown> = {
    identityCheckStatus:           status,
    stripeIdentityVerificationId:  session.id,
    updatedAt:                     admin.firestore.FieldValue.serverTimestamp(),
  };
  if (status === 'verified') {
    update.identityVerifiedAt = admin.firestore.FieldValue.serverTimestamp();
  }

  await admin.firestore().collection('users').doc(userId).set(update, { merge: true });
  if (!phone && status === 'verified') await advanceEviaSessionForUid(userId, 'client_awaiting_identity', 'identity', '');
  console.log(`Identity verification ${status} for user: ${userId}`);
}

/**
 * Confirm a shift charge actually settled. The inline `processShiftPayment`
 * call awaits paymentIntents.create with confirm:true, but Stripe can still
 * return a 'requires_action' / 'processing' status for 3DS or fraud holds.
 * This webhook is the authoritative signal that the money actually moved.
 */
async function handleShiftPaymentIntentSucceeded(intent: Stripe.PaymentIntent) {
  const appointmentId = intent.metadata?.appointmentId
    || intent.metadata?.shiftHoursId;
  if (!appointmentId) return; // Not a shift charge — ignore.

  const ref = admin.firestore().collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const shift = snap.data()!;
  const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
  const intentGeneration = Math.max(1, Number(intent.metadata?.paymentGeneration ?? 1));
  if (intentGeneration !== generation || (shift.stripeChargeId && shift.stripeChargeId !== intent.id)) {
    console.warn(`Ignoring stale shift payment success for ${appointmentId}`, { intentId: intent.id, intentGeneration, generation });
    return;
  }

  await ref.update({
    chargeConfirmedAt: admin.firestore.FieldValue.serverTimestamp(),
    stripeChargeStatus: 'succeeded',
  });

  // The charge has actually settled — complete the payout for a shift that was
  // held in 'charge_pending' because its charge settled asynchronously.
  // Idempotent: a shift already 'paid' is a no-op, and the transfer
  // idempotency key guards a duplicate webhook delivery. Dynamic import avoids
  // a module-load cycle between stripe.ts and shiftHours.ts.
  try {
    const { completeShiftPaymentAfterCharge } = await import('./shiftHours');
    await completeShiftPaymentAfterCharge(appointmentId, intent.id, intentGeneration);
  } catch (err) {
    console.error(`completeShiftPaymentAfterCharge failed for ${appointmentId}:`, err);
  }
}

async function handleShiftPaymentIntentFailed(intent: Stripe.PaymentIntent) {
  const appointmentId = intent.metadata?.appointmentId
    || intent.metadata?.shiftHoursId;
  if (!appointmentId) return;

  const ref = admin.firestore().collection('shiftHours').doc(appointmentId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const shift = snap.data()!;
  const generation = Math.max(1, Number(shift.paymentGeneration ?? 1));
  const intentGeneration = Math.max(1, Number(intent.metadata?.paymentGeneration ?? 1));
  if (intentGeneration !== generation || (shift.stripeChargeId && shift.stripeChargeId !== intent.id)) {
    console.warn(`Ignoring stale shift payment failure for ${appointmentId}`, { intentId: intent.id, intentGeneration, generation });
    return;
  }

  const reason = intent.last_payment_error?.message || 'payment_intent.payment_failed';
  let transferReversed = false;
  let transferReversalFailed = false;

  // If a payout already went out (charge had settled, transfer was created) and
  // the charge LATER failed, the caregiver was paid from money we never
  // collected. Reverse the transfer; if reversal fails, escalate to admins —
  // never leave an un-reversed payout silently.
  if (shift.stripeTransferId) {
    try {
      const { reverseShiftTransfer } = await import('./shiftHours');
      await reverseShiftTransfer(appointmentId, shift);
      await ref.update({
        reversedStripeTransferId: shift.stripeTransferId,
        stripeTransferReversedAt: new Date().toISOString(),
        stripeTransferId: admin.firestore.FieldValue.delete(),
        stripeChargeId: admin.firestore.FieldValue.delete(),
        paymentGeneration: generation + 1,
        paymentAttemptCount: 0,
        nextPaymentAttemptAt: new Date().toISOString(),
        paymentHistory: admin.firestore.FieldValue.arrayUnion({
          generation,
          paymentIntentId: intent.id,
          transferId: shift.stripeTransferId,
          outcome: 'reversed_after_charge_failure',
          at: new Date().toISOString(),
        }),
      });
      transferReversed = true;
    } catch (err) {
      transferReversalFailed = true;
      console.error(`reverseShiftTransfer failed for ${appointmentId}:`, err);
      await admin.firestore().collection('admin_alerts').add({
        type: 'transfer_reversal_failed',
        appointmentId,
        caregiverId: shift.caregiverId ?? null,
        stripeTransferId: shift.stripeTransferId,
        errorMessage: err instanceof Error ? err.message : String(err),
        createdAt: new Date().toISOString(),
        resolved: false,
        severity: 'high',
      });
    }
  }

  const retryAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await ref.update({
    status: transferReversalFailed ? 'requires_admin_review' : 'payment_failed',
    stripeFailureReason: reason,
    stripeChargeStatus: 'failed',
    nextPaymentAttemptAt: transferReversalFailed ? null : retryAt,
    autoApproveAt: transferReversalFailed ? null : shift.autoApproveAt ?? null,
    updatedAt: new Date().toISOString(),
  });

  const { shiftPaymentOperationKey, updateShiftPaymentOperation } = await import('./billing/paymentOperation');
  const operationKey = shiftPaymentOperationKey(appointmentId, generation);
  if (transferReversalFailed) {
    await updateShiftPaymentOperation(operationKey, 'requires_admin_review', {
      providerOperationId: intent.id,
      nextAttemptAt: null,
      lastErrorCode: 'transfer_reversal_failed',
    });
  } else if (transferReversed) {
    await updateShiftPaymentOperation(operationKey, 'completed', {
      providerOperationId: intent.id,
      outcome: 'reversed_after_charge_failure',
    });
  } else {
    await updateShiftPaymentOperation(operationKey, 'retry', {
      providerOperationId: intent.id,
      nextAttemptAt: retryAt,
      lastErrorCode: 'payment_intent_failed',
    });
  }
}

/**
 * Reactivate subscription
 */
// Shared core, same reasoning as cancelSubscriptionForUser above. Note the
// query is by `cancel_at_period_end==true` alone (no status filter) — this is
// the site's own original query; Evia's tool used to query by
// status in [active,trialing] first instead, a subtly different lookup now
// unified onto this one.
export interface ReactivateSubscriptionResult { reactivated: boolean; periodEnd: string | null }
export async function reactivateSubscriptionForUser(userId: string): Promise<ReactivateSubscriptionResult> {
  const subsSnap = await admin.firestore()
    .collection('customers').doc(userId).collection('subscriptions')
    .where('cancel_at_period_end', '==', true).limit(1).get();
  if (subsSnap.empty) throw new Error('No canceled subscription found');
  const subDoc  = subsSnap.docs[0];
  const subData = subDoc.data();
  await stripe.subscriptions.update(subDoc.id, { cancel_at_period_end: false });
  const periodEnd = (subData.current_period_end as admin.firestore.Timestamp | undefined)?.toDate?.()?.toISOString?.() ?? null;
  return { reactivated: true, periodEnd };
}

export const reactivateSubscription = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  try {
    const result = await reactivateSubscriptionForUser(context.auth.uid);
    return { success: true, ...result };
  } catch (error: any) {
    if (error instanceof Error && error.message === 'No canceled subscription found') {
      throw new functions.https.HttpsError('not-found', error.message);
    }
    console.error('Error reactivating subscription:', error);
    throw new functions.https.HttpsError('internal', 'Failed to reactivate subscription');
  }
});

/**
 * Create a Stripe Billing Portal session for a caregiver to manage their
 * membership subscription (update card, view invoices, cancel).
 */
export const createCaregiverBillingPortalSession = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const userId = context.auth.uid;
  const returnUrl = (data as any)?.returnUrl || appLink('/care-provider/payments');

  try {
    // Shared with Evia's MANAGE MEMBERSHIP (caregiverMembershipBilling.ts).
    let url: string;
    try {
      url = await createCaregiverBillingPortalUrl(stripe, userId, returnUrl);
    } catch (err) {
      if (err instanceof NoBillingAccountError) throw new functions.https.HttpsError('not-found', err.message);
      throw err;
    }
    const session = { url };
    return { url: session.url };
  } catch (error: any) {
    if (error instanceof functions.https.HttpsError) throw error;
    console.error('Error creating billing portal session:', error);
    throw new functions.https.HttpsError('internal', 'Failed to open billing portal');
  }
});

/**
 * "Add a card" for a family that has none: a Stripe Checkout session in SETUP mode (no charge). The card that
 * lands is made the customer's default by handlePaymentMethodAttached below, which is what visit payments read.
 * Used by the site's booking forms ("Add a card to send this booking") and the Payments page.
 */
export async function createCardSetupUrlFor(userId: string, returnPath = "/client/payments"): Promise<string> {
  const db = admin.firestore();
  const custRef = db.collection("customers").doc(userId);
  let customerId = (await custRef.get()).data()?.stripeCustomerId as string | undefined;
  if (!customerId) {
    const userData = (await db.collection("users").doc(userId).get()).data() ?? {};
    const customer = await stripe.customers.create({
      ...(userData.email ? { email: userData.email as string } : {}),
      ...(userData.phone ? { phone: userData.phone as string } : {}),
      metadata: { firebaseUID: userId },
    });
    customerId = customer.id;
    await custRef.set({ stripeCustomerId: customerId, createdAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  }
  const session = await stripe.checkout.sessions.create({
    mode: "setup",
    payment_method_types: ["card"],
    customer: customerId,
    success_url: appLink(`${returnPath}${returnPath.includes("?") ? "&" : "?"}card=added`),
    cancel_url: appLink(returnPath),
    metadata: { task: "client_card_setup", firebaseUID: userId },
  });
  if (!session.url) throw new Error("Stripe returned no checkout URL");
  return session.url;
}

export const createCardSetupSession = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "User must be authenticated");
  }
  const raw = typeof (data as any)?.returnPath === "string" ? ((data as any).returnPath as string) : "/client/payments";
  // Only a path on this site (never an absolute URL) so the redirect can't be pointed elsewhere.
  const returnPath = raw.startsWith("/") && !raw.startsWith("//") ? raw.slice(0, 200) : "/client/payments";
  try {
    return { url: await createCardSetupUrlFor(context.auth.uid, returnPath) };
  } catch (error) {
    console.error("Error creating card setup session:", error);
    throw new functions.https.HttpsError("internal", "Could not open the card form");
  }
});

// ── Auto-retry booking tasks when client adds a payment method ────────────────

async function handlePaymentMethodAttached(pm: Stripe.PaymentMethod): Promise<void> {
  const customerId = typeof pm.customer === "string" ? pm.customer : pm.customer?.id;
  if (!customerId) return;

  // Make the attached card the customer's default invoice payment method when
  // none is set yet. This is the linchpin of off-session shift charging:
  // processShiftPayment (shiftHours.ts) reads
  // customer.invoice_settings.default_payment_method, but neither subscription-
  // mode nor setup-mode Checkout sets that field automatically — subscription
  // mode only sets subscription.default_payment_method, and setup mode sets
  // nothing customer-level. Without this, a client who successfully added a card
  // would still hit "Client has no default payment method" and every shift would
  // fail to charge. Runs for ALL attaches (before the booking-task early-return)
  // and is idempotent — we never overwrite an existing default.
  try {
    const customer = await stripe.customers.retrieve(customerId);
    if (
      !customer.deleted &&
      !customer.invoice_settings?.default_payment_method &&
      !customer.default_source
    ) {
      await stripe.customers.update(customerId, {
        invoice_settings: { default_payment_method: pm.id },
      });
      console.log(`[handlePaymentMethodAttached] set default payment method ${pm.id} for customer ${customerId}`);
    }
  } catch (err) {
    console.error(`[handlePaymentMethodAttached] failed to set default payment method for ${customerId}:`, err);
  }

  // 2026-09-17: the follow-up that used to finalize an agent_tasks booking in
  // "pending_payment_setup" is gone with the Evia-only booking pipeline — the
  // site never nudged a card on booking acceptance; billing runs off shifts.
}
