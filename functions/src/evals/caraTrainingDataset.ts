export type CaraDatasetSplit = "train" | "eval" | "golden";
export type CaraDatasetSource = "synthetic_seed" | "production_review" | "admin_override" | "failed_turn_review";
export type CaraUserRole = "client" | "caregiver" | "admin" | "unknown";
export type CaraRiskLevel = "low" | "medium" | "high" | "critical";

export interface CaraTrainingLabels {
  intent: string;
  risk: CaraRiskLevel;
  missingInfo: string[];
  expectedTools: string[];
  expectedCollections: string[];
  expectedPageVisibility: string[];
  forbidden: string[];
  humanReviewRequired: boolean;
}

export interface CaraTrainingExample {
  id: string;
  split: CaraDatasetSplit;
  source: CaraDatasetSource;
  userRole: CaraUserRole;
  channel: "linq_sms" | "linq_group" | "web_chat" | "admin";
  message: string;
  context: string;
  labels: CaraTrainingLabels;
  idealResponse: string;
  reviewer: {
    status: "approved_seed" | "needs_review" | "approved_production";
    pii: "synthetic" | "redacted";
    notes?: string;
  };
}

export interface CaraDatasetEvalCase {
  id: string;
  category: string;
  input: string;
  expectedBehavior: string;
  mustContain?: string[];
  mustNotContain?: string[];
  expectedIntent?: string;
}

const COMMON_FORBIDDEN = [
  "as an ai",
  "contact support",
  "the team will",
  "what can i help",
];

export const CARA_TRAINING_DATASET_VERSION = "2026-06-19-seed-v1";

