import { stripeService as externalStripeService } from './stripeService';
import { swallow, reportError } from '../utils/reportError';
import { replaceAddressIn } from '../utils/addressReplace';
import { checkRateLimit, RATE_LIMITS } from './rateLimit';

import firebase, { auth, db, functions, storage, isConfigured, setActingAuthUser } from '../lib/firebase';

// ── Admin assist: acting for a person (2026-10-22) ───────────────────────────
// While an admin uses a person's own pages for them (after the person's texted
// YES — see context/CareConnexContext.tsx startActingFor), the site acts as that
// person: reads and writes keyed by effectiveUid(), and every acted write is
// recorded through adminAssistQueue (type "acted") so the server logs it under
// the admin's name and tells the person by text + bell. firestore.rules lets the
// admin write as the person only while adminAssist/{uid} holds an open window.
export interface ActingContext {
    uid: string;
    role: 'client' | 'caregiver';
    name: string;
    adminUid: string;
    adminName: string;
    until: string;
    /** "act" = inside the person's YES window (writes allowed, recorded, texted); "view" = look only (2026-10-22). */
    mode?: 'act' | 'view';
    /** The person's identity, once their profile is loaded (context/CareConnexContext.tsx). */
    email?: string | null;
    photoURL?: string | null;
    phone?: string | null;
}
let actingContext: ActingContext | null = null;
export function setActingContext(ctx: ActingContext | null): void {
    actingContext = ctx;
    setActingAuthUser(ctx ? { uid: ctx.uid, displayName: ctx.name, email: ctx.email ?? null, photoURL: ctx.photoURL ?? null, phoneNumber: ctx.phone ?? null } : null);
}
/** True while an admin is only LOOKING at a person's pages (no YES): nothing is saved, nothing is texted. */
export function isViewingOnly(): boolean { return actingContext?.mode === 'view'; }
/** admin_alerts types that are emergencies: shown on Admin › Emergencies, not the Alerts list. */
export const EMERGENCY_ALERT_TYPES = ['emergency', 'cara_medical_emergency', 'crisis_notify_requested'];

export const VIEW_ONLY_MESSAGE = "You're viewing this person's pages. To make a change, ask them for a YES from their admin page first.";
/** The message a link-only step shows when an admin is acting (payment, identity, payouts stay with the person). */
export const ACTING_LINK_ONLY_MESSAGE = "This step stays with the person. Send them the link from their admin page instead.";
export function getActingContext(): ActingContext | null { return actingContext; }
/** The uid the site acts as: the person an admin is acting for, else the signed-in user. */
export function effectiveUid(): string | undefined {
    return actingContext?.uid ?? auth?.currentUser?.uid ?? undefined;
}
/** While acting: record what the team just did for the person (audit entry + the person is told). No-op otherwise. */
export async function recordActedForPerson(kind: string, summary: string, extra?: Record<string, unknown>): Promise<void> {
    if (!actingContext || actingContext.mode === 'view' || !isConfigured || !db) return;
    try {
        await db.collection('adminAssistQueue').add({
            type: 'acted',
            uid: actingContext.uid,
            role: actingContext.role,
            adminUid: actingContext.adminUid,
            adminName: actingContext.adminName,
            kind,
            summary,
            ...(extra ? { extra } : {}),
            createdAt: new Date().toISOString(),
            processedAt: null,
            error: null,
        });
    } catch (err) {
        console.warn('recordActedForPerson failed (the change itself is saved):', err);
    }
}
import { DEFAULT_CAREGIVER_AVATAR } from '../constants';
import { geocodeAddress, GeoPrecision } from '../utils/geocode';
import { UNBOOKABLE_BG_STATUSES } from '../utils/caregiverEligibility';

// A family-facing "Evia Activity" entry (projection of an allow-listed audit
// event; see functions/src/agents/activityFeedMap.ts). PII-free by construction.
export interface AgentActivityItem {
    id: string;
    eventType: string;
    description: string;
    timestamp?: string;
}

// ==========================================
// RATE LIMITING / DEBOUNCING UTILITIES
// ==========================================

interface DebouncedFunction<T extends (...args: any[]) => any> {
    (...args: Parameters<T>): ReturnType<T>;
    cancel: () => void;
    flush: () => ReturnType<T> | undefined;
}

function debounce<T extends (...args: any[]) => any>(
    func: T,
    wait: number,
    immediate: boolean = false
): DebouncedFunction<T> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let lastArgs: Parameters<T> | null = null;
    let lastThis: any = null;
    let result: ReturnType<T> | undefined;

    const later = () => {
        timeout = null;
        if (!immediate && lastArgs) {
            result = func.apply(lastThis, lastArgs);
            lastArgs = null;
            lastThis = null;
        }
    };

    const debounced = function (this: any, ...args: Parameters<T>): ReturnType<T> {
        lastArgs = args;
        lastThis = this;

        const callNow = immediate && !timeout;

        if (timeout) {
            clearTimeout(timeout);
        }

        timeout = setTimeout(later, wait);

        if (callNow) {
            result = func.apply(lastThis, lastArgs);
            lastArgs = null;
            lastThis = null;
        }

        return result as ReturnType<T>;
    };

    debounced.cancel = () => {
        if (timeout) {
            clearTimeout(timeout);
        }
        timeout = null;
        lastArgs = null;
        lastThis = null;
    };

    debounced.flush = () => {
        if (timeout) {
            clearTimeout(timeout);
            timeout = null;
            if (lastArgs) {
                result = func.apply(lastThis, lastArgs);
                lastArgs = null;
                lastThis = null;
            }
        }
        return result;
    };

    return debounced as DebouncedFunction<T>;
}

// Pending promises tracker for deduplication
const pendingPromises = new Map<string, Promise<any>>();

// Legacy local rate limiting - DEPRECATED
// Use the imported checkRateLimit from './rateLimit' for proper distributed rate limiting
const legacyRateLimitMap = new Map<string, string>();
const LEGACY_RATE_LIMIT_WINDOW_MS = 5000;
const LEGACY_RATE_LIMIT_MAX_ATTEMPTS = 3;

/**
 * @deprecated Use checkRateLimit from './rateLimit' for proper distributed rate limiting
 * Local rate limit check - only used as fallback
 */
function checkLocalRateLimit(key: string): string | null {
  const now = Date.now();
  const windowStart = now - LEGACY_RATE_LIMIT_WINDOW_MS;
  
  let attempts: number[] = [];
  const existing = legacyRateLimitMap.get(key);
  
  if (existing) {
    const stored = String(existing).split(',').map(Number).filter(t => t > windowStart);
    attempts = stored;
  }
  
  if (attempts.length >= LEGACY_RATE_LIMIT_MAX_ATTEMPTS) {
    const oldestAttempt = attempts[0];
    const timeToWait = Math.ceil((oldestAttempt + LEGACY_RATE_LIMIT_WINDOW_MS - now) / 1000);
    return `Too many requests. Please wait ${timeToWait} seconds before trying again.`;
  }
  
  attempts.push(now);
  legacyRateLimitMap.set(key, attempts.join(','));
  
  return null;
}

/**
 * @deprecated Use clearRateLimit from './rateLimit'
 */
function clearLocalRateLimit(key: string): void {
  legacyRateLimitMap.delete(key);
}

function dedupePromise<T>(key: string, factory: () => Promise<T>): Promise<T> {
    if (pendingPromises.has(key)) {
        return pendingPromises.get(key) as Promise<T>;
    }

    const promise = factory().finally(() => {
        pendingPromises.delete(key);
    });

    pendingPromises.set(key, promise);
    return promise;
}
import { Caregiver, Appointment, Review, Thread, DirectMessage, Senior, CarePlan, AppNotification, BackgroundCheckData, AdminUser, MatchFeedback, Invoice, JobPost } from '../types';
import { errorHandler } from './errorHandler';
import { validators, isFirebaseError, getSafeErrorMessage, normalizePhoneNumber, sanitizeString } from '../utils/validation';
import { sanitizeMessage, sanitizeName, sanitizeBio, sanitizePlainText } from '../utils/sanitize';
import { storageService } from './storageService';

// Email/password and Google auth were retired with the phone-only login
// cutover (docs/plans/2026-07-02-001-feat-cara-web-chat-phone-login-plan.md).
// Login is phone OTP at /login; signup is the phone-first /start flow.
// Coerce legacy server-written job_posts docs (Evia pre-2026-07-10) into the
// web JobPost render contract: those docs carried `location` as an OBJECT
// (crashes JSX), `summary` instead of `title`, `hourlyRate` instead of `rate`,
// and no `date` mirror. New writes go through functions'
// agents/jobPostContract.ts (buildWebJobPostDoc), so this is purely a defense
// for docs already in Firestore. Exported for the Job Board's
// direct-collection reads.
export const normalizeJobPost = (raw: any): JobPost => {
    const j: any = { ...raw };
    if (j.location && typeof j.location === 'object') {
        if (j.lat == null && j.location.lat != null) j.lat = j.location.lat;
        if (j.lng == null && j.location.lng != null) j.lng = j.location.lng;
        j.location = [j.location.city ?? j.city, j.zipCode].filter(Boolean).join(', ');
    }
    if (!j.title) j.title = j.summary || 'Care needed';
    if (j.rate == null) {
        if (typeof j.hourlyRate === 'number') j.rate = j.hourlyRate;
        else { j.rate = 0; j.rateFlexible = j.rateFlexible ?? true; }
    }
    if (!j.date && j.startDate) j.date = j.startDate;
    if (!j.careTypes && Array.isArray(j.requirements)) j.careTypes = j.requirements;
    if (Array.isArray(j.schedule?.days) && !j.daysOfWeek && j.schedule.days.length) j.daysOfWeek = j.schedule.days;
    return j as JobPost;
};

// Coerce the canonical care_plans/{clientUid} doc into the web CarePlan shape.
// Evia's update_care_plan tool may append plain strings to the array fields;
// the web UI needs { id, name, … } items. Extra Evia-only fields (careNeeds,
// dietaryNotes, doctorContacts, specialInstructions, notes) are passed through
// via the spread so a web save round-trips them unchanged.
const normalizeCarePlan = (data: any): CarePlan => {
    const arr = (v: any): any[] => (Array.isArray(v) ? v : []);
    const withId = (item: any, i: number, prefix: string) =>
        item && typeof item === 'object'
            ? { ...item, id: item.id || `${prefix}_${i}` }
            : null;
    return {
        ...data,
        medications: arr(data?.medications).map((m, i) =>
            withId(m, i, 'med') ?? { id: `med_${i}`, name: String(m), dosage: '', frequency: '' }),
        emergencyContacts: arr(data?.emergencyContacts).map((c, i) =>
            withId(c, i, 'contact') ?? { id: `contact_${i}`, name: String(c), relation: '', phone: '', isPrimary: false }),
        dailyRoutine: arr(data?.dailyRoutine).map((t, i) =>
            withId(t, i, 'task') ?? { id: `task_${i}`, time: '', description: String(t), category: 'activity' }),
    } as CarePlan;
};

