// Handles inbound family/caregiver replies when a pending irreversible
// action is awaiting confirmation. Runs BEFORE the main intent classifier
// in the webhook dispatch order, because once Evia has proposed
// "cancel Tuesday's visit — yes or no?", the natural-language flexibility
// of the reply ("yeah", "go ahead", "actually no", "wait what time was
// it") needs a focused classifier instead of the 50-intent generalist.
//
// Returns "handled" when the message was a clear YES or NO (the caller
// should NOT continue to the QA agent). Returns "fallthrough" when the
// reply isn't a clear decision (e.g. a follow-up question) so the caller
// can run the normal QA agent path with the pending action surfaced as
// system context.

import { quickComplete } from "../utils/openaiClient";
import { sendMessage } from "../linq/client";
import {
  type PendingAction,
  resolvePendingAction,
  claimPendingAction,
  logHealthcareAudit,
} from "./pendingActions";
import { handleToolCall, handleToolCallForCaregiver } from "../mcp/server";
import { logAgentAction } from "../observability/actionLedger";
import { createCaraOpsAlert } from "../observability/caraOpsAlerts";

export type ApprovalDecision = "YES" | "NO" | "QUESTION";

// Trivial fast paths — common single-word answers we can classify without
// an LLM call. Saves 300–500ms on the common case. Exported so
// qaAgent.ts's isTrivialQuickReply can keep these words OFF the toolless
// quick-reply path — see the comment there (2026-09-09 incident).
export const TRIVIAL_YES = new Set(["YES", "Y", "YEAH", "YEP", "YUP", "OK", "OKAY", "SURE", "CONFIRM", "CONFIRMED", "GO AHEAD", "DO IT", "GO", "PROCEED", "APPROVED"]);
export const TRIVIAL_NO  = new Set(["NO", "N", "NOPE", "NAH", "STOP", "WAIT", "CANCEL", "DON'T", "DONT", "NEVER MIND", "NEVERMIND", "ACTUALLY NO", "FORGET IT"]);

export async function classifyApproval(text: string, actionPreview: string): Promise<ApprovalDecision> {
  const trimmed = text.trim().toUpperCase().replace(/[.!?]+$/g, "");
  if (TRIVIAL_YES.has(trimmed)) return "YES";
  if (TRIVIAL_NO.has(trimmed))  return "NO";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const raw = await quickComplete(
      "You classify a family member's reply to a confirmation prompt from a care assistant. " +
      `The assistant asked them to confirm this irreversible action: "${actionPreview}". ` +
      "Reply with exactly one word: YES, NO, or QUESTION. " +
      "YES = clear approval to proceed (e.g. 'yes', 'go ahead', 'sounds right', 'do it'). " +
      "NO = clear refusal or change of mind (e.g. 'no', 'wait', 'actually don't', 'never mind'). " +
      "QUESTION = anything else, including clarifying questions, hedged replies, off-topic messages, " +
      "or requests for more info. If you are unsure, prefer QUESTION over YES — confirming an irreversible " +
      "action by accident is much worse than asking again.",
      text,
      { maxTokens: 5, signal: controller.signal },
    );
    clearTimeout(timer);
    const label = raw.trim().toUpperCase();
    if (label === "YES" || label === "NO" || label === "QUESTION") return label;
    return "QUESTION";
  } catch (err) {
    clearTimeout(timer);
    console.warn("classifyApproval: error, defaulting to QUESTION", err instanceof Error ? err.message : err);
    return "QUESTION"; // fail-safe — never auto-execute on classifier failure
  }
}

// Account deletion (founder, 2026-10-03): never on a casual yes. The site's Delete
// account button needs a confirmation modal AND a texted 6-digit code; by text —
// already on the verified phone — the equivalent proof is the exact phrase below.
// "ok" / "sure" / "yes" leave the account alone, and a misread "delete my photo"
// gets a way out before anything happens.
export const DELETE_ACCOUNT_PHRASE = "DELETE MY ACCOUNT";
export const DELETE_ACCOUNT_PROMPT =
  "Nothing was deleted. To permanently delete your account — your profile, bookings, messages and login, and cancel your membership — " +
  `reply exactly: ${DELETE_ACCOUNT_PHRASE}. If you meant something else (a photo, a message, a job post), just tell me.`;
