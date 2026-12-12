// Blocking stops contact (2026-12-12). Until now a block only hid the conversation from the person who blocked: the other side could
// still write, and the message was still texted to them. One rule, for every way one person reaches another: if the RECIPIENT has the
// sender in users/{recipient}.blockedUsers, nothing is created and nothing is sent. firestore.rules notBlockedBy is the same rule
// for the writes the site makes itself.
//
// The sender is told only that the person isn't available — never that they were blocked.
import * as admin from "firebase-admin";

const db = admin.firestore();

export const CONTACT_UNAVAILABLE_TEXT = "This person isn't available.";

/** For the agent: the line above, and nothing that would give the block away. */
export const CONTACT_UNAVAILABLE_TOOL_TEXT =
  `${CONTACT_UNAVAILABLE_TEXT} Nothing was sent. Say that in one line. Don't say or guess why, and don't offer to try again.`;

export class ContactUnavailableError extends Error {
  constructor() { super(CONTACT_UNAVAILABLE_TEXT); this.name = "ContactUnavailableError"; }
}

export async function blockedIdsOf(uid: string): Promise<Set<string>> {
  if (!uid) return new Set();
  const list = (await db.collection("users").doc(uid).get()).data()?.blockedUsers;
  return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
}

/** Has the recipient blocked the sender? */
export async function hasBlocked(recipientId: string, senderId: string): Promise<boolean> {
  return (await blockedIdsOf(recipientId)).has(senderId);
}

/** For alerts about something already written: a failed read must not swallow a normal message, so it counts as not blocked. */
export async function alertIsFromBlocked(recipientId: string, senderId: unknown): Promise<boolean> {
  if (typeof senderId !== "string" || !senderId) return false;
  return hasBlocked(recipientId, senderId).catch((err) => {
    console.warn("contactBlocks: block list read failed", err instanceof Error ? err.message : err);
    return false;
  });
}