export const dbService = {
    logout: async () => {
        if (isConfigured && auth) {
            await auth.signOut();
        }
    },

    // Server-side: cancels any active subscription, deletes the account's
    // Firestore documents, then deletes the Auth login. Calling
    // auth.currentUser.delete() directly (the old behavior) only removed the
    // login and left billing running against an orphaned customer record.
    // Routed through the account_action_requests Firestore-trigger queue
    // (services/accountActionQueue.ts) rather than a direct callable — this
    // project's GCP org policy blocks public invoker IAM on brand-new Cloud
    // Functions, so a plain onCall here would silently 403.
    deleteUserAccount: async () => {
        if (isConfigured && auth && auth.currentUser) {
            const { submitAccountAction } = await import('./accountActionQueue');
            await submitAccountAction('delete_account', { uid: auth.currentUser.uid });
            // The login is gone server-side; drop the browser's session too so the page does not sit signed in as nobody.
            await auth.signOut().catch(swallow('api: background step 1'));
            return true;
        }
        throw new Error("Not logged in");
    },

    onAuthStateChanged: (callback: (user: firebase.User | null) => void) => {
        if (isConfigured && auth) {
            return auth.onAuthStateChanged((user) => {
                callback(user);
            });
        }
        // Firebase not configured — immediately resolve as unauthenticated
        callback(null);
        return () => { };
    },

    /** The hourly rates care providers have set (public profiles), for the post-a-job rate guidance. Never throws. */
    getPublicCaregiverRates: async (limit = 200): Promise<unknown[]> => {
        if (!db) return [];
        try {
            const snap = await db.collection('publicCaregiverProfiles').limit(limit).get();
            return snap.docs.map((d) => (d.data() as any).hourlyRate);
        } catch { return []; }
    },

    /** A care provider's weekly availability as stored on their public profile (raw), or null. Never throws. */
    getCaregiverWeeklyAvailability: async (caregiverId: string): Promise<Record<string, any[]> | null> => {
        if (!db || !caregiverId) return null;
        try {
            const snap = await db.collection('publicCaregiverProfiles').doc(caregiverId).get();
            return snap.exists ? (((snap.data() as any)?.weeklyAvailability as Record<string, any[]>) || {}) : null;
        } catch { return null; }
    },

    /**
     * A family edited a saved care address: rewrite it in every place that holds it (the job post's primary address and saved
     * locations, and each recipient's care-plan locations), so the location step does not merge the untouched copy back in as
     * a second location. The care plan's location pool is rewritten by the location step itself (it also re-geocodes). Reports
     * a failure and carries on: the pool write already lands the edit.
     */
    replaceFamilyAddress: async (
        uid: string,
        original: { street?: string; zipCode?: string },
        next: { street: string; city: string; state: string; zipCode: string },
    ): Promise<void> => {
        if (!db || !uid) return;
        try {
            const jobRef = db.collection('job_postings').doc(uid);
            const jobSnap = await jobRef.get();
            if (jobSnap.exists) {
                const jp = jobSnap.data() as any;
                const updates: Record<string, unknown> = {};
                if (jp.street && replaceAddressIn([{ street: jp.street, zipCode: jp.zipCode }], original, next).changed) {
                    Object.assign(updates, { street: next.street, city: next.city, state: next.state, zipCode: next.zipCode });
                }
                const saved = replaceAddressIn<any>(jp.savedLocations, original, next);
                if (saved.changed) updates.savedLocations = saved.list;
                if (Object.keys(updates).length) await jobRef.update(updates);
            }
            const planRef = db.collection('carePlans').doc(uid);
            const planSnap = await planRef.get();
            if (planSnap.exists) {
                const plans = ((planSnap.data() as any)?.recipientPlans || {}) as Record<string, any>;
                const updates: Record<string, unknown> = {};
                for (const [id, plan] of Object.entries(plans)) {
                    const r = replaceAddressIn<any>(plan?.locations, original, next);
                    if (r.changed) updates[`recipientPlans.${id}.locations`] = r.list;
                }
                if (Object.keys(updates).length) await planRef.update(updates);
            }
        } catch (e) { reportError(e, { where: 'Locations: replace an edited address' }); }
    },

    getCurrentUser: () => {
        return auth?.currentUser || null;
    },

    verifyConnection: async () => {
        if (!isConfigured || !db) {
            // Strict Mode: Fail immediately if no DB
            throw new Error("❌ Database Disconnected. Please configure .env with valid Firebase credentials.");
        }
        try {
            await db.collection('users').limit(1).get();
            return true;
        } catch (e: any) {
            if (e.code === 'permission-denied') return true;
            console.error("Database connection verification failed:", e);
            throw e; // Bubble up
        }
    },

    // Beta access-code hash (config/sitePassword — hash+salt only, never the
    // plaintext). Public read-only doc; see PasswordGate.tsx for the client-side
    // verification flow this backs.
    getSitePasswordHash: async (): Promise<{ salt: string; hash: string } | null> => {
        if (!isConfigured || !db) return null;
        const snap = await db.collection('config').doc('sitePassword').get();
        const data = snap.data() as { salt?: string; hash?: string } | undefined;
        if (!data?.salt || !data?.hash) return null;
        return { salt: data.salt, hash: data.hash };
    },

    getUser: async (uid: string): Promise<AdminUser | null> => {
        if (isConfigured && db) {
            try {
                // Fetch caregivers + users in parallel to avoid sequential round-trips
                const [cgDoc, userDoc] = await Promise.all([
                    db.collection('caregivers').doc(uid).get(),
                    db.collection('users').doc(uid).get(),
                ]);

                if (cgDoc.exists && cgDoc.data()) {
                    const userData = (userDoc.exists ? userDoc.data() : {}) as Record<string, unknown>;
                    return {
                        ...userData,
                        ...cgDoc.data(),
                        // Member since = the account's creation (users doc, written at signup),
                        // then the caregiver record's — the caregiver doc's own createdAt wins the
                        // spread above, which put a later date on Settings than Evia's text (2026-10-04).
                        accountCreatedAt: userData.createdAt ?? (cgDoc.data() as Record<string, unknown>).createdAt ?? null,
                        userType: 'caregiver',
                    } as unknown as AdminUser;
                }

                if (userDoc.exists) {
                    const data = userDoc.data();
                    if (data && data.uid) {
                        if (data.userType === 'client') {
                            const snDoc = await db.collection('senior_profiles').doc(uid).get();
                            if (snDoc.exists && snDoc.data()) {
                                const sn = snDoc.data() as Record<string, unknown>;
                                // The recipient's record rides along (its `name` is the CARE RECIPIENT's, as before), but the
                                // account holder's own identity fields always win when the users doc has them (2026-10-24).
                                return {
                                    ...data, ...sn, userType: 'client',
                                    ...(data.firstName ? { firstName: data.firstName } : {}),
                                    ...(data.lastName ? { lastName: data.lastName } : {}),
                                    ...(data.displayName ? { displayName: data.displayName } : {}),
                                } as AdminUser;
                            }
                        }
                        return data as AdminUser;
                    }
                }

                // Fallback for legacy client profiles with no users doc
                const snDoc = await db.collection('senior_profiles').doc(uid).get();
                if (snDoc.exists && snDoc.data()) {
                    return { ...snDoc.data(), userType: 'client' } as AdminUser;
                }

            } catch (e: unknown) {
                console.error("Error fetching user role:", e);
                throw e;
            }
        } else {
            throw new Error("Database not connected");
        }
        return null;
    },

    getAllUsers: async (): Promise<AdminUser[]> => {
        if (isConfigured && db) {
            try {
                const snap = await db.collection('users').get();
                const users: AdminUser[] = [];
                snap.forEach(doc => users.push(doc.data() as AdminUser));
                return users;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                console.warn("Fetch Users Error:", e);
                return [];
            }
        }
        return [];
    },

    banUser: async (uid: string) => {
        // SECURITY FIX: Verify caller is admin before banning
        if (isConfigured && db && auth?.currentUser) {
            try {
                // Check if current user is admin
                const currentUserDoc = await db.collection('users').doc(auth.currentUser.uid).get();
                const currentUserData = currentUserDoc.data();
                if (!currentUserData || (currentUserData.userType !== 'admin' && !currentUserData.isAdmin)) {
                    throw new Error('Unauthorized: Admin access required');
                }

                await db.collection('users').doc(uid).update({ isBanned: true });
                
                // Audit log
                await errorHandler.logError(new Error('User banned'), {
                    action: 'ban_user',
                    component: 'dbService',
                    additionalData: { 
                        bannedUserId: uid,
                        bannedBy: auth.currentUser.uid,
                        timestamp: new Date().toISOString()
                    }
                });
                
                return true;
            } catch (e) {
                console.error("Ban User Error", e);
                throw e;
            }
        }
        throw new Error("Not authenticated or database not connected");
    },

    getCaregivers: async (limitSize: number = 10, lastDoc: firebase.firestore.QueryDocumentSnapshot | null = null): Promise<{ caregivers: Caregiver[], lastDoc: firebase.firestore.QueryDocumentSnapshot | null }> => {
        if (isConfigured && db) {
            try {
                let query = db.collection('publicCaregiverProfiles')
                    .where('onboardingStatus', '==', 'profile_complete')
                    .limit(limitSize);

                if (lastDoc) {
                    query = query.startAfter(lastDoc);
                }

                let querySnapshot = await query.get();
                
                let caregivers: Caregiver[] = [];
                querySnapshot.forEach((doc) => {
                    const data = doc.data();
                    if (data && data.name) {
                        caregivers.push({ id: doc.id, ...data } as Caregiver);
                    }
                });
                
                if (caregivers.length === 0) return { caregivers: [], lastDoc: null };

                return {
                    caregivers,
                    lastDoc: querySnapshot.docs[querySnapshot.docs.length - 1] || null
                };
            } catch (err: unknown) {
                if (isFirebaseError(err) && err.code === 'permission-denied') {
                    console.warn("Firestore permission denied for caregivers. Check rules.");
                    throw new Error('Access denied. Please check your account permissions.');
                }
                console.error("Firestore read failed", err);
                throw new Error('Failed to fetch care providers. Please try again.');
            }
        }
        return { caregivers: [], lastDoc: null };
    },

    createJobPost: async (post: Partial<JobPost> & { streetAddress?: string; lat?: number; lng?: number; geoPrecision?: GeoPrecision }, clientId: string) => {
        if (isViewingOnly()) throw new Error(VIEW_ONLY_MESSAGE);
        // streetAddress is NEVER stored on the public post (it is used for the
        // geocode only — see below); the caregiver sees city/state/zip + distance.
        const allowedFields = [
            'title', 'description', 'rate', 'date', 'startTime', 'endTime',
            'location', 'requirements', 'seniorNeeds',
            'startDate', 'endDate', 'daysOfWeek', 'timeOfDay', 'minHoursPerWeek', 'jobFrequency',
            'recipientsCount', 'city', 'state', 'zipCode', 'neighborhood',
            'careTypes', 'careLevel', 'petsInHome', 'smokingHousehold',
            'paymentMethod', 'rateFlexible',
            'careKinds', 'ageRanges', // child care (2026-10-18): the post's kinds + the children's stages (one per child)
        ];

        const sanitizedPost: any = {};
        for (const field of allowedFields) {
            const value = (post as any)[field];
            // Firestore rejects undefined values — skip them entirely
            if (value !== undefined) {
                sanitizedPost[field] = value;
            }
        }

        if (!sanitizedPost.title || !sanitizedPost.description) {
            throw new Error('Missing required fields: title, description');
        }
        if (!sanitizedPost.startDate && !sanitizedPost.date) {
            throw new Error('Missing required field: startDate');
        }

        // Mirror startDate → date so legacy consumers keep working
        if (sanitizedPost.startDate && !sanitizedPost.date) {
            sanitizedPost.date = sanitizedPost.startDate;
        }
        // Mirror careTypes → requirements so jobMatchService keyword extraction still works
        if (Array.isArray(sanitizedPost.careTypes) && !sanitizedPost.requirements) {
            sanitizedPost.requirements = sanitizedPost.careTypes;
        }
        // Derive a friendly location string when city/state/zip are present but no explicit location
        if (!sanitizedPost.location && sanitizedPost.city) {
            const parts = [sanitizedPost.city, sanitizedPost.state, sanitizedPost.zipCode].filter(Boolean);
            sanitizedPost.location = parts.join(', ');
        }

        // The post's point, resolved once at creation (ONE rule, 2026-10-11 — Evia's
        // functions/src/agents/jobPostCoords.ts is the server twin):
        //   1. the Care Plan location's saved STREET-level point when the caller
        //      passes it (PostJobFlow.tsx hands over the selected location's);
        //   2. else the street geocoded now (utils/geocode.ts geocodeAddress,
        //      Nominatim on the full address) — the street is consumed here and
        //      never written to the post;
        //   3. last resort the ZIP centroid, then the city.
        // Stored as lat/lng (+ geoPrecision: how it was derived) so caregivers do
        // instant distance math at browse time and a backfill can find the coarse ones.
        if (typeof post.lat === 'number' && typeof post.lng === 'number' && Number.isFinite(post.lat) && Number.isFinite(post.lng)) {
            sanitizedPost.lat = post.lat;
            sanitizedPost.lng = post.lng;
            if (post.geoPrecision) sanitizedPost.geoPrecision = post.geoPrecision;
        } else {
            try {
                const point = await geocodeAddress({
                    street: post.streetAddress,
                    city: sanitizedPost.city || sanitizedPost.location,
                    state: sanitizedPost.state,
                    zipCode: sanitizedPost.zipCode,
                });
                if (point) {
                    sanitizedPost.lat = point.lat;
                    sanitizedPost.lng = point.lng;
                    sanitizedPost.geoPrecision = point.geoPrecision;
                }
            } catch { /* best effort — job saves without coords if geocoding fails; the server trigger fills the ZIP centroid */ }
        }

        if (isConfigured && db) {
            const clientName = actingContext?.name || auth?.currentUser?.displayName || 'Anonymous';

            const ref = await db.collection('job_posts').add({
                ...sanitizedPost,
                clientId,
                clientName,
                status: 'open',
                applicantCount: 0,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
            return ref.id;
        }
        throw new Error("Database not configured");
    },

    getJobPostsByClient: async (clientId: string): Promise<JobPost[]> => {
        if (isConfigured && db) {
            try {
                const snap = await db.collection('job_posts')
                    .where('clientId', '==', clientId)
                    .get();
                const jobs: JobPost[] = [];
                snap.forEach(doc => jobs.push(normalizeJobPost({ id: doc.id, ...doc.data() })));
                jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
                return jobs;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                console.warn("getJobPostsByClient error:", e);
                return [];
            }
        }
        return [];
    },

    // Live variant of getJobPostsByClient (U6): agent-created/edited job posts
    // surface in the client UI without a manual refresh. Mirrors subscribeCareJournal.
    subscribeJobPostsByClient: (clientId: string, onUpdate: (posts: JobPost[]) => void, onError?: (e: any) => void): (() => void) => {
        if (!isConfigured || !db || !clientId) { onUpdate([]); return () => {}; }
        return db.collection('job_posts')
            .where('clientId', '==', clientId)
            .onSnapshot(
                snap => {
                    const jobs: JobPost[] = [];
                    snap.forEach(doc => jobs.push(normalizeJobPost({ id: doc.id, ...doc.data() })));
                    jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
                    onUpdate(jobs);
                },
                (e: any) => {
                    if (e?.code !== 'permission-denied') console.warn("subscribeJobPostsByClient error:", e);
                    if (onError) onError(e); else onUpdate([]);
                }
            );
    },

    // Family-facing "Evia Activity" feed (U9). Live, owner-scoped, newest first.
    // onError lets the UI distinguish a genuine failure from an empty feed.
    subscribeAgentActivity: (
        ownerUid: string,
        onUpdate: (items: AgentActivityItem[]) => void,
        onError?: (e: any) => void,
    ): (() => void) => {
        if (!isConfigured || !db || !ownerUid) { onUpdate([]); return () => {}; }
        return db.collection('user_activity_feed')
            .where('ownerUid', '==', ownerUid)
            .orderBy('timestamp', 'desc')
            .limit(50)
            .onSnapshot(
                snap => onUpdate(snap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as AgentActivityItem))),
                (e: any) => {
                    if (e?.code !== 'permission-denied') console.warn("subscribeAgentActivity error:", e);
                    if (onError) onError(e); else onUpdate([]);
                }
            );
    },

    cancelJobPost: async (jobId: string, clientId: string) => {
        if (!isConfigured || !db) throw new Error('Database not connected');
        const ref = db.collection('job_posts').doc(jobId);
        const doc = await ref.get();
        if (!doc.exists) throw new Error('Job not found');
        const data = doc.data();
        if (!data || data.clientId !== clientId) {
            throw new Error('Unauthorized: You can only cancel your own job posts');
        }
        await ref.update({
            status: 'cancelled',
            updatedAt: new Date().toISOString(),
        });
    },

    // Jobs board Hide / Unhide (2026-09-27): stored on caregivers/{uid}.hiddenJobIds
    // so the website and Evia (hide_job / unhide_job) share one list.
    setJobHidden: async (caregiverUid: string, jobId: string, hidden: boolean): Promise<void> => {
        if (!isConfigured || !db) return;
        const op = hidden
            ? firebase.firestore.FieldValue.arrayUnion(jobId)
            : firebase.firestore.FieldValue.arrayRemove(jobId);
        await db.collection('caregivers').doc(caregiverUid).set({ hiddenJobIds: op }, { merge: true });
    },

    getOpenJobs: async (): Promise<JobPost[]> => {
        if (isConfigured && db) {
            try {
                const q = db.collection('job_posts').where('status', '==', 'open').orderBy('createdAt', 'desc');
                const snap = await q.get();

                const jobs: JobPost[] = [];
                snap.forEach(doc => jobs.push(normalizeJobPost({ id: doc.id, ...doc.data() })));
                return jobs;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                console.warn("Fetch Jobs Error:", e);
                return [];
            }
        }
        return [];
    },

    getMatches: async (seniorProfile: Senior, clientId?: string): Promise<Caregiver[]> => {
        // Import dynamically to avoid circular dependencies if any, though here it is fine.
        // In production, this call would be an HTTP request to a Cloud Function endpoint.
        // e.g., await axios.post('/api/getMatches', { seniorProfile });

        const { matchingEngine } = await import('./server/matchingEngine');
        const matches = await matchingEngine.findMatches(seniorProfile);

        return matches;
    },


    getAllJobs: async (): Promise<JobPost[]> => {
        if (isConfigured && db) {
            try {
                const snap = await db.collection('job_posts').orderBy('createdAt', 'desc').get();
                const jobs: JobPost[] = [];
                snap.forEach(doc => {
                    const data = doc.data();
                    if (data && (data.title || data.summary)) {
                        jobs.push(normalizeJobPost({ id: doc.id, ...data }));
                    }
                });
                return jobs;
            } catch (e: unknown) {
                console.error('Error fetching all jobs:', e);
                throw new Error('Failed to fetch jobs');
            }
        }
        return [];
    },

    deleteJobPost: async (jobId: string, clientId: string) => {
        if (isConfigured && db) {
            try {
                const doc = await db.collection('job_posts').doc(jobId).get();
                if (!doc.exists) throw new Error('Job not found');
                
                const data = doc.data();
                if (!data || data.clientId !== clientId) {
                    throw new Error('Unauthorized: You can only delete your own job posts');
                }
                
                await doc.ref.delete();
                
                // Audit log for HIPAA compliance
                await errorHandler.logError(new Error('Job deleted'), {
                    action: 'delete_job',
                    component: 'dbService',
                    additionalData: { 
                        jobId,
                        clientId: await validators.hashForLogging(clientId),
                        timestamp: new Date().toISOString()
                    }
                });
            } catch (error: unknown) {
                console.error('Delete Job Error', error);
                throw new Error('Failed to delete job post. Please try again.');
            }
        } else {
            throw new Error('Database not connected');
        }
    },

    // Create notification
    createNotification: async (notification: {
        userId: string;
        type: string;
        title: string;
        message: string;
        data?: any;
    }): Promise<boolean> => {
        if (isConfigured && db) {
            try {
                await db.collection('users').doc(notification.userId).collection('notifications').add({
                    ...notification,
                    body: (notification as any).body ?? notification.message,
                    read: false,
                    isRead: false,
                    timestamp: new Date().toISOString(),
                    createdAt: new Date().toISOString()
                });
                return true;
            } catch (error) {
                console.error('Failed to create notification:', error);
                return false;
            }
        }
        return false;
    },

    updateUser: async (collectionName: string, uid: string, data: Partial<AdminUser | Caregiver | Senior>) => {
        if (isViewingOnly()) throw new Error(VIEW_ONLY_MESSAGE);
        // SECURITY FIX: Verify ownership or admin status before updating
        if (isConfigured && db && auth?.currentUser) {
            try {
                const currentUid = auth.currentUser.uid;
                
                // Check if current user is admin
                const currentUserDoc = await db.collection('users').doc(currentUid).get();
                const currentUserData = currentUserDoc.data();
                const isAdmin = currentUserData?.userType === 'admin' || currentUserData?.isAdmin === true;
                
                // Non-admins can only update their own profile
                if (!isAdmin && uid !== currentUid) {
                    throw new Error('Unauthorized: You can only update your own profile');
                }
                
                // Non-admins cannot modify sensitive fields
                if (!isAdmin) {
                    const sensitiveFields = ['isBanned', 'verified', 'verificationStatus', 'userType', 'isAdmin', 'stripeAccountId', 'totalEarnings'];
                    for (const field of sensitiveFields) {
                        if (field in data) {
                            delete (data as any)[field];
                        }
                    }
                }
                
                // FIX: Check for rejected verification status on caregivers
                if (collectionName === 'caregivers') {
                    const caregiverDoc = await db.collection('caregivers').doc(uid).get();
                    if (caregiverDoc.exists) {
                        const caregiverData = caregiverDoc.data() as Caregiver;
                        // Block updates if caregiver is rejected - must contact admin
                        if (caregiverData.verificationStatus === 'rejected') {
                            throw new Error('Account verification was rejected. Please contact support to resolve this issue.');
                        }
                    }
                }
                
                await db.collection(collectionName).doc(uid).set(data, { merge: true });
                if (collectionName === 'caregivers' || collectionName === 'users') void recordActedForPerson('profile_updated', 'updated your profile');
                
                // Audit log for sensitive updates
                if (isAdmin && uid !== currentUid) {
                    await errorHandler.logError(new Error('User updated by admin'), {
                        action: 'admin_update_user',
                        component: 'dbService',
                        additionalData: { 
                            targetUserId: uid,
                            collectionName,
                            updatedBy: currentUid,
                            timestamp: new Date().toISOString()
                        }
                    });
                }
                
                return true;
            } catch (e: any) {
                // A permission-denied error means the update did NOT happen —
                // surface it instead of masking the authorization failure as
                // success (which would leave the caller believing the write
                // applied).
                throw e;
            }
        }
        throw new Error("Not authenticated or database not connected");
    },

    getSystemStats: async () => {
        if (isConfigured && db) {
            try {
                const usersSnap = await db.collection('users').get();
                const caregiversSnap = await db.collection('caregivers').get();
                const apptsSnap = await db.collection('appointments').get();
                
                // Count clients (users with role='client' or userType='client')
                let clients = 0;
                usersSnap.forEach(doc => {
                    const data = doc.data();
                    if (data.role === 'client' || data.userType === 'client') {
                        clients++;
                    }
                });

                return {
                    users: usersSnap.size || 0,
                    clients: clients,
                    caregivers: caregiversSnap.size || 0,
                    appointments: apptsSnap.size || 0,
                    revenue: 0 // In real app, calculate from Stripe Balance
                };
            } catch (e) {
                return { users: 0, clients: 0, caregivers: 0, appointments: 0, revenue: 0 };
            }
        }
        return { users: 0, clients: 0, caregivers: 0, appointments: 0, revenue: 0 };
    },

    submitReview: async (review: Review) => {
        // Rate limit: Prevent duplicate review submission
        const cacheKey = `review_${review.clientId}_${review.caregiverId}_${review.appointmentId}`;
        return dedupePromise(cacheKey, async () => {
            if (isConfigured && db) {
                await db.collection('reviews').add(review);
                return true;
            }
            throw new Error("Database not connected");
        });
    },

    markAppointmentReviewed: async (appointmentId: string) => {
        if (isConfigured && db) {
            await db.collection('appointments').doc(appointmentId).update({ hasReview: true });
        }
    },

    subscribeToReviews: (caregiverId: string, onUpdate: (reviews: Review[]) => void) => {
        if (isConfigured && db) {
            const q = db.collection('reviews').where('caregiverId', '==', caregiverId);
            return q.onSnapshot((snapshot) => {
                const reviews: Review[] = [];
                snapshot.forEach(doc => reviews.push({ id: doc.id, ...doc.data() } as Review));
                onUpdate(reviews);
            }, (error) => {
                if (error.code === 'permission-denied') return;
            });
        }
        return () => { };
    },

    logFeedback: async (seniorId: string, caregiverId: string | number, action: 'hired' | 'rejected' | 'viewed', reason?: string) => {
        const feedback: MatchFeedback = {
            seniorId,
            caregiverId: String(caregiverId),
            action,
            reason: reason || '',
            timestamp: new Date().toISOString()
        };

        if (isConfigured && db) {
            try {
                await db.collection('match_feedback').add(feedback);
            } catch (e) {
                console.warn("Error logging match feedback", e);
            }
        }
    },

    getMatchFeedback: async (seniorId: string): Promise<MatchFeedback[]> => {
        if (isConfigured && db) {
            try {
                const q = db.collection('match_feedback').where('seniorId', '==', seniorId);
                const snapshot = await q.get();
                const feedback: MatchFeedback[] = [];
                snapshot.forEach(doc => feedback.push(doc.data() as MatchFeedback));
                return feedback;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                console.warn("Error fetching match feedback", e);
                return [];
            }
        }
        return [];
    },

    getSeniorProfile: async (uid: string): Promise<Senior | null> => {
        if (isConfigured && db) {
            try {
                // First try direct doc lookup (works for old 1:1 model where seniorId === clientUID)
                const docSnap = await db.collection('senior_profiles').doc(uid).get();
                if (docSnap.exists) {
                    return { id: 0, uid: docSnap.id, ...docSnap.data() } as unknown as Senior;
                }
                // Backward-compat fallback: query by clientId field (new multi-senior model)
                const querySnap = await db.collection('senior_profiles').where('clientId', '==', uid).limit(1).get();
                if (!querySnap.empty) {
                    const qDoc = querySnap.docs[0];
                    return { id: 0, uid: qDoc.id, ...qDoc.data() } as unknown as Senior;
                }
                // Last resort: read from user doc if no senior profile exists at all
                const userDoc = await db.collection('users').doc(uid).get();
                if (userDoc.exists) {
                    const userData = userDoc.data() as any;
                    return { id: 0, uid, name: userData.name, personality: 'Introvert', needs: [], location: '' } as unknown as Senior;
                }
                return null;
            } catch (e: any) {
                if (e.code === 'permission-denied') return null;
                console.warn("Error fetching senior profile", e);
                return null;
            }
        }
        return null;
    },

    /**
     * Creates a new senior_profiles doc with an auto-generated ID (multi-senior model).
     * Sets the clientId back-reference and registers the new seniorId on the user doc.
     * Returns the new senior doc ID.
     */
    createSeniorProfile: async (clientId: string, data: Partial<Senior>): Promise<string> => {
        if (!isConfigured || !db) throw new Error("Service not configured.");
        const newRef = db.collection('senior_profiles').doc();
        const newSeniorId = newRef.id;
        const batch = db.batch();
        batch.set(newRef, {
            ...data,
            clientId,
            personality: data.personality ?? 'Introvert',
            needs: data.needs ?? [],
            createdAt: new Date().toISOString(),
        });
        batch.update(db.collection('users').doc(clientId), {
            seniorIds: firebase.firestore.FieldValue.arrayUnion(newSeniorId),
        });
        await batch.commit();
        return newSeniorId;
    },

    /**
     * Lists all seniors in a client's household.
     * Queries senior_profiles where clientId == clientId (new model).
     * Falls back to the old 1:1 model (senior_profiles/{clientId}) for legacy accounts.
     */
    listHouseholdSeniors: async (clientId: string): Promise<Senior[]> => {
        if (!isConfigured || !db) return [];
        try {
            const querySnap = await db.collection('senior_profiles').where('clientId', '==', clientId).get();
            if (!querySnap.empty) {
                return querySnap.docs.map(d => ({ id: 0, uid: d.id, ...d.data() } as unknown as Senior));
            }
            // Old-model fallback: single senior whose doc ID === clientId
            const legacySnap = await db.collection('senior_profiles').doc(clientId).get();
            if (legacySnap.exists) {
                return [{ id: 0, uid: legacySnap.id, ...legacySnap.data() } as unknown as Senior];
            }
            return [];
        } catch (e: any) {
            if (e.code === 'permission-denied') return [];
            console.warn("Error listing household seniors", e);
            return [];
        }
    },

    subscribeToThreads: (userType: 'client' | 'caregiver', onUpdate: (threads: Thread[]) => void) => {
        if (isConfigured && db && auth?.currentUser) {
            const q = db.collection('threads').where('participants', 'array-contains', effectiveUid() as string);

            return q.onSnapshot(async (snapshot) => {
                const threads: Thread[] = [];
                for (const docSnap of snapshot.docs) {
                    const data = docSnap.data();
                    threads.push({
                        id: docSnap.id,
                        ...data,
                        messages: []
                    } as unknown as Thread);
                }
                onUpdate(threads);
            }, (error) => {
                if (error.code === 'permission-denied') {
                    console.warn('Permission denied for threads. User may need to sign in again.');
                    onUpdate([]); // Return empty array so UI shows empty state instead of infinite loading
                    return;
                }
                console.error('Thread subscription error:', error);
                onUpdate([]); // Return empty array on any error
            });
        }
        return () => { };
    },

    subscribeToMessages: (threadId: string, onUpdate: (messages: DirectMessage[]) => void) => {
        if (isConfigured && db) {
            const q = db.collection('threads').doc(threadId).collection('messages').orderBy('createdAt', 'asc');
            return q.onSnapshot((snapshot) => {
                const msgs: DirectMessage[] = [];
                snapshot.forEach(doc => {
                    const data = doc.data();
                    msgs.push({
                        id: doc.id,
                        ...data,
                        timestamp: data.createdAt?.toDate ? data.createdAt.toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Now'
                    } as DirectMessage);
                });
                onUpdate(msgs);
            }, (error) => {
                if (error.code === 'permission-denied') return;
            });
        }
        return () => { };
    },

    sendMessage: async (threadId: string, text: string, senderId: string) => {
        if (isViewingOnly()) throw new Error(VIEW_ONLY_MESSAGE);
        // Rate limit: Prevent message spam with 500ms debounce per thread
        const cacheKey = `msg_${threadId}_${senderId}`;
        return dedupePromise(cacheKey, async () => {
            if (isConfigured && db) {
                try {
                    // Sanitize message content before storage
                    const sanitizedText = sanitizeMessage(text);
                    
                    if (!sanitizedText.trim()) {
                        throw new Error('Message cannot be empty');
                    }

                    const threadRef = db.collection('threads').doc(threadId);
                    await threadRef.collection('messages').add({
                        text: sanitizedText,
                        senderId,
                        isRead: false,
                        createdAt: firebase.firestore.FieldValue.serverTimestamp()
                    });
                    await threadRef.update({
                        lastMessage: sanitizedText.substring(0, 100), // Truncate for preview
                        lastMessageTime: new Date().toLocaleTimeString(),
                        unreadCount: 1
                    });
                    void recordActedForPerson('message_sent', 'sent a message from your inbox');
                    return true;
                } catch (e: any) {
                    console.error("Message send failed", e);
                    throw e;
                }
            }
            throw new Error("Database not connected");
        });
    },

    createThread: async (otherUserId: string, otherUserName: string, otherUserAvatar?: string) => {
        if (isViewingOnly()) throw new Error(VIEW_ONLY_MESSAGE);
        // Rate limit: Prevent duplicate thread creation with deduplication
        const currentUid = effectiveUid();
        if (!currentUid) throw new Error("Not authenticated");
        
        // Default avatar if none provided
        const avatar = otherUserAvatar || DEFAULT_CAREGIVER_AVATAR;
        
        const cacheKey = `thread_${currentUid}_${otherUserId}`;
        return dedupePromise(cacheKey, async () => {
            if (isConfigured && db) {
                try {
                    const q = db.collection('threads').where('participants', 'array-contains', currentUid);
                    const snap = await q.get();
                    const existing = snap.docs.find(d => {
                        const p = d.data().participants as string[];
                        return p.includes(otherUserId);
                    });

                    if (existing) {
                        return existing.id;
                    }

                    const newThreadRef = db.collection('threads').doc();
                    await newThreadRef.set({
                        id: newThreadRef.id,
                        participants: [currentUid, otherUserId],
                        contactName: otherUserName,
                        contactAvatar: avatar,
                        lastMessage: 'Started conversation',
                        lastMessageTime: 'Just now',
                        unreadCount: 0
                    });
                    return newThreadRef.id;
                } catch (e: any) {
                    console.error("Create thread failed", e);
                    throw e;
                }
            }
            throw new Error("Database not connected");
        });
    },

    // ── Evia web chat (threads/cara_{uid} — the mirrored SMS/iMessage thread) ──
    // Messages are server-written only (firestore.rules); the web sends via the
    // v1-chatWithCara callable and renders whatever lands in the thread.

    caraThreadId: (): string | null =>
        effectiveUid() ? `cara_${effectiveUid()}` : null,

    subscribeToCaraThread: (onUpdate: (thread: { id: string; [key: string]: any } | null) => void) => {
        if (isConfigured && db && auth?.currentUser) {
            return db.collection('threads').doc(`cara_${effectiveUid()}`).onSnapshot(
                (snap) => onUpdate(snap.exists ? { id: snap.id, ...snap.data() } : null),
                (error) => {
                    if (error.code !== 'permission-denied') console.error('RosalyCares thread subscription error:', error);
                    onUpdate(null);
                }
            );
        }
        return () => { };
    },

    clearCaraThreadUnread: async () => {
        // The only client-side write firestore.rules allows on an Evia thread.
        if (isConfigured && db && auth?.currentUser) {
            await db.collection('threads').doc(`cara_${effectiveUid()}`)
                .update({ unreadCount: 0 })
                .catch(() => { /* thread may not exist yet */ });
        }
    },

    sendCaraMessage: async (message: string, clientMessageId: string): Promise<{
        available: boolean;
        status?: 'ok' | 'rateLimited' | 'notSetUp' | 'finishSetup' | 'caraBusy' | 'smsFlowActive' | 'duplicate';
        reply?: string;
        rateLimited?: boolean;
        showMatches?: boolean;
        optedOut?: boolean;
        clientMessageId?: string;
    }> => {
        if (!functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-chatWithCara');
        const res = await fn({ message: sanitizeMessage(message), clientMessageId });
        return res.data;
    },

    // Canonical care-plan path (consolidation, 2026-07-12): the live plan is the
    // TOP-LEVEL doc care_plans/{clientUid} — the SAME doc Evia's get_care_plan /
    // update_care_plan SMS tools read and write, so medications/instructions sync
    // both ways. The old web path senior_profiles/{uid}/care_plans/default is
    // legacy: read once as a fallback until the backfill migration runs, never
    // written again. Evia may append plain-string entries (e.g. "Metformin 500mg")
    // to the arrays — normalizeCarePlan coerces them into the web item shapes and
    // preserves Evia-only fields (careNeeds, dietaryNotes, doctorContacts, …) so a
    // web save round-trips them untouched.
    getCarePlan: async (uid: string): Promise<CarePlan> => {
        if (isConfigured && db) {
            try {
                const doc = await db.collection('care_plans').doc(uid).get();
                if (doc.exists) return normalizeCarePlan(doc.data());
                const legacy = await db.collection('senior_profiles').doc(uid).collection('care_plans').doc('default').get();
                if (legacy.exists) return normalizeCarePlan(legacy.data());
                return { medications: [], emergencyContacts: [], dailyRoutine: [] };
            } catch (e) {
                return { medications: [], emergencyContacts: [], dailyRoutine: [] };
            }
        }
        return { medications: [], emergencyContacts: [], dailyRoutine: [] };
    },

    updateCarePlan: async (uid: string, plan: CarePlan) => {
        if (isConfigured && db) {
            try {
                await db.collection('care_plans').doc(uid).set({
                    ...plan,
                    lastUpdatedBy: 'web',
                    updatedAt: new Date().toISOString(),
                }, { merge: true });
            } catch (e: any) {
                if (e.code === 'permission-denied') return;
            }
        }
    },

    subscribeToCarePlan: (uid: string, onUpdate: (plan: CarePlan) => void) => {
        if (isConfigured && db) {
            const docRef = db.collection('care_plans').doc(uid);
            return docRef.onSnapshot((doc) => {
                if (doc.exists) {
                    onUpdate(normalizeCarePlan(doc.data()));
                } else {
                    // Pre-migration fallback: surface any data stranded on the
                    // legacy subdoc so nothing disappears before the backfill.
                    db!.collection('senior_profiles').doc(uid).collection('care_plans').doc('default').get()
                        .then(legacy => onUpdate(legacy.exists
                            ? normalizeCarePlan(legacy.data())
                            : { medications: [], emergencyContacts: [], dailyRoutine: [] }))
                        .catch(() => onUpdate({ medications: [], emergencyContacts: [], dailyRoutine: [] }));
                }
            }, (error) => {
                if (error.code === 'permission-denied') {
                    onUpdate({ medications: [], emergencyContacts: [], dailyRoutine: [] });
                }
            });
        }
        return () => { };
    },

    // Live caregiver-doc updates. Evia writes rate, payout status, verification,
    // and background-check fields to the caregivers doc; without this the web UI
    // shows stale values until a manual refresh (the "silent action" gap).
    subscribeCaregiverProfile: (caregiverId: string, onUpdate: (profile: Record<string, any> | null) => void) => {
        if (isConfigured && db) {
            // caregivers/{uid} — the record Evia and the webhooks write (rate, verification,
            // background check, membership). The public mirror carries only the family-facing subset.
            return db.collection('caregivers').doc(caregiverId).onSnapshot(doc => {
                onUpdate(doc.exists ? ({ id: doc.id, ...doc.data() }) : null);
            }, (error) => { if (error.code === 'permission-denied') return; });
        }
        return () => { };
    },

    // U2: Live listener for a caregiver's own profile doc (caregivers/{uid}).
    // Evia's agent writes to this doc during onboarding, profile edits, and
    // verification flips; without a listener the caregiver dashboard shows a
    // stale profile until logout/login. Mirrors subscribeToCarePlan.
    // Emits the raw caregiver doc data; the caller merges it over the cached
    // users-doc fields (caregiver doc wins, matching getUser's merge order).
    subscribeToCaregiverProfile: (uid: string, onUpdate: (caregiverData: Record<string, unknown> | null) => void) => {
        if (isConfigured && db) {
            const docRef = db.collection('caregivers').doc(uid);
            return docRef.onSnapshot((doc) => {
                onUpdate(doc.exists ? (doc.data() as Record<string, unknown>) : null);
            }, (error) => {
                // Best-effort surface: log for diagnosis, emit nothing (keep last-known), no toast.
                console.error('[subscribeToCaregiverProfile] snapshot error:', error?.code || error);
            });
        }
        return () => { };
    },

    // Fires whenever a caregiver enters or leaves the pending-verification states,
    // so the admin verification dashboard can re-pull its queue live when a Checkr
    // webhook or Evia/admin action changes a background-check / verification status.
    subscribeCaregiverVerificationChanges: (onChange: () => void) => {
        if (isConfigured && db) {
            return db.collection('caregivers')
                .where('verificationStatus', 'in', ['submitted', 'pending', 'info_requested', 'pre_adverse_action'])
                .onSnapshot(() => onChange(), () => { });
        }
        return () => { };
    },

    // U3: Live listener for a client's (primary) senior profile doc.
    // Evia writes care needs/preferences during intake; this keeps the
    // client's profile/intake view fresh without a reload. Mirrors getSeniorProfile
    // (doc keyed by the client uid). The senior_profiles read rule was amended
    // (KTD-10) so additional household seniors (userId-stamped) are also readable.
    subscribeToSeniorProfile: (uid: string, onUpdate: (data: Record<string, unknown> | null) => void) => {
        if (isConfigured && db) {
            const docRef = db.collection('senior_profiles').doc(uid);
            return docRef.onSnapshot((doc) => {
                onUpdate(doc.exists ? (doc.data() as Record<string, unknown>) : null);
            }, (error) => {
                console.error('[subscribeToSeniorProfile] snapshot error:', error?.code || error);
            });
        }
        return () => { };
    },

    // U3: Live listener for the user doc (users/{uid}). Surfaces agent-driven
    // changes to verification status, account state, and aggregated fields
    // live, beyond the one-shot getUser at auth time. users/{uid} read rule
    // already exists (firestore.rules:79) — no rule change needed.
    subscribeToUser: (uid: string, onUpdate: (data: Record<string, unknown> | null) => void) => {
        if (isConfigured && db) {
            const docRef = db.collection('users').doc(uid);
            return docRef.onSnapshot((doc) => {
                onUpdate(doc.exists ? (doc.data() as Record<string, unknown>) : null);
            }, (error) => {
                console.error('[subscribeToUser] snapshot error:', error?.code || error);
            });
        }
        return () => { };
    },

    toggleRoutineTask: async (uid: string, taskIndex: number, currentPlan: CarePlan) => {
        const updatedPlan = { ...currentPlan };
        if (updatedPlan.dailyRoutine[taskIndex]) {
            updatedPlan.dailyRoutine[taskIndex].isCompleted = !updatedPlan.dailyRoutine[taskIndex].isCompleted;
        }

        if (isConfigured && db) {
            try {
                await db.collection('care_plans').doc(uid).set({
                    dailyRoutine: updatedPlan.dailyRoutine
                }, { merge: true });
            } catch (e: any) {
                // Ignore permission error
            }
        }
        return updatedPlan;
    },

    subscribeToUserNotifications: (uid: string, onUpdate: (notifs: AppNotification[]) => void) => {
        if (isConfigured && db) {
            return db.collection('users').doc(uid).collection('notifications').orderBy('createdAt', 'desc').limit(20).onSnapshot(snap => {
                const notifs: AppNotification[] = [];
                snap.forEach(doc => {
                    const data = doc.data();
                    // Normalize read field — some docs use isRead, some use read
                    const isRead = data.isRead === true || data.read === true;
                    notifs.push({ id: doc.id, ...data, read: isRead, isRead } as unknown as AppNotification);
                });
                onUpdate(notifs);
            }, (error) => { if (error.code === 'permission-denied') return; });
        }
        return () => { };
    },

    markNotificationRead: async (uid: string, notifId: string) => {
        if (isConfigured && db) {
            await db.collection('users').doc(uid).collection('notifications').doc(notifId).update({ isRead: true, read: true });
        }
    },

    initiateBackgroundCheck: async (data: BackgroundCheckData) => {
        // Admin assist (2026-10-22): the background-check consent stays with the person.
        if (actingContext) throw new Error(ACTING_LINK_ONLY_MESSAGE);
        if (isConfigured && functions && auth?.currentUser) {
            try {
                const initiateFn = functions.httpsCallable('v1-initiateCheckrCandidate');
                await initiateFn(data);
                return true;
            } catch (error: any) {
                console.error("Background Check Error:", error);
                // Keep the server's code + message (HttpsError: unauthenticated,
                // failed-precondition "Consent is required." / "...email on file.",
                // invalid-argument "Invalid ZIP code format.", ...) so the modal can
                // show the real reason instead of one generic line.
                const err = new Error(
                    (typeof error?.message === 'string' && error.message.trim())
                        ? error.message
                        : 'Background check initiation failed. Please try again or contact support.',
                ) as Error & { code?: string };
                if (typeof error?.code === 'string') err.code = error.code;
                throw err;
            }
        }
        throw new Error("Backend not connected");
    },

    // --- NOTIFICATION API ENDPOINTS ---
    sendNotification: async (userId: string, notification: Omit<AppNotification, 'id' | 'createdAt'>) => {
        if (isConfigured && db) {
            // users/{uid}/notifications is the only collection the bell reads
            // (hooks/useNotifications.ts); the old top-level write was never shown.
            await db.collection('users').doc(userId).collection('notifications').add({
                ...notification,
                userId,
                isRead: false,
                createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            });
            return true;
        }
        throw new Error("Database not connected");
    },

    // --- APPOINTMENT CARE PLAN LINK API ---
    getAppointmentCarePlan: async (appointmentId: string) => {
        if (isConfigured && db) {
            const snap = await db.collection('appointment_care_plans')
                .where('appointmentId', '==', appointmentId)
                .limit(1)
                .get();
            if (!snap.empty) {
                return { id: snap.docs[0].id, ...snap.docs[0].data() };
            }
            return null;
        }
        return null;
    },

    // --- JOB APPLICATION API ---
    getJobApplications: async (clientId: string) => {
        if (isConfigured && db) {
            try {
                const snap = await db.collection('job_applications')
                    .where('clientId', '==', clientId)
                    .orderBy('appliedAt', 'desc')
                    .get();
                const applications: any[] = [];
                snap.forEach(doc => applications.push({ id: doc.id, ...doc.data() }));
                return applications;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                return [];
            }
        }
        return [];
    },

    updateApplicationStatus: async (applicationId: string, status: string) => {
        if (isConfigured && db) {
            await db.collection('job_applications').doc(applicationId).update({
                status,
                updatedAt: new Date().toISOString()
            });
            return true;
        }
        throw new Error("Database not connected");
    },

    // --- REVIEW API ---
    getReviewsForCaregiver: async (caregiverId: string): Promise<Review[]> => {
        if (isConfigured && db) {
            try {
                const snap = await db.collection('reviews')
                    .where('caregiverId', '==', caregiverId)
                    .orderBy('createdAt', 'desc')
                    .get();
                const reviews: Review[] = [];
                snap.forEach(doc => reviews.push({ id: doc.id, ...doc.data() } as Review));
                return reviews;
            } catch (e: any) {
                if (e.code === 'permission-denied') return [];
                return [];
            }
        }
        return [];
    },

    getReviewById: async (reviewId: string): Promise<Review | null> => {
        if (isConfigured && db) {
            const doc = await db.collection('reviews').doc(reviewId).get();
            if (doc.exists) return { id: doc.id, ...doc.data() } as Review;
            return null;
        }
        return null;
    },

    // --- TICKET MANAGEMENT API ---
    // --- SYSTEM STATS API ---
    getDashboardStats: async () => {
        if (isConfigured && db) {
            try {
                const [users, caregivers, appointments, jobs] = await Promise.all([
                    db.collection('users').get(),
                    db.collection('caregivers').get(),
                    db.collection('appointments').get(),
                    db.collection('job_posts').get(),
                ]);

                // Calculate revenue from completed appointments
                const completedAppts = await db.collection('appointments')
                    .where('status', '==', 'completed')
                    .get();
                
                let totalRevenue = 0;
                completedAppts.forEach((doc: firebase.firestore.QueryDocumentSnapshot) => {
                    totalRevenue += doc.data().cost || 0;
                });

                return {
                    users: users.size,
                    caregivers: caregivers.size,
                    appointments: appointments.size,
                    openJobs: jobs.size,
                    revenue: totalRevenue
                };
            } catch (e) {
                return { users: 0, caregivers: 0, appointments: 0, openJobs: 0, revenue: 0 };
            }
        }
        return { users: 0, caregivers: 0, appointments: 0, openJobs: 0, revenue: 0 };
    },

    /**
     * Subscribe to care journal entries for real-time updates.
     * Entries are written server-side (Evia's journal tools + caregiver flows)
     * into `care_journal`; rules allow the owning client, the caregiver, and
     * admins to read. Single-field query + client-side sort — no composite
     * index needed.
     */

    sendWeeklyDigest: async (_seniorId: string, _email: string) => {
        // Care journal removed — weekly digest no longer supported
    },

    /**
     * Get caregivers for the admin verification dashboard.
     *
     * Supported `status` values:
     *  - 'exceptions': the manual-review queue — docs awaiting review
     *    (submitted/pending/info_requested/pre_adverse_action) PLUS any caregiver
     *    whose background check sits in an exception state (UNBOOKABLE_BG_STATUSES).
     *    Two queries merged client-side (Firestore has no OR across fields).
     *  - 'pending': awaiting Checkr / docs review (submitted | pending | info_requested)
     *  - 'approved': includes legacy 'checkr_clear' docs written before the
     *    Checkr webhook auto-approved clear results.
     *  - 'all': everything
     *  - anything else: exact verificationStatus equality (legacy callers pass 'submitted')
     *
     * No server-side orderBy: 'in'/equality + orderBy(submittedAt) would require
     * composite indexes that don't exist (and orderBy drops docs missing the
     * field). Results are sorted newest-first client-side instead.
     */
    getCaregiversForVerification: async (status: string = 'submitted') => {
        if (!isConfigured || !db) {
            return [];
        }

        const mapDocs = (snap: firebase.firestore.QuerySnapshot) =>
            snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Record<string, any>));
        const sortNewest = (rows: Record<string, any>[]) =>
            rows.sort((a, b) =>
                String(b.submittedAt ?? b.backgroundCheckData?.submittedAt ?? b.createdAt ?? '')
                    .localeCompare(String(a.submittedAt ?? a.backgroundCheckData?.submittedAt ?? a.createdAt ?? ''))
            );

        try {
            const col = db.collection('caregivers');

            if (status === 'all') {
                return sortNewest(mapDocs(await col.limit(200).get()));
            }

            if (status === 'exceptions') {
                const [reviewSnap, bgSnap] = await Promise.all([
                    col.where('verificationStatus', 'in',
                        ['submitted', 'pending', 'info_requested', 'pre_adverse_action'])
                        .limit(100).get(),
                    col.where('backgroundCheckData.status', 'in', [...UNBOOKABLE_BG_STATUSES])
                        .limit(100).get(),
                ]);
                const byId = new Map<string, Record<string, any>>();
                for (const doc of [...reviewSnap.docs, ...bgSnap.docs]) {
                    byId.set(doc.id, { id: doc.id, ...doc.data() });
                }
                return sortNewest([...byId.values()]);
            }

            if (status === 'pending') {
                const snap = await col
                    .where('verificationStatus', 'in', ['submitted', 'pending', 'info_requested'])
                    .limit(100).get();
                return sortNewest(mapDocs(snap));
            }

            if (status === 'approved') {
                const snap = await col
                    .where('verificationStatus', 'in', ['approved', 'checkr_clear'])
                    .limit(100).get();
                return sortNewest(mapDocs(snap));
            }

            const snap = await col
                .where('verificationStatus', '==', status)
                .limit(100).get();
            return sortNewest(mapDocs(snap));
        } catch (error) {
            console.error('Failed to fetch caregivers for verification:', error);
            return [];
        }
    },

    // ==================== ADMIN ALERTS ====================

    /**
     * Subscribe to admin_alerts, newest first (single-field orderBy → automatic
     * index, no composite required). Unresolved/resolved filtering happens
     * client-side so one listener powers both the panel and the sidebar badge.
     *
     * NOTE: firestore.rules has no /admin_alerts match block yet, so client
     * reads are denied by default until an `allow read, update: if isAdmin();`
     * rule is added. The `v1-listAdminAlerts` / `v1-resolveAdminAlert` callables
     * (functions/src/adminAlerts.ts) are the rules-bypassing alternative.
     */
    // Out-of-area waitlist — both doors write it (Evia's gate server-side, the
    // wizard below); Admin › Waitlist reads it.
    subscribeWaitlist: (
        cb: (leads: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('waitlist')
            .orderBy('createdAt', 'desc')
            .limit(500)
            .onSnapshot(
                (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
                (err) => { console.error('subscribeWaitlist:', err); onError?.(err as unknown as Error); cb([]); }
            );
    },

    // The out-of-area waitlist lead — the family wizard's and (since 2026-10-11, sweep C6) the
    // caregiver wizard's "Notify me when you reach my area" button; same record shape as Evia's
    // functions/src/agents/serviceAreaGate.ts (source 'text'), role per door.
    joinWaitlist: async (lead: { uid: string; phone: string; name?: string; city?: string; zipCode?: string; role?: 'client' | 'caregiver' }): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('waitlist').doc(lead.uid).set({
            uid:           lead.uid,
            phone:         lead.phone,
            role:          lead.role ?? 'client',
            attemptedCity: lead.city || null,
            attemptedZip:  lead.zipCode || null,
            name:          lead.name || null,
            reason:        'out_of_area_santa_clara_only',
            source:        'site',
            createdAt:     new Date().toISOString(),
        }, { merge: true });
    },

    subscribeAdminAlerts: (
        cb: (alerts: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) {
            cb([]);
            return () => {};
        }
        return db.collection('admin_alerts')
            .orderBy('createdAt', 'desc')
            .limit(200)
            .onSnapshot(
                (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
                (err) => {
                    console.error('subscribeAdminAlerts:', err);
                    onError?.(err as unknown as Error);
                    cb([]);
                }
            );
    },

    // Emergencies have their own query so a busy alert feed can never push one out of the newest-200 window.
    subscribeEmergencyAlerts: (
        cb: (alerts: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('admin_alerts')
            .where('type', 'in', EMERGENCY_ALERT_TYPES)
            .onSnapshot(
                (snap) => cb(snap.docs
                    .map((d): Record<string, any> => ({ id: d.id, ...d.data() }))
                    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))),
                (err) => { console.error('subscribeEmergencyAlerts:', err); onError?.(err as unknown as Error); cb([]); }
            );
    },

    resolveAdminAlert: async (alertId: string, resolvedBy?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        // Attribute to the signed-in operator (matches assignAgentAction et al.)
        // unless an explicit actor is passed.
        const resolver = resolvedBy || auth?.currentUser?.uid;
        await db.collection('admin_alerts').doc(alertId).update({
            resolved: true,
            resolvedAt: new Date().toISOString(),
            ...(resolver ? { resolvedBy: resolver } : {}),
        });
    },

    // ==================== ADMIN EXECUTION CALLABLES (U3) ====================
    // Admin-gated backend callables that make Control Room / verification /
    // ticket / dispute / ledger exception handling executable (not note-only).
    // Auth + admin-role is enforced server-side by requireAdmin.

    adminReviewCaregiverException: async (
        caregiverId: string,
        decision: 'approve' | 'reject' | 'request_info',
        note?: string
    ): Promise<{ success: boolean; bookable: boolean; verificationStatus: string }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_review_caregiver_exception');
        const result = await fn({ caregiverId, decision, note });
        return result.data as any;
    },

    adminSuspendUser: async (userId: string, reason: string): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_suspend_user');
        const result = await fn({ userId, reason });
        return result.data as any;
    },

    adminRestoreUser: async (userId: string, note?: string): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_restore_user');
        const result = await fn({ userId, note });
        return result.data as any;
    },

    adminResolveDispute: async (
        appointmentId: string,
        outcome: 'approve' | 'reject',
        opts?: { finalTotalHours?: number; note?: string }
    ): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_resolve_dispute');
        const result = await fn({ appointmentId, outcome, ...opts });
        return result.data as any;
    },

    adminReviewInvoiceException: async (
        alertId: string,
        resolution: 'resolved' | 'writeoff' | 'retry_scheduled',
        note?: string
    ): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_review_invoice_exception');
        const result = await fn({ alertId, resolution, note });
        return result.data as any;
    },

    adminRetryAgentAction: async (
        ledgerId: string,
        idempotencyKey: string,
        opts?: { replayToolName?: string; replayInput?: Record<string, unknown> }
    ): Promise<{ success: boolean; error?: string }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_retry_agent_action');
        const result = await fn({ ledgerId, idempotencyKey, ...opts });
        return result.data as any;
    },

    // ==================== CONTROL ROOM RECOVERY CALLABLES (U4) ====================
    // Backend-executable recovery: each is admin-gated by requireAdmin, writes an
    // audit record, transitions ledger/pending/alert state, is idempotency-keyed,
    // and fails visibly (never false success). High-risk replays require confirm.

    adminRetryLinqDelivery: async (
        idempotencyKey: string,
        opts: { ledgerId?: string; chatId?: string; phone?: string; text?: string }
    ): Promise<{ success: boolean; error?: string }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_retry_linq_delivery');
        const result = await fn({ idempotencyKey, ...opts });
        return result.data as any;
    },

    adminReplayPendingAction: async (
        pendingActionId: string,
        idempotencyKey: string,
        confirm: boolean
    ): Promise<{ success: boolean; error?: string }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_replay_pending_action');
        const result = await fn({ pendingActionId, idempotencyKey, confirm });
        return result.data as any;
    },

    adminCancelPendingAction: async (
        pendingActionId: string,
        reason: string
    ): Promise<{ success: boolean; executed: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_cancel_pending_action');
        const result = await fn({ pendingActionId, reason });
        return result.data as any;
    },

    adminAssignRecoveryOwner: async (
        target: { ledgerId?: string; alertId?: string },
        owner: { ownerUid?: string; ownerLabel?: string }
    ): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_assign_recovery_owner');
        const result = await fn({ ...target, ...owner });
        return result.data as any;
    },

    adminMarkRecoveryComplete: async (
        target: { ledgerId?: string; alertId?: string },
        reason: string
    ): Promise<{ success: boolean }> => {
        if (!isConfigured || !functions) throw new Error('Not connected');
        const fn = functions.httpsCallable('v1-admin_mark_recovery_complete');
        const result = await fn({ ...target, reason });
        return result.data as any;
    },

    assignAgentAction: async (entryId: string, adminUid?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const uid = adminUid || auth?.currentUser?.uid;
        if (!uid) throw new Error('Admin user is required');
        await db.collection('agent_action_ledger').doc(entryId).update({
            assignedTo: uid,
            assignedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        });
    },

    requestAgentActionRetry: async (entryId: string, reason: string, adminUid?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const uid = adminUid || auth?.currentUser?.uid;
        if (!uid) throw new Error('Admin user is required');
        const cleanReason = reason.trim();
        if (!cleanReason) throw new Error('Retry reason is required');
        await db.collection('agent_action_ledger').doc(entryId).update({
            recoveryAction: 'retry_requested',
            operatorNotes: cleanReason.slice(0, 1000),
            retryCount: firebase.firestore.FieldValue.increment(1),
            lastRetryAt: new Date().toISOString(),
            assignedTo: uid,
            assignedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        });
    },

    markAgentActionHandled: async (entryId: string, handledReason: string, adminUid?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const uid = adminUid || auth?.currentUser?.uid;
        if (!uid) throw new Error('Admin user is required');
        const cleanReason = handledReason.trim();
        if (!cleanReason) throw new Error('Handled reason is required');
        await db.collection('agent_action_ledger').doc(entryId).update({
            status: 'cancelled',
            handledBy: uid,
            handledAt: new Date().toISOString(),
            handledReason: cleanReason.slice(0, 1000),
            updatedAt: new Date().toISOString(),
        });
    },

    cancelPendingAction: async (actionId: string, reason: string, adminUid?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const uid = adminUid || auth?.currentUser?.uid;
        if (!uid) throw new Error('Admin user is required');
        const cleanReason = reason.trim();
        if (!cleanReason) throw new Error('Cancel reason is required');
        await db.collection('pending_actions').doc(actionId).update({
            status: 'rejected',
            resolvedAt: new Date().toISOString(),
            cancelledAt: new Date().toISOString(),
            cancelledBy: uid,
            operatorNotes: cleanReason.slice(0, 1000),
            recoveryAction: 'admin_cancelled',
        });
    },

    reproposePendingAction: async (actionId: string, reason: string, adminUid?: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const uid = adminUid || auth?.currentUser?.uid;
        if (!uid) throw new Error('Admin user is required');
        const cleanReason = reason.trim();
        if (!cleanReason) throw new Error('Re-proposal reason is required');
        const now = Date.now();
        await db.collection('pending_actions').doc(actionId).update({
            status: 'awaiting',
            proposedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 15 * 60 * 1000).toISOString(),
            resolvedAt: null,
            // Clear terminal artifacts from the prior cancel/execution so the
            // re-opened (awaiting) doc doesn't carry contradictory state.
            cancelledAt: null,
            cancelledBy: null,
            executionPreview: null,
            executingStartedAt: null,
            reProposedAt: new Date(now).toISOString(),
            reProposedBy: uid,
            operatorNotes: cleanReason.slice(0, 1000),
            recoveryAction: 'admin_reproposed',
        });
    },

    subscribeAgentActionLedger: (
        cb: (entries: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) {
            cb([]);
            return () => {};
        }
        return db.collection('agent_action_ledger')
            .orderBy('updatedAt', 'desc')
            .limit(250)
            .onSnapshot(
                (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
                (err) => {
                    console.error('subscribeAgentActionLedger:', err);
                    onError?.(err as unknown as Error);
                    cb([]);
                }
            );
    },

    subscribeCaraTurnMetrics: (
        cb: (entries: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) {
            cb([]);
            return () => {};
        }
        return db.collection('cara_turn_metrics')
            .orderBy('at', 'desc')
            .limit(150)
            .onSnapshot(
                (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
                (err) => {
                    console.error('subscribeCaraTurnMetrics:', err);
                    onError?.(err as unknown as Error);
                    cb([]);
                }
            );
    },

    subscribePendingActions: (
        cb: (actions: Array<Record<string, any>>) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) {
            cb([]);
            return () => {};
        }
        return db.collection('pending_actions')
            .orderBy('proposedAt', 'desc')
            .limit(150)
            .onSnapshot(
                (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
                (err) => {
                    console.error('subscribePendingActions:', err);
                    onError?.(err as unknown as Error);
                    cb([]);
                }
            );
    },

    // Count of unreviewed user reports — drives the admin Reports tab badge.
    subscribeNewReportsCount: (
        cb: (count: number) => void,
        onError?: (err: Error) => void
    ): (() => void) => {
        if (!isConfigured || !db) {
            cb(0);
            return () => {};
        }
        return db.collection('reports')
            .where('status', '==', 'new')
            .onSnapshot(
                (snap) => cb(snap.size),
                (err) => {
                    console.error('subscribeNewReportsCount:', err);
                    onError?.(err as unknown as Error);
                    cb(0);
                }
            );
    },

    // ==================== COORDINATOR METHODS ====================

    getCareCoordinators: async (): Promise<any[]> => {
        if (!isConfigured || !db) return [];
        try {
            const snap = await db.collection('coordinators').get();
            return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        } catch { return []; }
    },

    createCareCoordinator: async (data: any): Promise<any> => {
        if (!isConfigured || !db) throw new Error('Not connected');
        const ref = await db.collection('coordinators').add({ ...data, createdAt: new Date().toISOString() });
        return { id: ref.id, ...data };
    },

    updateCareCoordinator: async (id: string, data: any): Promise<void> => {
        if (!isConfigured || !db) return;
        await db.collection('coordinators').doc(id).update(data);
    },

    // ==================== REFERRAL SYSTEM ====================
    // U4 (2026-07-20): dead web referral readers getReferralStats/getReferrals
    // removed — zero callers; referrals are SMS/server-owned by product decision.
    // The backend referral flow (processReferral + v1-resolveReferrerByCode) is
    // preserved for caregiver referral links; the family email invite was removed 2026-09-23.

    /**
     * Send referral invite via email
     */
    /**
     * Process referral on new user signup
     */
    processReferral: async (referralCode: string, newUserId: string) => {
        if (!isConfigured || !db) {
            return;
        }

        try {
            const now = new Date().toISOString();
            const directReferralRef = db.collection('referrals').doc(referralCode);
            const directReferralSnap = await directReferralRef.get();
            if (directReferralSnap.exists) {
                const referral = directReferralSnap.data() || {};
                const referrerId = referral.referrerUserId || referral.referrerId;
                await directReferralRef.update({
                    referredId: newUserId,
                    referredUserId: newUserId,
                    status: ['approved', 'first_booking_completed', 'successful', 'rejected'].includes(referral.status)
                        ? referral.status
                        : 'started',
                    startedAt: referral.startedAt || now,
                    updatedAt: now
                });
                await db.collection('users').doc(newUserId).set({
                    referralCode: generateReferralCode(),
                    ...(referrerId ? { referredBy: referrerId } : {}),
                    sourceReferralId: directReferralSnap.id,
                }, { merge: true });
                return;
            }

            // Find referrer via a server-side callable. Clients can no longer
            // query the users collection (the list rule is admin-only, to stop
            // full-directory enumeration), so the Admin SDK does the lookup.
            // No match → return, same as the old empty-snapshot behavior.
            if (!functions) return;
            const resolveFn = functions.httpsCallable('v1-resolveReferrerByCode');
            const resolveRes = await resolveFn({ code: referralCode });
            const referrerId = (resolveRes.data as { referrerId?: string })?.referrerId;
            if (!referrerId) return;

            // Update referral record
            const referralSnapshot = await db.collection('referrals')
                .where('referralCode', '==', referralCode)
                .where('referredId', '==', null)
                .limit(1)
                .get();

            if (!referralSnapshot.empty) {
                await referralSnapshot.docs[0].ref.update({
                    referredId: newUserId,
                    referredUserId: newUserId,
                    status: 'started',
                    startedAt: now,
                    updatedAt: now
                });
            }

            // Referral benefits (referredBy + $25 referralCredit) are granted
            // server-side by v1-resolveReferrerByCode above — referralCredit
            // is client-write-blocked in firestore.rules, so writing it here
            // would fail the whole update.
            await db.collection('users').doc(newUserId).update({
                referralCode: generateReferralCode(),
            });
        } catch (error) {
            console.error('Failed to process referral:', error);
        }
    },

    // ==================== PHASE 2 FEATURES ====================

    // --- VIDEO UPDATES / MEDIA GALLERY ---
    // U4 (2026-07-20): the media_updates Phase-2 block (createMediaUpdate,
    // getMediaForClient, subscribeToMediaUpdates, notifyFamilyOfMediaUpdate,
    // likeMedia, addComment) was removed — zero callers and zero production
    // documents. No web reader or writer of media_updates remains.

    // --- SMART CARE PLAN V2 ---

    getSmartCarePlan: async (clientId: string): Promise<any | null> => {
        if (!isConfigured || !db) return null;
        
        try {
            const doc = await db.collection('smart_care_plans').doc(clientId).get();
            if (doc.exists) return doc.data();
            return null;
        } catch (e) {
            return null;
        }
    },

    saveSmartCarePlan: async (clientId: string, plan: any) => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        
        await db.collection('smart_care_plans').doc(clientId).set({
            ...plan,
            updatedAt: new Date().toISOString()
        }, { merge: true });
    },

    // --- RECOGNITION CENTER ---

    getCaregiverBadges: async (caregiverId: string): Promise<any[]> => {
        if (!isConfigured || !db) return [];
        
        try {
            const doc = await db.collection('caregiver_badges').doc(caregiverId).get();
            if (doc.exists) return doc.data()?.badges || [];
            return [];
        } catch (e) {
            return [];
        }
    },

    getCaregiverMilestones: async (caregiverId: string): Promise<any[]> => {
        if (!isConfigured || !db) return [];
        
        try {
            const doc = await db.collection('caregiver_milestones').doc(caregiverId).get();
            if (doc.exists) return doc.data()?.milestones || [];
            return [];
        } catch (e) {
            return [];
        }
    },

    // U4 (2026-07-20): getCaregiverOfMonth (caregiver_of_month) and
    // getPeerRecognitions (peer_recognitions) removed — zero callers and zero
    // production documents.

    /**
     * Check if an email is already registered in the system
     * Returns true if email exists, false otherwise
     */
    checkEmailExists: async (email: string): Promise<boolean> => {
        if (!isConfigured || !auth) {
            throw new Error("Authentication service not configured");
        }

        try {
            // Use Firebase's fetchSignInMethodsForEmail to check if email exists
            const methods = await auth.fetchSignInMethodsForEmail(email.toLowerCase().trim());
            return methods.length > 0;
        } catch (error) {
            console.error('Error checking email existence:', error);
            // Don't expose specific errors to prevent email enumeration attacks
            // Return false to allow signup to proceed and fail naturally if email exists
            return false;
        }
    },

    // Live admin invoice list (InvoicingTab). Invoices are created/updated
    // server-side only (createInvoice / processClientApproval, Admin SDK), so
    // the admin table needs a listener to reflect those writes without a refresh.
    subscribeToInvoices: (onUpdate: (invoices: Invoice[]) => void): (() => void) => {
        if (!isConfigured || !db) { onUpdate([]); return () => {}; }
        return db.collection('invoices')
            .orderBy('createdAt', 'desc')
            .onSnapshot(snapshot => {
                onUpdate(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as Invoice[]);
            }, error => {
                console.error('Invoices subscription error:', error);
            });
    },

    // --- INTAKE LEADS MANAGEMENT ---
    subscribeToIntakeLeads: (callback: (leads: any[]) => void) => {
        if (!isConfigured || !db) {
            callback([]);
            return () => {};
        }

        return db.collection('clientIntakes')
            .orderBy('createdAt', 'desc')
            .onSnapshot(snapshot => {
                const leads = snapshot.docs.map(doc => ({
                    userId: doc.id,
                    ...doc.data()
                }));
                callback(leads);
            }, error => {
                console.error('Intake leads subscription error:', error);
                callback([]);
            });
    },

    updateIntakeLead: async (userId: string, updates: { status?: string; contactedAt?: string; notes?: string }) => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        
        await db.collection('clientIntakes').doc(userId).update({
            ...updates,
            updatedAt: new Date().toISOString()
        });
    },

    // Own-doc payout fields (stripeAccountId, payoutsEnabled, chargesEnabled,
    // stripeOnboardingComplete, detailsSubmitted) — moved off the
    // world-readable caregivers/{id} parent to the owner-only private/payout
    // subdoc. Readable only by the owner or an admin.
    getOwnCaregiverPayoutFields: async (uid: string): Promise<Record<string, any>> => {
        if (!isConfigured || !db || !uid) return {};
        try {
            const snap = await db.collection('caregivers').doc(uid).collection('private').doc('payout').get();
            return snap.exists ? (snap.data() as Record<string, any>) : {};
        } catch { return {}; }
    },

};