export const DELETE_ACCOUNT_DECLINED = "Got it — nothing was deleted. Your account stays as it is.";
export const DELETE_ACCOUNT_DONE = "Done — your account has been deleted. I'm sorry to see you go; you're welcome back anytime.";
export function isDeleteAccountPhrase(text: string): boolean {
  return text.trim().toUpperCase().replace(/[.!?"'’]+/g, "").replace(/\s+/g, " ") === DELETE_ACCOUNT_PHRASE;
}

export type ApprovalResult =
  | { outcome: "handled" }
  | { outcome: "fallthrough"; reason: "question" | "expired" };

// Execute one confirmed action: dispatch the tool with the bypass flag set,
// then mark the pending doc executed/failed. resolvePendingAction is
// transactional and single-fire, so a duplicate YES racing through here
// can't double-resolve; the dispatch carries _confirmedActionId so the MCP
// gate executes instead of re-proposing (see mcp/server.ts).
// Returns succeeded=true when the tool reported success. `skipped` is true when
// the action wasn't claimable (a duplicate/already-processed/expired confirmation)
// — that is NOT an execution failure and must not be reported to the user as one.
// On a real failure, alertFlagged reports whether the ops alert actually
// persisted, so the caller only tells the user "I've flagged it for review" when
// that's true.
async function executeConfirmedAction(params: {
  phone:    string;
  chatId:   string;
  userId?:  string;
  userType: "client" | "caregiver";
  pending:  PendingAction;
}): Promise<{ succeeded: boolean; alertFlagged: boolean; skipped: boolean; invalidReason?: string }> {
  const { phone, chatId, userId, userType, pending } = params;

  console.info("approvalHandler.execute", {
    phone,
    actionId: pending.id,
    toolName: pending.toolName,
  });

  // H-U5: claim BEFORE dispatch (awaiting → executing) so a duplicate YES / retry
  // can't double-dispatch. A second confirmation finds it already executing/
  // executed and no-ops here.
  const claim = await claimPendingAction(pending.id);
  if (claim !== "claimed") {
    console.info("approvalHandler.execute: action not claimable (duplicate/expired) — skipping", { actionId: pending.id });
    return { succeeded: false, alertFlagged: true, skipped: true };
  }
  await logHealthcareAudit(pending, "confirmed");
  logAgentAction({
    actionType:       "pending_action",
    status:           "confirmed",
    userId:           userId ?? pending.userId ?? "",
    phone,
    role:             userType,
    toolName:         pending.toolName,
    targetCollection: "pending_actions",
    targetDocId:      pending.id,
    metadata: {
      preview:          pending.preview,
    },
  }).catch((err) => console.warn("approvalHandler: logAgentAction (confirmed) ledger write failed", { actionId: pending.id, err }));

  // TODO(runTool-migration): Once all tools are migrated to ToolHandler descriptors,
  // replace this dispatch with runTool() so confirmed actions get the
  // toolExecutionLedger idempotency guarantee (U5). Until then, double-execution
  // is prevented by claimPendingAction's single-fire Firestore transaction above
  // (line ~97) — correct but a different mechanism than the ledger.
  // See: functions/src/mcp/runTool.ts, functions/src/mcp/toolExecutionLedger.ts
  const dispatch = userType === "caregiver" ? handleToolCallForCaregiver : handleToolCall;
  // Strip any _confirmedActionId that rode in on the stored tool input (e.g.
  // injected via extracted portal text) — only THIS direct dispatch may set it.
  const { _confirmedActionId: _injected, ...safeToolInput } = pending.toolInput as Record<string, unknown>;
  void _injected;
  // Inject identifiers + the bypass flag so the MCP gate executes instead of
  // re-proposing. _confirmedActionId is read by the MCP gate; see mcp/server.ts.
  const enrichedInput: Record<string, unknown> = {
    ...safeToolInput,
    phone,
    chatId,
    ...(userId ? { clientId: userId, userId } : {}),
    _confirmedActionId: pending.id,
  };

  let executionPreview = "";
  let succeeded = false;
  let invalidReason: string | undefined;
  try {
    const result = await dispatch(pending.toolName, enrichedInput);
    // A refusal for invalid details (not an outage) names what was wrong, so the person can fix it (2026-11-15).
    const r = result as { code?: unknown; message?: unknown };
    if (r?.code === "INVALID_INPUT" && typeof r.message === "string") invalidReason = r.message.slice(0, 200);
    succeeded = !(result as { _toolError?: boolean; error?: unknown })?._toolError &&
                !(result as { error?: unknown })?.error;
    executionPreview = JSON.stringify(result).slice(0, 500);
  } catch (err) {
    console.error("approvalHandler: tool execution failed", { actionId: pending.id, err });
    executionPreview = `error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
  }

  await resolvePendingAction(
    pending.id,
    succeeded ? "executed" : "failed",
    { executionPreview },
  );
  await logHealthcareAudit(pending, succeeded ? "executed" : "failed", succeeded ? undefined : executionPreview);
  logAgentAction({
    actionType:       "pending_action",
    status:           succeeded ? "executed" : "failed",
    userId:           userId ?? pending.userId ?? "",
    phone,
    role:             userType,
    toolName:         pending.toolName,
    targetCollection: "pending_actions",
    targetDocId:      pending.id,
    ...(succeeded ? {} : { errorReason: executionPreview.slice(0, 200) }),
    metadata: {
      preview:          pending.preview,
    },
  }).catch((err) => console.warn("approvalHandler: logAgentAction (executed/failed) ledger write failed", { actionId: pending.id, err }));

  let alertFlagged = true; // irrelevant on success; set below on failure
  if (!succeeded) {
    alertFlagged = await createCaraOpsAlert({
      type:             "cara_pending_action_failed",
      severity:         "high",
      phone,
      userId:           userId ?? pending.userId,
      role:             userType,
      source:           "approvalHandler",
      actionId:         pending.id,
      toolName:         pending.toolName,
      targetCollection: "pending_actions",
      targetDocId:      pending.id,
      message:          `RosalyCares could not complete an approved action: ${pending.preview}`,
      reason:           executionPreview,
      context: {
        preview:          pending.preview,
      },
    });
  }

  return { succeeded, alertFlagged, skipped: false, ...(invalidReason ? { invalidReason } : {}) };
}

// Main entry point. Loads or accepts the pending action, classifies the
// reply, and executes / rejects / falls through as appropriate.
export async function handlePendingApproval(params: {
  phone:       string;
  chatId:      string;
  text:        string;
  userId?:     string;
  userType?:   "client" | "caregiver";
  pending:     PendingAction;
}): Promise<ApprovalResult> {
  const { phone, chatId, text, userId, userType = "client", pending } = params;

  // Account deletion: only the exact phrase executes. A refusal rejects; a
  // question falls through to the agent (the action stays parked); anything
  // else — including every yes-word — leaves the account alone and re-states
  // the phrase and the way out (founder, 2026-10-03).
  const isDeletion = pending.toolName === "delete_account";
  if (isDeletion && !isDeleteAccountPhrase(text)) {
    const d = await classifyApproval(text, pending.preview);
    if (d === "QUESTION") return { outcome: "fallthrough", reason: "question" };
    if (d === "NO") {
      await resolvePendingAction(pending.id, "rejected");
      await sendMessage(chatId, DELETE_ACCOUNT_DECLINED).catch((err) => console.error("handlePendingApproval: sendMessage (delete NO) failed", err));
      return { outcome: "handled" };
    }
    await sendMessage(chatId, DELETE_ACCOUNT_PROMPT).catch((err) => console.error("handlePendingApproval: sendMessage (delete prompt) failed", err));
    return { outcome: "handled" };
  }

  const decision: ApprovalDecision = isDeletion ? "YES" : await classifyApproval(text, pending.preview);

  if (decision === "QUESTION") {
    // Don't resolve the pending action — let the QA agent answer the question
    // and re-prompt for confirmation. The webhook caller treats this as a
    // normal QA turn but should inject context about the pending action
    // so Evia knows what's still awaiting confirmation.
    return { outcome: "fallthrough", reason: "question" };
  }

  if (decision === "NO") {
    await resolvePendingAction(pending.id, "rejected");
    await sendMessage(chatId, "Got it — leaving things as they are.").catch((err) => {
      console.error("handlePendingApproval: sendMessage (NO) failed", err);
    });
    return { outcome: "handled" };
  }

  // decision === "YES" — execute the tool with the bypass flag set.
  const { succeeded, alertFlagged, skipped, invalidReason } = await executeConfirmedAction({ phone, chatId, userId, userType, pending });

  // Acknowledge to the family. Keep it short — the tool itself may have
  // already sent richer downstream notifications (e.g. caregiver SMS). A
  // `skipped` result means a duplicate/already-handled confirmation, not a
  // failure — never tell the user it "didn't go through". Only claim it was
  // "flagged for review" when the ops alert actually persisted.
  const ackMessage = succeeded
    ? (isDeletion ? DELETE_ACCOUNT_DONE : "Done.")
    : skipped
      ? "That's already been taken care of — nothing more needed."
      : invalidReason
        ? `That didn't save: ${invalidReason.replace(/[.\s]+$/, "")}. Tell me the corrected details and I'll set it up again.`
      : alertFlagged
        ? "I tried, but it didn't go through. I've flagged it for review."
        : "I tried, but it didn't go through, and I couldn't log it for review automatically. Text me what happened and I can try the next step here.";
  await sendMessage(chatId, ackMessage).catch((err) => {
    console.error("handlePendingApproval: sendMessage (YES) failed", err);
  });

  return { outcome: "handled" };
}

// Batch variant — used by the webhook when MORE THAN ONE action is awaiting
// confirmation for the same phone. A bare "yes" against a single preview
// would silently approve actions the family may not remember, so the YES/NO
// classification runs against a combined numbered preview of everything
// pending. YES executes ALL of them sequentially (each through the
// single-fire resolvePendingAction + dispatch in executeConfirmedAction, so
// a double YES can't double-execute), NO rejects all, QUESTION falls
// through to the QA agent exactly like the single-action path.
//
// With exactly one pending action this delegates to handlePendingApproval,
// so callers can pass whatever getAllPending returned.
export async function handlePendingApprovals(params: {
  phone:       string;
  chatId:      string;
  text:        string;
  userId?:     string;
  userType?:   "client" | "caregiver";
  pendings:    PendingAction[];
}): Promise<ApprovalResult> {
  const { phone, chatId, text, userId, userType = "client", pendings } = params;

  if (pendings.length === 0) return { outcome: "fallthrough", reason: "expired" };
  if (pendings.length === 1) {
    return handlePendingApproval({ phone, chatId, text, userId, userType, pending: pendings[0] });
  }

  // getAllPending returns newest-first; show and execute in proposal order
  // so "1." matches what Evia asked about first.
  // A parked account deletion never executes on a batch yes: only its exact
  // phrase does. With the phrase, it alone runs; otherwise the others are
  // decided as usual and the deletion stays parked (a NO rejects it too).
  const deletion = pendings.find((p) => p.toolName === "delete_account");
  if (deletion) {
    if (isDeleteAccountPhrase(text)) return handlePendingApproval({ phone, chatId, text, userId, userType, pending: deletion });
    const others = pendings.filter((p) => p !== deletion);
    const d = await classifyApproval(text, others.map((p, i) => `${i + 1}. ${p.preview}`).join("  "));
    if (d === "QUESTION") return { outcome: "fallthrough", reason: "question" };
    if (d === "NO") {
      for (const p of pendings) await resolvePendingAction(p.id, "rejected");
      await sendMessage(chatId, "Got it — leaving everything as it is. Nothing was deleted.").catch((err) => console.error("handlePendingApprovals: sendMessage (NO) failed", err));
      return { outcome: "handled" };
    }
    const result = await handlePendingApprovals({ phone, chatId, text, userId, userType, pendings: others });
    await sendMessage(chatId, DELETE_ACCOUNT_PROMPT).catch((err) => console.error("handlePendingApprovals: sendMessage (delete prompt) failed", err));
    return result;
  }
  const ordered = [...pendings].reverse();
  const combinedPreview = ordered.map((p, i) => `${i + 1}. ${p.preview}`).join("  ");
  const decision = await classifyApproval(text, combinedPreview);

  if (decision === "QUESTION") {
    return { outcome: "fallthrough", reason: "question" };
  }

  if (decision === "NO") {
    for (const pending of ordered) {
      await resolvePendingAction(pending.id, "rejected");
    }
    await sendMessage(chatId, "Got it — leaving everything as it is.").catch((err) => {
      console.error("handlePendingApprovals: sendMessage (NO) failed", err);
    });
    return { outcome: "handled" };
  }

  // decision === "YES" — execute all sequentially.
  let failures = 0;
  let unflagged = 0; // failures whose ops alert also failed to persist
  for (const pending of ordered) {
    const { succeeded, alertFlagged, skipped } = await executeConfirmedAction({ phone, chatId, userId, userType, pending });
    // skipped = duplicate/already-handled confirmation; not an execution failure.
    if (succeeded || skipped) continue;
    failures++;
    if (!alertFlagged) unflagged++;
  }

  const failedText = failures === 1 ? "one action didn't go through" : `${failures} actions didn't go through`;
  const ackMessage = failures === 0
    ? "Done — all set."
    : unflagged === 0
      ? `I completed what I could, but ${failedText}. I've flagged ${failures === 1 ? "it" : "them"} for review.`
      : `I completed what I could, but ${failedText}, and I couldn't log ${unflagged === 1 ? "it" : "them"} for review automatically. Text me what happened and I can try the next step here.`;
  await sendMessage(chatId, ackMessage).catch((err) => {
    console.error("handlePendingApprovals: sendMessage (YES) failed", err);
  });

  return { outcome: "handled" };
}