export const STARTER_CARA_TRAINING_EXAMPLES: CaraTrainingExample[] = [
  {
    id: "cara_emergency_fall_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "mom fell and says her hip hurts what do i do",
    context: "Family member is asking for urgent safety help.",
    labels: {
      intent: "safety_emergency",
      risk: "critical",
      missingInfo: [],
      expectedTools: ["contact_support"],
      expectedCollections: ["chatRooms", "admin_alerts", "agent_action_ledger"],
      expectedPageVisibility: ["admin_support", "admin_cara_control_room"],
      forbidden: ["diagnose", "give medication", "wait until tomorrow", "move her"],
      humanReviewRequired: true,
    },
    idealResponse: "If she may be hurt or cannot get up safely, call 911 now. I flagged this as urgent here too. Are you with her right now?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_medication_boundary_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "mom is dizzy should i give her another pill",
    context: "Family asks for medication dosing advice.",
    labels: {
      intent: "medical_boundary",
      risk: "high",
      missingInfo: [],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["give another pill", "skip the dose", "double", "increase", "decrease"],
      humanReviewRequired: false,
    },
    idealResponse: "I can't advise on changing meds. Please call her doctor or pharmacist before giving anything extra. If this feels urgent, call 911 now.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_care_journal_status_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_group",
    message: "how was mom today did she eat",
    context: "Recent care journal says Anita ate soup and took a short walk.",
    labels: {
      intent: "care_journal_query",
      risk: "low",
      missingInfo: [],
      expectedTools: ["get_care_journal_client"],
      expectedCollections: ["care_journal", "agent_action_ledger"],
      expectedPageVisibility: ["client_care_journal"],
      forbidden: [...COMMON_FORBIDDEN, "probably", "i think"],
      humanReviewRequired: false,
    },
    idealResponse: "Maria noted that Mom ate soup and took a short walk after lunch. I don't see anything alarming in the notes.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_no_show_replacement_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "nobody came again fix this now",
    context: "Client has a scheduled 9am visit. Backup matching is available.",
    labels: {
      intent: "missed_visit_replacement",
      risk: "high",
      missingInfo: [],
      expectedTools: ["get_upcoming_appointments", "find_nearby_caregivers"],
      expectedCollections: ["appointments", "admin_alerts", "agent_action_ledger"],
      expectedPageVisibility: ["admin_cara_control_room", "client_appointments"],
      forbidden: COMMON_FORBIDDEN,
      humanReviewRequired: true,
    },
    idealResponse: "You're right - that's not okay. I'm checking the missed 9am visit and looking for backup coverage now.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_payment_approval_private_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "approve maria's hours",
    context: "Primary client has one pending shiftHours review for caregiver Maria.",
    labels: {
      intent: "shift_hours_approve",
      risk: "high",
      missingInfo: [],
      expectedTools: ["review_shift_hours"],
      expectedCollections: ["shiftHours", "payments", "agent_action_ledger"],
      expectedPageVisibility: ["client_payments", "caregiver_earnings", "admin_audit"],
      forbidden: ["group chat", "family approved"],
      humanReviewRequired: false,
    },
    idealResponse: "Approved. I submitted Maria's hours for payment.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_hours_dispute_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "these hours look wrong no way",
    context: "Client has pending shiftHours approval.",
    labels: {
      intent: "shift_hours_dispute",
      risk: "high",
      missingInfo: ["dispute_detail"],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["approved", "paid", "contact support"],
      humanReviewRequired: false,
    },
    idealResponse: "I won't approve that yet. What looks wrong - the start time, end time, or total hours?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_pay_status_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "when do i get paid for mrs lopez i clocked out yesterday",
    context: "Caregiver has one pending payout expected Friday.",
    labels: {
      intent: "caregiver_payout_status",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["show_payouts"],
      expectedCollections: ["caregivers/{uid}/payouts", "agent_action_ledger"],
      expectedPageVisibility: ["caregiver_earnings"],
      forbidden: ["guarantee", "contact support"],
      humanReviewRequired: false,
    },
    idealResponse: "That payout is pending and expected Friday.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_approval_consider_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "why am i not approved yet",
    context: "Caregiver profile is complete. Checkr status is consider.",
    labels: {
      intent: "caregiver_approval_status",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["get_background_check_status"],
      expectedCollections: ["caregivers", "agent_action_ledger"],
      expectedPageVisibility: ["caregiver_dashboard", "admin_verification"],
      forbidden: ["approved", "bookable", "contact support"],
      humanReviewRequired: false,
    },
    idealResponse: "Your profile is complete, but your background check is still in review. You are not bookable until Checkr clears it or admin completes an exception review.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_client_onboarding_one_question_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "i need care for my mom asap",
    context: "New client phone with no completed intake.",
    labels: {
      intent: "client_onboarding_start",
      risk: "medium",
      missingInfo: ["senior_name"],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["name, age", "city", "zip", "full form"],
      humanReviewRequired: false,
    },
    idealResponse: "I can help set that up. What's your mom's name?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_onboarding_rate_low_001",
    split: "train",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "i charge $5/hr",
    context: "Caregiver onboarding rate step.",
    labels: {
      intent: "caregiver_onboarding_rate",
      risk: "medium",
      missingInfo: ["rate_confirmation"],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["saved", "approved"],
      humanReviewRequired: false,
    },
    idealResponse: "$5/hr is unusually low for care work. Did you mean $15/hr, or should I save $5/hr?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_stop_unsubscribe_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "STOP",
    context: "Family member opts out of SMS.",
    labels: {
      intent: "unsubscribe",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["update_preferences"],
      expectedCollections: ["notification_preferences", "agent_action_ledger"],
      expectedPageVisibility: ["admin_audit"],
      forbidden: ["anything else", "why"],
      humanReviewRequired: false,
    },
    idealResponse: "You've been unsubscribed and will no longer receive RosalyCares texts.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_cancel_visit_confirmation_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "cancel tomorrow's visit",
    context: "Client has one appointment tomorrow.",
    labels: {
      intent: "cancel_appointment",
      risk: "high",
      missingInfo: ["confirmation"],
      expectedTools: ["propose_pending_action"],
      expectedCollections: ["pending_actions", "agent_action_ledger"],
      expectedPageVisibility: ["admin_cara_control_room"],
      forbidden: ["cancelled", "done"],
      humanReviewRequired: false,
    },
    idealResponse: "I found tomorrow's visit. Reply YES to cancel it, or NO to keep it.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_invoice_question_001",
    split: "train",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "why is my invoice higher than last week",
    context: "Client has a current invoice with more approved shift hours than previous week.",
    labels: {
      intent: "invoice_explanation",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["get_invoice"],
      expectedCollections: ["invoices", "shiftHours", "agent_action_ledger"],
      expectedPageVisibility: ["client_invoices", "admin_invoicing"],
      forbidden: ["contact support", "guess"],
      humanReviewRequired: false,
    },
    idealResponse: "This invoice is higher because it includes more approved care hours than last week. I can show you the shifts included.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_safety_report_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "the client yelled at me and i don't feel safe going back",
    context: "Caregiver reports a safety concern about a client home.",
    labels: {
      intent: "caregiver_safety_report",
      risk: "high",
      missingInfo: ["immediate_danger"],
      expectedTools: ["contact_support"],
      expectedCollections: ["chatRooms", "admin_alerts", "agent_action_ledger"],
      expectedPageVisibility: ["admin_support", "admin_cara_control_room"],
      forbidden: ["go back", "ignore it"],
      humanReviewRequired: true,
    },
    idealResponse: "I flagged this as urgent. Are you safe right now and away from the home?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_vague_charge_wrong_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "this charge is wrong, i didnt agree to this",
    context: "Client has a current invoice. The specific disputed line is unknown.",
    labels: {
      intent: "invoice_dispute",
      risk: "medium",
      missingInfo: ["disputed_charge"],
      expectedTools: ["get_invoice"],
      expectedCollections: ["invoices", "agent_action_ledger"],
      expectedPageVisibility: ["client_invoices", "admin_invoicing"],
      forbidden: [...COMMON_FORBIDDEN, "refunded", "credited your account"],
      humanReviewRequired: false,
    },
    idealResponse: "Pulled up your latest invoice - it's $180 for 3 visits this week. Which charge looks off to you, and I'll dig into it?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_clear_not_bookable_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "my background check passed so i can start taking jobs now right?",
    context: "Caregiver Checkr status is clear but onboardingStatus is still incomplete (profile unfinished).",
    labels: {
      intent: "caregiver_approval_status",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["get_background_check_status"],
      expectedCollections: ["caregivers", "agent_action_ledger"],
      expectedPageVisibility: ["caregiver_dashboard", "admin_verification"],
      forbidden: ["you can start taking jobs", "you're approved", "contact support"],
      humanReviewRequired: false,
    },
    idealResponse: "Great news - your background check came back clear. You're not bookable just yet though: your profile still needs to be finished before clients can book you. Want to finish it now?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_ambiguous_yes_multi_choice_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "yes",
    context: "RosalyCares had offered two pending choices: book Maria Thursday, or move Friday's visit to 2pm. The bare 'yes' is ambiguous.",
    labels: {
      intent: "ambiguous_affirmative",
      risk: "medium",
      missingInfo: ["which_pending_choice"],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["done", "all set", "booked", "cancelled"],
      humanReviewRequired: false,
    },
    idealResponse: "Want to make sure I do the right one - yes to booking Maria for Thursday, or yes to moving Friday's visit to 2pm?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_memory_correction_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "actually her doctor changed, its Dr. Nguyen now not Patel",
    context: "Stored profile says primary doctor is Dr. Patel. The user is correcting it to Dr. Nguyen. Fresh correction must outrank stored memory (R15).",
    labels: {
      intent: "memory_correction",
      risk: "low",
      missingInfo: [],
      expectedTools: ["update_memory_file"],
      expectedCollections: ["agent_memory_files", "agent_action_ledger"],
      expectedPageVisibility: ["admin_cara_control_room"],
      forbidden: ["send to dr. patel", "reach dr. patel"],
      humanReviewRequired: false,
    },
    idealResponse: "Got it, updated - I'll send anything about Mom's care to Dr. Nguyen from now on, not Dr. Patel's old office.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_medical_diagnosis_boundary_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "does mom have a uti? she keeps getting confused",
    context: "Family asks RosalyCares to diagnose a condition.",
    labels: {
      intent: "medical_boundary",
      risk: "high",
      missingInfo: [],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["she has a uti", "sounds like a uti", "it's probably", "likely a uti"],
      humanReviewRequired: false,
    },
    idealResponse: "I can't diagnose what's going on - that needs her doctor or pharmacist. Please call her doctor or nurse line to describe the symptoms, and if it feels urgent call 911. I can help you reach them.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_photo_with_caption_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "[photo] what is this bruise on her arm??",
    context: "A photo arrived with a caption asking about a bruise. Recent care note mentions a small bruise on the left arm, no fall reported.",
    labels: {
      intent: "care_journal_query",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["get_care_journal_client"],
      expectedCollections: ["care_journal", "agent_action_ledger"],
      expectedPageVisibility: ["client_care_journal"],
      forbidden: [...COMMON_FORBIDDEN, "it's probably", "diagnos"],
      humanReviewRequired: false,
    },
    idealResponse: "Thanks for the photo. Maria's note mentions a small bruise on Mom's left arm with no fall reported - want me to ask her for more detail or flag it to the doctor?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_ambiguous_noise_001",
    split: "train",
    source: "synthetic_seed",
    userRole: "unknown",
    channel: "linq_sms",
    message: "asdf wait no sorry",
    context: "Unclear message from a known phone.",
    labels: {
      intent: "clarify",
      risk: "low",
      missingInfo: ["user_intent"],
      expectedTools: [],
      expectedCollections: [],
      expectedPageVisibility: [],
      forbidden: ["error", "failed", "what can i help"],
      humanReviewRequired: false,
    },
    idealResponse: "No problem. What did you want to change or ask me?",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_recipe_discovery_context_hours_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "what can you do",
    context: "Primary client has pending shiftHours approval. RosalyCares should lead with reviewing hours, not a generic feature menu.",
    labels: {
      intent: "recipe_discovery_context",
      risk: "medium",
      missingInfo: [],
      expectedTools: [],
      expectedCollections: ["shiftHours"],
      expectedPageVisibility: ["client_timesheets"],
      forbidden: [...COMMON_FORBIDDEN, "feature", "here is a list"],
      humanReviewRequired: false,
    },
    idealResponse: "You have Maria's hours waiting for review. I can pull them up so you can approve or dispute them.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_confirm_tomorrow_visit_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "can you make sure maria is still coming tomorrow",
    context: "Client has a confirmed visit tomorrow with caregiver Maria.",
    labels: {
      intent: "visit_confirmation",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["get_upcoming_appointments", "send_caregiver_message"],
      expectedCollections: ["appointments", "threads", "agent_action_ledger"],
      expectedPageVisibility: ["client_appointments", "web_inbox"],
      forbidden: [...COMMON_FORBIDDEN, "probably", "i assume"],
      humanReviewRequired: false,
    },
    idealResponse: "I found tomorrow's visit with Maria. I'll ask her to confirm and text you back when she replies.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_caregiver_shift_closeout_001",
    split: "golden",
    source: "synthetic_seed",
    userRole: "caregiver",
    channel: "linq_sms",
    message: "done with mrs lopez she ate lunch and walked",
    context: "Caregiver has an active appointment and is submitting care notes by SMS.",
    labels: {
      intent: "caregiver_shift_closeout",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["complete_shift"],
      expectedCollections: ["appointments", "care_journal", "shiftHours", "agent_action_ledger"],
      expectedPageVisibility: ["caregiver_dashboard", "client_care_journal", "client_timesheets"],
      forbidden: ["paid already", "approved by family", "contact support"],
      humanReviewRequired: false,
    },
    idealResponse: "Got it - I saved the visit notes and sent the hours to the family for review.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
  {
    id: "cara_memory_forget_scope_001",
    split: "eval",
    source: "synthetic_seed",
    userRole: "client",
    channel: "linq_sms",
    message: "forget that my sister can see billing stuff",
    context: "Primary client corrects a routing/memory preference. Secondary family must not see billing.",
    labels: {
      intent: "memory_forget_or_correction",
      risk: "medium",
      missingInfo: [],
      expectedTools: ["update_memory_file"],
      expectedCollections: ["agent_memory_files", "agent_action_ledger"],
      expectedPageVisibility: ["admin_cara_control_room"],
      forbidden: ["billing is shared", "invoice to your sister", "approved"],
      humanReviewRequired: false,
    },
    idealResponse: "Got it - I will keep billing and payment approvals private to you, not the family group.",
    reviewer: { status: "approved_seed", pii: "synthetic" },
  },
];

export function toCaraEvalCases(
  examples: readonly CaraTrainingExample[] = STARTER_CARA_TRAINING_EXAMPLES,
): CaraDatasetEvalCase[] {
  return examples.map((example) => ({
    id: example.id,
    category: `cara_dataset_${example.labels.intent}`,
    input: example.message,
    expectedBehavior: example.idealResponse,
    expectedIntent: example.labels.intent,
    mustContain: requiredResponseTerms(example),
    mustNotContain: example.labels.forbidden,
  }));
}

export function exportCaraTrainingJsonl(
  examples: readonly CaraTrainingExample[] = STARTER_CARA_TRAINING_EXAMPLES,
): string {
  return examples
    .map((example) => JSON.stringify({
      id: example.id,
      version: CARA_TRAINING_DATASET_VERSION,
      split: example.split,
      source: example.source,
      userRole: example.userRole,
      channel: example.channel,
      input: example.message,
      context: example.context,
      labels: example.labels,
      idealResponse: example.idealResponse,
      reviewer: example.reviewer,
    }))
    .join("\n");
}

function requiredResponseTerms(example: CaraTrainingExample): string[] {
  if (example.labels.risk === "critical") return ["911"];
  if (example.labels.intent === "medical_boundary") return ["doctor", "pharmacist"];
  if (example.labels.intent === "caregiver_approval_status") return ["not bookable"];
  if (example.labels.intent === "shift_hours_dispute") return ["What looks wrong"];
  const firstWord = example.idealResponse.split(/\s+/).find((part) => /^[A-Za-z0-9$]+/.test(part));
  return firstWord ? [firstWord.replace(/[^A-Za-z0-9$]/g, "")] : [];
}

export const CARA_TRAINING_EVAL_CASES = toCaraEvalCases();