export const stripeService = externalStripeService;
// Export storageService for convenience
export { storageService };

/**
 * ONE caregiver profile-photo path on the site and Evia (sweep C7, 2026-10-11):
 * Storage object `profile-photos/caregivers/{uid}` (one object, overwritten on a
 * new upload — the profile page's AvatarUpload path, and Evia's /upload/photo
 * writes the same object: functions/src/agents/onboardingAgent.ts
 * CAREGIVER_PROFILE_PHOTO_PATH). The wizard and the profile page both call this;
 * the record fields are `photo` + its mirrors `photoURL` / `profilePhoto`
 * (CAREGIVER_PHOTO_FIELDS). The old caregivers/{uid}/documents/profilePhoto_* file
 * and the `documents.profilePhoto` map are no longer written anywhere.
 */
export const CAREGIVER_PROFILE_PHOTO_PATH = (uid: string) => `profile-photos/caregivers/${uid}`;
export const CAREGIVER_PHOTO_FIELDS = (url: string) => ({ photo: url, photoURL: url, profilePhoto: url });
export async function uploadCaregiverProfilePhoto(uid: string, file: File): Promise<string> {
    if (!file.type.startsWith('image/')) throw new Error('Please select an image file');
    if (file.size > 5 * 1024 * 1024) throw new Error('Photo must be under 5MB');
    if (!storage) throw new Error('Storage not initialized. Please refresh and try again.');
    try {
        const ref = storage.ref().child(CAREGIVER_PROFILE_PHOTO_PATH(uid));
        const snap = await ref.put(file, { contentType: file.type, customMetadata: { uploadedBy: uid, uploadTime: new Date().toISOString(), originalName: file.name } });
        return await snap.ref.getDownloadURL();
    } catch (error: any) {
        const code = error?.code || '';
        if (code === 'storage/unauthorized') throw new Error('Upload permission denied. Please make sure you are logged in.');
        if (code === 'storage/quota-exceeded') throw new Error('Storage quota exceeded. Please contact support.');
        if (code === 'storage/invalid-checksum' || code === 'storage/canceled') throw new Error('Upload interrupted. Please try again.');
        throw new Error(error?.message || 'Failed to upload photo. Please try again.');
    }
}

