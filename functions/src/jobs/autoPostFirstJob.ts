// A family's first job is posted on its own (founders, 2026-12-17) the moment all three are done, in any order and
// whichever side did them (the site, a text, Stripe, the admin panel): identity verified, membership active, care plan
// confirmed ("Looks good" = carePlans/{uid}.carePlanReviewedAt). From 2026-11-09 the site waited for a "Post this job"
// button and the text side posted only when the family paid from the texted link, so a family who paid any other way
// had to find the site's button (live 2026-12-17: Samira verified and paid and nothing was posted).
//
// One post per family: it is written as job_posts/{uid} with create(), the same id the text side uses for a first post,
// so two runs at once can only ever make one post (and the new-job notice to care providers fires once). A family who
// already has any post is left alone.
import * as admin from "firebase-admin";
import { appLink } from "../config/appUrl";
import { buildWebJobPostDoc, defaultJobTitle } from "../agents/jobPostContract";
import { kindsOfServices, recipientCareKind, stageOf } from "../agents/caregiverServiceLabels";

type Doc = Record<string, unknown>;

/** What the family hears once the job is up: text and bell. */
export const AUTO_POSTED_TEXT =
  "RosalyCares: your job is posted. Care providers near you can see it and apply now, and I'll let you know as applications come in.";

const membershipActive = (u: Doc) => u.subscriptionActive === true || u.membershipStatus === "active" || u.membershipStatus === "trialing";

/** Pure: are all three done? */
export function readyToPost(user: Doc | undefined, carePlan: Doc | undefined): boolean {
  if (!user || user.userType === "caregiver") return false;
  return user.identityCheckStatus === "verified" && membershipActive(user) && !!carePlan?.carePlanReviewedAt;
}

/** Pure: the saved care request (job_postings/{uid}, the same answers on the site and by text) → the public post. */
export function jobPostFromSavedRequest(uid: string, w: Doc, clientName: string | undefined, point: { lat: number; lng: number; geoPrecision?: unknown } | null): Doc {
  const careNeeds = Array.isArray(w.careNeeds) ? (w.careNeeds as unknown[]).filter((s): s is string => typeof s === "string") : [];
  const kinds = kindsOfServices(careNeeds, w.careKinds);
  const city = typeof w.city === "string" ? w.city : "";
  // One stage per child: the roster's children, the older household list only as a fallback (same as the site's card).
  const roster = [{ relationship: w.relationship, careKind: w.careRecipientCareKind, ageRange: w.careRecipientAgeRange }, ...(Array.isArray(w.additionalRecipients) ? (w.additionalRecipients as Doc[]) : [])];
  const stages = roster.filter((r) => recipientCareKind(r.relationship, r.careKind) === "child").map((r) => stageOf(r as { ageRange?: unknown })).filter((s): s is string => !!s);
  const rate = Number(w.rate);
  const days = Array.isArray(w.selectedDays) ? (w.selectedDays as unknown[]).filter((s): s is string => typeof s === "string") : [];
  const timeOfDay = Array.isArray(w.timeOfDay) ? (w.timeOfDay as unknown[]).filter((s): s is string => typeof s === "string") : [];
  return buildWebJobPostDoc({
    clientId: uid,
    source: "auto_post",
    title: defaultJobTitle(city, kinds),
    description: typeof w.jobDescription === "string" && w.jobDescription.trim() ? w.jobDescription : "Looking for a caring and reliable care provider.",
    clientName,
    careTypes: careNeeds,
    careKinds: kinds,
    ageRanges: stages.length ? stages : w.ageRanges,
    careLevel: typeof w.careLevel === "string" ? w.careLevel : "moderate",
    startDate: typeof w.startDate === "string" && w.startDate ? w.startDate : new Date().toISOString().split("T")[0],
    days,
    timeOfDay,
    hourlyRate: Number.isFinite(rate) && rate > 0 ? rate : "flexible",
    city,
    state: typeof w.state === "string" ? w.state : undefined,
    zipCode: typeof w.zipCode === "string" ? w.zipCode : undefined,
    lat: point?.lat ?? null,
    lng: point?.lng ?? null,
    geoPrecision: (point?.geoPrecision as never) ?? null,
    petsInHome: w.petsInHome === true,
    smokingHousehold: w.smokingHousehold === true,
  });
}

export type AutoPostResult = { posted: true; jobId: string } | { posted: false; reason: string };

export async function maybeAutoPostFirstJob(uid: string): Promise<AutoPostResult> {
  if (!uid) return { posted: false, reason: "no_uid" };
  const db = admin.firestore();
  const [userSnap, carePlanSnap] = await Promise.all([db.collection("users").doc(uid).get(), db.collection("carePlans").doc(uid).get()]);
  const user = userSnap.data() as Doc | undefined;
  if (!readyToPost(user, carePlanSnap.data() as Doc | undefined)) return { posted: false, reason: "not_ready" };
  const existing = await db.collection("job_posts").where("clientId", "==", uid).limit(1).get();
  if (!existing.empty) return { posted: false, reason: "already_posted" };
  const saved = await db.collection("job_postings").doc(uid).get();
  const w = saved.data() as Doc | undefined;
  if (!w || !(Array.isArray(w.careNeeds) && w.careNeeds.length) || !(w.zipCode || w.city)) return { posted: false, reason: "no_care_request" };

  // The post's point: the Care Plan location's street-level point, else the street geocoded now, else the ZIP centroid
  // (the jobPostGeocode trigger fills it later if all of these fail). The street itself never lands on the post.
  const { resolveJobPostPoint } = await import("../agents/jobPostCoords");
  const point = await resolveJobPostPoint(carePlanSnap.data()?.locationPool, {
    street: typeof w.street === "string" ? w.street : undefined,
    city: typeof w.city === "string" ? w.city : undefined,
    state: typeof w.state === "string" ? w.state : undefined,
    zipCode: typeof w.zipCode === "string" ? w.zipCode : undefined,
  }).catch(() => null);
  const firstName = typeof user?.firstName === "string" ? user.firstName : typeof user?.name === "string" ? String(user.name).split(" ")[0] : undefined;

  const ref = db.collection("job_posts").doc(uid);
  try {
    await ref.create(jobPostFromSavedRequest(uid, w, firstName, point));
  } catch (err) {
    // ALREADY_EXISTS: another run (or the text side's own first post) got there first.
    if ((err as { code?: unknown })?.code === 6) return { posted: false, reason: "already_posted" };
    throw err;
  }
  await db.collection("users").doc(uid).set({ jobPostingCompleted: true }, { merge: true }).catch(() => {});

  await db.collection("users").doc(uid).collection("notifications").add({
    userId: uid, type: "job_posted", title: "Your job is posted",
    body: `Care providers near you can see your job and apply now: ${appLink("/client/posts")}`,
    data: { jobId: ref.id }, isRead: false, createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch((err) => console.warn("[autoPostFirstJob] bell failed", err instanceof Error ? err.message : err));
  try {
    const { sendSMSToUser } = await import("../sms");
    await sendSMSToUser(uid, AUTO_POSTED_TEXT);
  } catch (err) {
    console.warn("[autoPostFirstJob] text failed", err instanceof Error ? err.message : err);
  }
  console.log(`[autoPostFirstJob] posted job_posts/${ref.id} for ${uid}`);
  return { posted: true, jobId: ref.id };
}