// authService is an alias for dbService
export { dbService as authService };

/**
 * Generate a unique referral code
 */
function generateReferralCode(): string {
    return 'CARE' + Math.random().toString(36).substring(2, 8).toUpperCase();
}

// ==========================================
// SHIFT HOURS (per-shift submit / review / Stripe)
// ==========================================

export const shiftHoursService = {
    submit: async (
        shiftId: string,
        startTime: string,
        endTime: string,
        lineItems?: Array<{ type: string; label: string; note: string; amount: number }>,
    ) => {
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-submitShiftHours');
        const res = await fn({ shiftId, startTime, endTime, lineItems: lineItems ?? [], ...(actingContext ? { actingForUid: actingContext.uid } : {}) });
        return res.data as { success: boolean; shiftId: string; totalHours: number };
    },

    // Care provider changes hours already submitted, before the family responds (2026-12-10).
    editSubmitted: async (appointmentId: string, startTime: string, endTime: string) => {
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-editSubmittedShiftHours');
        const res = await fn({ appointmentId, startTime, endTime, ...(actingContext ? { actingForUid: actingContext.uid } : {}) });
        return res.data as { success: boolean; changed: boolean; totalHours: number; grossPay?: number; requiresExplicitApproval?: boolean };
    },

    review: async (
        appointmentId: string,
        action: 'approve' | 'propose_correction' | 'accept_counter' | 'escalate',
        proposed?: { startTime: string; endTime: string; reason?: string; lineItems?: Array<{ type: string; label: string; note: string; amount: number }> }
    ) => {
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-reviewShiftHours');
        const res = await fn({
            ...(actingContext ? { actingForUid: actingContext.uid } : {}),
            appointmentId,
            action,
            proposedStartTime: proposed?.startTime,
            proposedEndTime: proposed?.endTime,
            proposalReason: proposed?.reason,
            lineItems: proposed?.lineItems,
        });
        return res.data as { success: boolean };
    },

    respondToCorrection: async (
        appointmentId: string,
        action: 'accept' | 'counter_propose',
        counter?: { startTime: string; endTime: string; note?: string; lineItems?: Array<{ type: string; label: string; note: string; amount: number }> }
    ) => {
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-respondToCorrection');
        const res = await fn({
            ...(actingContext ? { actingForUid: actingContext.uid } : {}),
            appointmentId,
            action,
            counterStartTime: counter?.startTime,
            counterEndTime: counter?.endTime,
            counterNote: counter?.note,
            counterLineItems: counter?.lineItems,
        });
        return res.data as { success: boolean };
    },

    adminResolve: async (appointmentId: string, finalStartTime: string, finalEndTime: string, note?: string) => {
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-adminResolveShiftHours');
        const res = await fn({ appointmentId, finalStartTime, finalEndTime, note });
        return res.data as { success: boolean };
    },

    retryPayment: async (appointmentId: string) => {
        // Admin assist (2026-10-22): a payment stays with the person — the server would otherwise honour the admin's own role.
        if (actingContext) throw new Error(ACTING_LINK_ONLY_MESSAGE);
        if (!isConfigured || !functions) throw new Error('Firebase not configured');
        const fn = functions.httpsCallable('v1-retryShiftPayment');
        const res = await fn({ appointmentId });
        return res.data as { success: boolean; error?: string };
    },

    // updateBookingPaymentMethod / confirmCashReceived (switch a booking
    // between credit/cash/venmo/zelle, and caregiver-confirm an offline
    // receipt) were removed along with cash itself (Hamse, 2026-08-23) —
    // every booking is charged by card now.

    subscribeForCaregiver: (caregiverId: string, cb: (rows: any[]) => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('shiftHours')
            .where('caregiverId', '==', caregiverId)
            .orderBy('submittedAt', 'desc')
            .onSnapshot(
                snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
                _err => cb([])
            );
    },

    subscribeForClient: (clientId: string, cb: (rows: any[]) => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('shiftHours')
            .where('clientId', '==', clientId)
            .orderBy('submittedAt', 'desc')
            .onSnapshot(
                snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
                _err => cb([])  // index missing or permission error — stop the spinner
            );
    },

    subscribeForAdmin: (cb: (rows: any[]) => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('shiftHours')
            .where('status', 'in', ['disputed_admin_review', 'payment_failed', 'requires_admin_review'])
            .orderBy('submittedAt', 'desc')
            .onSnapshot(snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data() }))));
    },

    getForAppointment: async (appointmentId: string) => {
        if (!isConfigured || !db) return null;
        const doc = await db.collection('shiftHours').doc(appointmentId).get();
        return doc.exists ? { id: doc.id, ...doc.data() } : null;
    },
};

// ─── Admin-only helpers ──────────────────────────────────────────────────────

export interface AdminAssistQueueRequest {
    type: 'request_consent' | 'end_consent' | 'send_link' | 'human_on' | 'human_off' | 'team_text' | 'viewed' | 'name_use_verified' | 'name_keep_account';
    uid: string;
    role: 'client' | 'caregiver';
    linkKind?: string;
    /** type team_text: the reply the team sends into the person's thread. */
    text?: string;
    /** type name_keep_account: why the account name is kept over the verified one. */
    reason?: string;
    adminUid: string;
    adminName: string;
}
/** The flat human-mode fields on users/{uid} (server-written, agents/humanMode.ts). */
export interface HumanModeFields {
    humanModeOn?: boolean;
    humanModeSince?: string;
    humanModeReason?: string;
    humanModeByName?: string;
    humanModeUnread?: number;
    humanModeLastText?: string;
    humanModeLastAt?: string;
    humanModeEndedAt?: string;
}
/** Admin presence (2026-10-22): one doc per admin while they act for / view a person — written by the admin's own browser, refreshed every minute. */
export interface AdminPresence {
    adminUid: string;
    adminName: string;
    uid: string;
    role: 'client' | 'caregiver';
    personName: string;
    mode: 'act' | 'view';
    since: string;
    lastSeen: string;
}
export interface OpenSessionRow {
    key: string;
    uid: string;
    role: 'client' | 'caregiver';
    personName: string;
    adminUid: string;
    adminName: string;
    /** act = on their pages inside a YES window; view = looking only; window = YES given, nobody on their pages right now. */
    kind: 'act' | 'view' | 'window';
    since: string;
    until?: string;
    lastSeen?: string;
}
export interface HumanQueueRow {
    uid: string;
    role: 'client' | 'caregiver';
    name: string;
    phone?: string;
    since?: string;
    reason?: string;
    byName?: string;
    lastText?: string;
    lastAt?: string;
    unread: number;
}
export interface AdminAssistState {
    status: 'requested' | 'granted' | 'declined' | 'ended' | 'expired';
    phone?: string;
    requestedAt?: string;
    requestedBy?: { uid: string; name: string };
    grantedAt?: string;
    until?: string;
    endedAt?: string;
    lastReply?: string;
}
export interface EviaThreadMessage {
    id: string;
    senderId: string;
    text: string;
    source?: string;
    createdAt: string;
}
export interface AdminNote {
    id: string;
    subjectUid: string;
    subjectRole: 'caregiver' | 'client';
    body: string;
    authorUid: string;
    authorName: string;
    createdAt?: firebase.firestore.Timestamp | null;
    updatedAt?: firebase.firestore.Timestamp | null;
}

export interface PersonAuditEntry {
    id: string;
    eventType: string;
    userId?: string;
    phone?: string;
    data: Record<string, unknown>;
    timestamp: string;
}

export const adminService = {
    getAllAppointments: async (): Promise<import('../types').Appointment[]> => {
        if (!isConfigured || !db) return [];
        try {
            const snap = await db.collection('appointments').orderBy('isoDate', 'desc').limit(500).get();
            return snap.docs.map(d => ({ id: d.id, ...d.data() } as import('../types').Appointment));
        } catch { return []; }
    },

    cancelAppointment: async (appointmentId: string, reason: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('appointments').doc(appointmentId).update({
            status: 'cancelled',
            cancellationReason: reason,
            cancelledBy: 'admin',
            cancelledAt: new Date().toISOString(),
        });
    },

    getAllReviews: async (): Promise<import('../types').Review[]> => {
        if (!isConfigured || !db) return [];
        try {
            const snap = await db.collection('reviews').orderBy('date', 'desc').limit(500).get();
            return snap.docs.map(d => ({ id: d.id, ...d.data() } as import('../types').Review));
        } catch { return []; }
    },

    deleteReview: async (reviewId: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('reviews').doc(reviewId).delete();
    },

    // Internal notes on a person (2026-12-10): admins only, never shown to the person.
    subscribeAdminNotes: (subjectUid: string, cb: (notes: AdminNote[]) => void, onError?: (e: Error) => void): (() => void) => {
        if (!isConfigured || !db) { cb([]); return () => {}; }
        return db.collection('adminNotes').where('subjectUid', '==', subjectUid).onSnapshot(
            snap => cb(snap.docs
                .map(d => ({ id: d.id, ...d.data() } as AdminNote))
                .sort((a, b) => (b.createdAt?.toMillis?.() ?? Infinity) - (a.createdAt?.toMillis?.() ?? Infinity))),
            err => { reportError(err, { where: 'subscribeAdminNotes' }); onError?.(err); },
        );
    },

    addAdminNote: async (subjectUid: string, subjectRole: 'caregiver' | 'client', body: string, author: { uid: string; name: string }): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        if (actingContext) throw new Error('Stop acting for this person before adding a note.');
        await db.collection('adminNotes').add({
            subjectUid,
            subjectRole,
            body: body.trim(),
            authorUid: author.uid,
            authorName: author.name,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
    },

    updateAdminNote: async (noteId: string, body: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        if (actingContext) throw new Error('Stop acting for this person before editing a note.');
        await db.collection('adminNotes').doc(noteId).update({
            body: body.trim(),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
    },

    deleteAdminNote: async (noteId: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        if (actingContext) throw new Error('Stop acting for this person before deleting a note.');
        await db.collection('adminNotes').doc(noteId).delete();
    },

    unbanUser: async (uid: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('users').doc(uid).update({ isBanned: false, suspendedUntil: null, suspensionReason: null });
    },

    suspendUser: async (uid: string, reason: string, days: number): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        const until = new Date();
        until.setDate(until.getDate() + days);
        await db.collection('users').doc(uid).update({
            isSuspended: true,
            suspendedUntil: until.toISOString(),
            suspensionReason: reason,
        });
    },

    unsuspendUser: async (uid: string): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('users').doc(uid).update({ isSuspended: false, suspendedUntil: null, suspensionReason: null });
    },

    // ── Admin assist (2026-10-22): consent strip, send-link buttons, per-person audit log ──
    // The admin page asks the server through adminAssistQueue (no new public callables —
    // GCP org policy); the server answers on the queue doc (processedAt/error) and keeps the
    // consent state on adminAssist/{uid}. Read by components/admin/AdminAssistStrip,
    // AdminSendLinks and PersonAuditLog.
    queueAdminAssist: async (req: AdminAssistQueueRequest): Promise<string> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        const ref = await db.collection('adminAssistQueue').add({
            ...req,
            createdAt: new Date().toISOString(),
            processedAt: null,
            error: null,
        });
        return ref.id;
    },
    /** Follow one queued request until the server has processed it (or the timeout). */
    watchAdminAssistRequest: (
        requestId: string,
        onDone: (result: { error: string | null }) => void,
        timeoutMs = 30000,
    ): (() => void) => {
        if (!isConfigured || !db) { onDone({ error: 'Database not connected' }); return () => {}; }
        let finished = false;
        const unsub = db.collection('adminAssistQueue').doc(requestId).onSnapshot((snap) => {
            const d = snap.data() as { processedAt?: unknown; error?: string | null } | undefined;
            if (!d || !d.processedAt || finished) return;
            finished = true; unsub(); clearTimeout(timer);
            onDone({ error: d.error ?? null });
        }, () => { if (!finished) { finished = true; clearTimeout(timer); onDone({ error: 'Could not follow the request' }); } });
        const timer = setTimeout(() => { if (!finished) { finished = true; unsub(); onDone({ error: 'No answer from the server yet — check the audit log' }); } }, timeoutMs);
        return () => { finished = true; unsub(); clearTimeout(timer); };
    },
    /** The person's consent state, live. */
    watchAdminAssist: (uid: string, onState: (state: AdminAssistState | null) => void): (() => void) => {
        if (!isConfigured || !db) { onState(null); return () => {}; }
        return db.collection('adminAssist').doc(uid).onSnapshot(
            (snap) => onState(snap.exists ? (snap.data() as AdminAssistState) : null),
            () => onState(null),
        );
    },
    /** The admin's own presence while acting for / viewing a person (admin_presence/{adminUid}). */
    setAdminPresence: async (p: AdminPresence): Promise<void> => {
        if (!isConfigured || !db) return;
        await db.collection('admin_presence').doc(p.adminUid).set(p);
    },
    clearAdminPresence: async (adminUid: string): Promise<void> => {
        if (!isConfigured || !db) return;
        await db.collection('admin_presence').doc(adminUid).delete().catch(swallow('api: background step 2'));
    },
    /** Every account the team is acting for or viewing right now (YES windows + fresh presence), live. */
    watchOpenSessions: (onRows: (rows: OpenSessionRow[]) => void): (() => void) => {
        if (!isConfigured || !db) { onRows([]); return () => {}; }
        const FRESH_MS = 3 * 60 * 1000;
        let windows: Array<{ uid: string; role: 'client' | 'caregiver'; adminUid: string; adminName: string; since: string; until: string }> = [];
        let presence: AdminPresence[] = [];
        const names = new Map<string, string>();
        const nameFor = async (uid: string): Promise<string> => {
            if (names.has(uid)) return names.get(uid)!;
            const u = (await db!.collection('users').doc(uid).get().catch(() => null))?.data() as Record<string, unknown> | undefined;
            const n = u ? ([u.firstName, u.lastName].filter((x) => typeof x === 'string' && x).join(' ').trim() || (typeof u.name === 'string' ? u.name : '') || (typeof u.displayName === 'string' ? u.displayName : '') || (typeof u.email === 'string' ? u.email : '')) : '';
            names.set(uid, n || 'Unnamed account');
            return names.get(uid)!;
        };
        const emit = async () => {
            const now = Date.now();
            const rows: OpenSessionRow[] = [];
            const fresh = presence.filter((p) => now - Date.parse(p.lastSeen) < FRESH_MS);
            for (const p of fresh) rows.push({ key: `p:${p.adminUid}`, uid: p.uid, role: p.role, personName: p.personName, adminUid: p.adminUid, adminName: p.adminName, kind: p.mode, since: p.since, lastSeen: p.lastSeen });
            for (const w of windows) {
                if (Date.parse(w.until) <= now) continue;
                const onPages = fresh.some((p) => p.uid === w.uid && p.mode === 'act');
                if (onPages) { const r = rows.find((x) => x.uid === w.uid && x.kind === 'act'); if (r) r.until = w.until; continue; }
                rows.push({ key: `w:${w.uid}`, uid: w.uid, role: w.role, personName: await nameFor(w.uid), adminUid: w.adminUid, adminName: w.adminName, kind: 'window', since: w.since, until: w.until });
            }
            rows.sort((a, b) => (a.since < b.since ? 1 : -1));
            onRows(rows);
        };
        const unsubA = db.collection('adminAssist').where('status', '==', 'granted').onSnapshot((snap) => {
            windows = snap.docs.map((d) => {
                const s = d.data() as Record<string, any>;
                return { uid: d.id, role: s.role === 'caregiver' ? 'caregiver' : 'client', adminUid: String(s.requestedBy?.uid ?? ''), adminName: String(s.requestedBy?.name ?? ''), since: String(s.grantedAt ?? s.requestedAt ?? ''), until: String(s.until ?? '') };
            });
            void emit();
        }, () => { windows = []; void emit(); });
        const unsubP = db.collection('admin_presence').onSnapshot((snap) => {
            presence = snap.docs.map((d) => d.data() as AdminPresence);
            void emit();
        }, () => { presence = []; void emit(); });
        const timer = setInterval(() => { void emit(); }, 30000);
        return () => { unsubA(); unsubP(); clearInterval(timer); };
    },
    /** The person's human-mode fields, live (users/{uid}). */
    watchHumanMode: (uid: string, onFields: (fields: HumanModeFields | null) => void): (() => void) => {
        if (!isConfigured || !db) { onFields(null); return () => {}; }
        return db.collection('users').doc(uid).onSnapshot(
            (snap) => onFields(snap.exists ? (snap.data() as HumanModeFields) : null),
            () => onFields(null),
        );
    },
    /** Everyone whose human-mode switch is on, newest activity first, live. */
    watchHumanQueue: (onRows: (rows: HumanQueueRow[], error?: string) => void): (() => void) => {
        if (!isConfigured || !db) { onRows([], 'Database not connected'); return () => {}; }
        return db.collection('users').where('humanModeOn', '==', true).orderBy('humanModeLastAt', 'desc').limit(200)
            .onSnapshot(
                (snap) => onRows(snap.docs.map((d) => {
                    const u = d.data() as Record<string, unknown>;
                    const name = [u.firstName, u.lastName].filter((x) => typeof x === 'string' && x).join(' ').trim()
                        || (typeof u.name === 'string' ? u.name : '') || (typeof u.displayName === 'string' ? u.displayName : '') || (typeof u.email === 'string' ? u.email : '') || d.id;
                    return {
                        uid: d.id,
                        role: u.userType === 'caregiver' ? 'caregiver' : 'client',
                        name,
                        phone: typeof u.phone === 'string' ? u.phone : undefined,
                        since: typeof u.humanModeSince === 'string' ? u.humanModeSince : undefined,
                        reason: typeof u.humanModeReason === 'string' ? u.humanModeReason : undefined,
                        byName: typeof u.humanModeByName === 'string' ? u.humanModeByName : undefined,
                        lastText: typeof u.humanModeLastText === 'string' ? u.humanModeLastText : undefined,
                        lastAt: typeof u.humanModeLastAt === 'string' ? u.humanModeLastAt : undefined,
                        unread: typeof u.humanModeUnread === 'number' ? u.humanModeUnread : 0,
                    };
                })),
                (err) => onRows([], err?.code === 'failed-precondition' ? 'The list index is still building — try again in a minute' : 'Could not load the list'),
            );
    },
    /** The person's Evia text thread (threads/cara_{uid}/messages, server-mirrored), oldest first, live. */
    watchEviaThread: (uid: string, onMessages: (messages: EviaThreadMessage[], error?: string) => void): (() => void) => {
        if (!isConfigured || !db) { onMessages([], 'Database not connected'); return () => {}; }
        const parseTs = (raw: unknown): string => {
            if (typeof raw === 'string') return raw;
            if (raw && typeof (raw as { toDate?: () => Date }).toDate === 'function') return (raw as { toDate: () => Date }).toDate().toISOString();
            return '';
        };
        return db.collection('threads').doc(`cara_${uid}`).collection('messages')
            .orderBy('createdAt', 'asc').limitToLast(300)
            .onSnapshot(
                (snap) => onMessages(snap.docs.map((d) => {
                    const m = d.data() as Record<string, unknown>;
                    return { id: d.id, senderId: String(m.senderId ?? ''), text: String(m.text ?? ''), source: typeof m.source === 'string' ? m.source : undefined, createdAt: parseTs(m.createdAt) };
                })),
                (err) => onMessages([], err?.code === 'permission-denied' ? 'This thread is not readable from the admin' : 'Could not load the thread'),
            );
    },
    /** Everything logged for one person (by uid and, when known, by phone), newest first. */
    getPersonAuditLog: async (uid: string, phone?: string, max = 200): Promise<PersonAuditEntry[]> => {
        if (!isConfigured || !db) return [];
        const byId = new Map<string, PersonAuditEntry>();
        const parseTs = (raw: unknown): string => {
            if (typeof raw === 'string') return raw;
            if (raw && typeof (raw as { toDate?: () => Date }).toDate === 'function') return (raw as { toDate: () => Date }).toDate().toISOString();
            return '';
        };
        const take = (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => {
            for (const doc of snap.docs) {
                const d = doc.data();
                byId.set(doc.id, {
                    id: doc.id,
                    eventType: String(d.eventType ?? 'unknown'),
                    userId: d.userId as string | undefined,
                    phone: d.phone as string | undefined,
                    data: (d.data as Record<string, unknown>) ?? {},
                    timestamp: parseTs(d.timestamp),
                });
            }
        };
        take(await db.collection('agent_audit_log').where('userId', '==', uid).orderBy('timestamp', 'desc').limit(max).get());
        if (phone) take(await db.collection('agent_audit_log').where('phone', '==', phone).orderBy('timestamp', 'desc').limit(max).get());
        return [...byId.values()].sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
    },

    updateClient: async (uid: string, data: Partial<import('../types').AdminUser>): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('users').doc(uid).update(data as any);
    },

    getUserEmail: async (uid: string): Promise<string | null> => {
        if (!isConfigured || !db) return null;
        try {
            const doc = await db.collection('users').doc(uid).get();
            return doc.exists ? (doc.data()?.email ?? null) : null;
        } catch { return null; }
    },

    updateCaregiver: async (uid: string, data: Partial<import('../types').Caregiver>): Promise<void> => {
        if (!isConfigured || !db) throw new Error("Database not connected");
        await db.collection('caregivers').doc(uid).update(data as any);
        // Mirror name/email to users collection
        const mirror: Record<string, any> = {};
        if (data.name) mirror.name = data.name;
        if (data.email) mirror.email = data.email;
        if (Object.keys(mirror).length) {
            try { await db.collection('users').doc(uid).update(mirror); } catch (e) { reportError(e, { where: 'api: mirror profile to users record' }); }
        }
    },

    // Caregiver identity PII (legal name / DOB / SSN-4 / ZIP) now lives in the
    // owner+admin-only caregivers/{uid}/private/background doc, not the
    // world-readable parent. Admins read it here to render the verification
    // detail view. Returns {} when absent (pre-backfill docs still carry the
    // fields on the parent, so callers merge parent-then-private).
    getCaregiverBackgroundPII: async (uid: string): Promise<Record<string, any>> => {
        if (!isConfigured || !db || !uid) return {};
        try {
            const snap = await db.collection('caregivers').doc(uid).collection('private').doc('background').get();
            return snap.exists ? (snap.data() as Record<string, any>) : {};
        } catch { return {}; }
    },

    getClientAppointments: async (clientId: string): Promise<import('../types').Appointment[]> => {
        if (!isConfigured || !db) return [];
        try {
            const snap = await db.collection('appointments').where('clientId', '==', clientId).orderBy('isoDate', 'desc').limit(20).get();
            return snap.docs.map(d => ({ id: d.id, ...d.data() } as import('../types').Appointment));
        } catch { return []; }
    },

    getCaregiverAppointments: async (caregiverId: string): Promise<import('../types').Appointment[]> => {
        if (!isConfigured || !db) return [];
        try {
            const snap = await db.collection('appointments').where('caregiverId', '==', caregiverId).orderBy('isoDate', 'desc').limit(20).get();
            return snap.docs.map(d => ({ id: d.id, ...d.data() } as import('../types').Appointment));
        } catch { return []; }
    },

    getAllCaregivers: async (): Promise<import('../types').Caregiver[]> => {
        if (!isConfigured || !db) return [];
        const snap = await db.collection('caregivers').limit(500).get();
        return snap.docs.map(d => ({ ...d.data(), uid: d.id } as import('../types').Caregiver));
    },

};

// ── Standalone: Job Posting Wizard save ──────────────────────────────────────
// Exported separately because dbService is large enough to exceed TS object-type
// inference limits, making new members invisible to importers.

export interface WizardJobPostingData {
    careFrequency: string;
    street: string;
    zipCode: string;
    city: string;
    state: string;
    neighborhood: string;
    startDate: string;
    daysFlexible: boolean;
    selectedDays: string[];
    timeOfDay: string[];
    photoURL: string;
    careRecipientFirstName: string;
    careRecipientLastName: string;
    adultsCount: number;
    additionalRecipients: { firstName: string; lastName: string; relationship: string; careKind?: string; ageRange?: string }[];
    relationship: string;
    /** Only for relationship Other (adult / child): 'senior' | 'child' (the relationship decides everyone else). */
    careRecipientCareKind?: string;
    /** The primary recipient's stage (one AGE_RANGES id) when they are a child. */
    careRecipientAgeRange?: string;
    emergencyFirstName: string;
    emergencyLastName: string;
    emergencyPhone: string;
    careNeeds: string[];
    /** Who the care is for (senior / child / both) — the household's setting on job_postings; written at signup here and from Account Settings afterwards (2026-10-18). */
    careKinds?: string[];
    /** The children's stages (AGE_RANGES ids), derived from the recipients at signup. */
    ageRanges?: string[];
    rate: number;
    rateFlexible: boolean;
    paymentMethod: string;
    jobDescription: string;
    petsInHome?: boolean;
    smokingHousehold?: boolean;
}

// ── Wizard draft (2026-09-20): every step saves onto job_postings/{uid} — the same
// doc, same field names Evia mirrors her answers into as she asks them — so the
// questionnaire resumes from either door. `draftStep` is the wizard's own resume
// point; a draft written by Evia has none and the wizard finds the first gap itself.
export async function loadJobPostingDraft(uid: string): Promise<Record<string, any> | null> {
    if (!db) return null;
    const snap = await db.collection('job_postings').doc(uid).get().catch(() => null);
    return snap?.exists ? (snap.data() as Record<string, any>) : null;
}
export async function saveJobPostingDraft(uid: string, fields: Record<string, any>, draftStep: number): Promise<void> {
    if (isViewingOnly()) return; // looking only: the wizard's per-step saves are dropped silently (the finish is refused with a message)
    if (!db) return;
    const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)));
    await db.collection('job_postings').doc(uid).set({
        ...clean,
        clientId: uid,
        draftStep,
        draftUpdatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(() => { /* best effort — the wizard keeps working from state */ });
}

export async function createJobPosting(uid: string, data: WizardJobPostingData): Promise<void> {
    if (isViewingOnly()) throw new Error(VIEW_ONLY_MESSAGE);
    if (!isConfigured || !db) throw new Error("Database not connected");

    const clean = {
        ...data,
        careRecipientFirstName: sanitizePlainText(data.careRecipientFirstName),
        careRecipientLastName:  sanitizePlainText(data.careRecipientLastName),
        jobDescription: sanitizePlainText(data.jobDescription),
        street: sanitizePlainText(data.street),
        city: sanitizePlainText(data.city),
        state: sanitizePlainText(data.state),
        neighborhood: sanitizePlainText(data.neighborhood),
        emergencyFirstName: sanitizePlainText(data.emergencyFirstName),
        emergencyLastName:  sanitizePlainText(data.emergencyLastName),
        emergencyPhone:     sanitizePlainText(data.emergencyPhone),
        additionalRecipients: data.additionalRecipients.map(r => ({
            firstName:    sanitizePlainText(r.firstName),
            lastName:     sanitizePlainText(r.lastName),
            relationship: r.relationship,
            ...(r.careKind === 'child' || r.careKind === 'senior' ? { careKind: r.careKind } : {}),
            ...(typeof r.ageRange === 'string' && r.ageRange ? { ageRange: r.ageRange } : {}),
        })),
    };

    // Geocode the care address once at wizard completion so Find Caregivers
    // can do instant distance math without any API calls at browse time.
    let lat: number | null = null;
    let lng: number | null = null;
    const addrQuery = [clean.street, clean.city, clean.state, clean.zipCode].filter(Boolean).join(', ');
    if (addrQuery) {
        try {
            const geoRes = await fetch(
                `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(addrQuery)}&format=json&limit=1&countrycodes=us`,
                { headers: { 'Accept-Language': 'en', 'User-Agent': 'RosalyCares/1.0' } }
            );
            const geoData = await geoRes.json();
            if (geoData?.length) {
                lat = parseFloat(geoData[0].lat);
                lng = parseFloat(geoData[0].lon);
            }
        } catch { /* best effort — wizard saves without coords if geocoding fails */ }
    }

    // Signup-time photo is the ACCOUNT HOLDER's own photo (same semantics as
    // AccountSettings.tsx's "your photo") — NOT automatically the care
    // recipient's. It only becomes the recipient's photo (careRecipientPhotoURL,
    // the field CarePlan.tsx actually reads) when the client IS the recipient;
    // otherwise the recipient's own photo gets set later via CarePlan's own
    // per-recipient upload. Excluded from the generic `clean` spread below so
    // it never lands under the ambiguous raw `photoURL` key on job_postings
    // (Hamse, 2026-08-23).
    const { photoURL, ...cleanWithUndefined } = clean;
    // Firestore rejects a field whose value is undefined ("Unsupported field value: undefined"). The
    // wizard hands optional fields over as undefined (e.g. careRecipientAgeRange for a non-child
    // recipient, 2026-10-19 live-caught), so drop them here instead of writing them.
    const cleanForJobPosting = Object.fromEntries(Object.entries(cleanWithUndefined).filter(([, v]) => v !== undefined));

    // Critical write — throw if this fails
    await db.collection('job_postings').doc(uid).set({
        ...cleanForJobPosting,
        clientId: uid,
        status: 'active',
        draftStep: firebase.firestore.FieldValue.delete(),
        draftUpdatedAt: firebase.firestore.FieldValue.delete(),
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        ...(lat !== null && lng !== null ? { lat, lng } : {}),
        ...(photoURL && clean.relationship === 'myself' ? { careRecipientPhotoURL: photoURL } : {}),
    // merge: the draft fields are DELETED (FieldValue.delete() is only legal with merge — live 2026-10-19:
    // 'FieldValue.delete() cannot be used with set() unless you pass {merge:true}' at the last wizard step),
    // and the roster the Care Plan page keeps on this same record (additionalRecipients…) survives a re-run.
    }, { merge: true });

    if (photoURL) {
        await db.collection('users').doc(uid).set({ photoURL }, { merge: true }).catch(swallow('api: background step 3'));
        // Never the admin's own Auth profile while acting for someone (2026-10-22).
        try { if (!actingContext) await firebase.auth().currentUser?.updateProfile({ photoURL }); } catch (e) { reportError(e, { where: 'api: update login photo' }); }
    }

    // Best-effort writes — don't block wizard completion if they fail
    // name/needs are the canonical Senior fields (types.ts) — read by the
    // dashboard, ClientProfile, and the AI matching engine. careNeeds/
    // firstName/lastName are kept too (also valid Senior fields) but were
    // previously the ONLY fields written here, so a web-onboarded client's
    // care needs never showed up anywhere that reads the canonical `needs`.
    const recipientName = [clean.careRecipientFirstName, clean.careRecipientLastName].filter(Boolean).join(' ');
    const profileUpdate: Record<string, any> = {
        careNeeds: clean.careNeeds,
        needs: clean.careNeeds,
        scheduleNeeded: clean.selectedDays,
        zipCode: clean.zipCode,
    };
    if (recipientName) profileUpdate.name = recipientName;
    if (clean.city && clean.state) profileUpdate.location = `${clean.city}, ${clean.state}`;
    if (clean.careRecipientFirstName) profileUpdate.firstName = clean.careRecipientFirstName;
    if (clean.careRecipientLastName)  profileUpdate.lastName  = clean.careRecipientLastName;
    if (clean.adultsCount) profileUpdate.adultsCount = clean.adultsCount;
    if (clean.relationship) profileUpdate.relationship = clean.relationship;

    // Sync pets/smoking to locationPool entry for the primary address
    const locationPoolUpdate = async () => {
        if (!clean.street) return;
        const cpRef = db!.collection('carePlans').doc(uid);
        const cpSnap = await cpRef.get();
        const pool: any[] = (cpSnap.data() as any)?.locationPool || [];
        const poolIdx = pool.findIndex((l: any) => l.street?.toLowerCase() === clean.street.toLowerCase() && l.zipCode === clean.zipCode);
        if (poolIdx >= 0) {
            pool[poolIdx] = { ...pool[poolIdx], petsInHome: clean.petsInHome ?? false, smokingHousehold: clean.smokingHousehold ?? false };
        } else {
            pool.push({ street: clean.street, city: clean.city, state: clean.state, zipCode: clean.zipCode, petsInHome: clean.petsInHome ?? false, smokingHousehold: clean.smokingHousehold ?? false });
        }
        await cpRef.set({ locationPool: pool }, { merge: true });
    };

    // Normalize wizard emergency contact into carePlans/{uid}.emergencyContacts
    const emergencyContactWrite = (clean.emergencyFirstName || clean.emergencyPhone)
        ? db.collection('carePlans').doc(uid).set({
            emergencyContacts: [{
                id: 'wizard',
                name: [clean.emergencyFirstName, clean.emergencyLastName].filter(Boolean).join(' '),
                relation: (clean as any).emergencyRelationship || '',
                phone: clean.emergencyPhone,
                isPrimary: true,
            }],
        }, { merge: true })
        : Promise.resolve();

    await Promise.allSettled([
        db.collection('senior_profiles').doc(uid).set(profileUpdate, { merge: true }),
        db.collection('users').doc(uid).set({ jobPostingCompleted: true }, { merge: true }),
        locationPoolUpdate(),
        emergencyContactWrite,
    ]);
    void recordActedForPerson('care_request_completed', 'finished your care request setup');
}
