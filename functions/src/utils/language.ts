import { quickComplete } from "./openaiClient";

// Supported user-facing languages. English is the default; Spanish is the
// first add given Evia demographics. Adding more is a matter of
// translating the messages map in messages() below + extending detection.
export type Language = "en" | "es";

const SUPPORTED: ReadonlyArray<Language> = ["en", "es"];

// Cheap heuristic — if the message has clear Spanish-specific characters
// (ñ, ¿, ¡, accented vowels in plausible Spanish positions) we don't need an
// LLM call. Otherwise we fall back to the classifier.
function spanishHeuristicHit(text: string): boolean {
  return /[ñ¿¡]/i.test(text) || /\b(hola|gracias|necesito|cuidador|abuela|abuelo|mamá|papá|por favor|tengo|quiero|ayuda)\b/i.test(text);
}

function englishHeuristicHit(text: string): boolean {
  return /\b(the|and|need|hi|hello|yes|no|please|thanks|help|caregiver|care provider|mom|dad)\b/i.test(text);
}

// Detect the language of the user's first message. Returns null if unsure —
// caller should default to English in that case. Skips the LLM when a strong
// heuristic hit identifies the language quickly.
export async function detectLanguage(text: string): Promise<Language | null> {
  const t = text.trim();
  if (t.length < 4) return null;

  const esHit = spanishHeuristicHit(t);
  const enHit = englishHeuristicHit(t);

  if (esHit && !enHit) return "es";
  if (enHit && !esHit) return "en";

  try {
    const raw = await quickComplete(
      "What language is this message in? Reply with one of: en, es, other. Reply with only the code.",
      t,
      { maxTokens: 5 },
    );
    const code = raw.trim().toLowerCase().slice(0, 3);
    if (code.startsWith("es")) return "es";
    if (code.startsWith("en")) return "en";
    return null;
  } catch {
    return null;
  }
}

// Reads the language stored on the session (set by detectLanguage at first
// contact). Defaults to English when nothing is set. Use this in any handler
// that needs to pick a localized string.
export function languageFromSession(session: Record<string, unknown> | undefined | null): Language {
  const raw = session?.preferredLanguage as string | undefined;
  if (raw === "es") return "es";
  return "en";
}

export function isSupportedLanguage(code: string): code is Language {
  return SUPPORTED.includes(code as Language);
}

// ── Localized message bank ───────────────────────────────────────────────────
// Keyed by stable IDs that handlers reference. New keys go here; new languages
// extend the same key set. Functions take parameters where needed.

export const t = {
  // LAUNCH: conversational automation disclosure REMOVED by explicit founder
  // decision 2026-07-02 (risk accepted — see AGENT_NATIVE_EXCLUSIONS.md R15
  // addendum). Counsel to revisit.
  otp_greeting: (code: string, lang: Language): string =>
    lang === "es"
      ? `Hola — soy RosalyCares, tu coordinadora de cuidado.\n\nPrimero un control de seguridad: por favor responde con el código ${code} para confirmar que eres tú en este número.`
      : `Hi — I'm RosalyCares, your care coordinator.\n\nQuick security check first: please reply with the code ${code} so I know it's really you on this number.`,

  otp_verified_role_question: (lang: Language): string =>
    lang === "es"
      ? `Verificado — gracias.\n\n¿Estás buscando cuidado para alguien, o eres cuidador/a?`
      : `Verified — thanks.\n\nAre you looking for care for someone, or are you a care provider yourself?`,

  otp_resend_too_soon: (lang: Language): string =>
    lang === "es"
      ? "Acabo de enviar un código — dale un momento para llegar, y luego revísalo arriba."
      : "I just sent a code — give it a moment to arrive, then check above.",

  otp_resend_new_code: (code: string, lang: Language): string =>
    lang === "es" ? `Nuevo código: ${code}` : `New code: ${code}`,

  otp_fresh_code_after_expiry: (code: string, lang: Language): string =>
    lang === "es"
      ? `Ese código expiró o se agotaron los intentos. Aquí tienes uno nuevo: ${code}`
      : `That code expired or was used up. Here's a fresh one: ${code}`,

  otp_wrong: (attemptsLeft: number, lang: Language): string => {
    const tries = attemptsLeft === 1
      ? (lang === "es" ? "intento" : "try")
      : (lang === "es" ? "intentos" : "tries");
    return lang === "es"
      ? `Ese código no coincide. Te quedan ${attemptsLeft} ${tries}, o di "resend" para recibir un código nuevo.`
      : `That code doesn't match. ${attemptsLeft} ${tries} left. Say resend if you'd like a new code.`;
  },

  crisis_medical: (lang: Language): string =>
    lang === "es"
      ? "🚨 Esto suena a una emergencia. Llama al 911 ahora. No puedo dar consejos médicos, así que sigue lo que te diga el operador del 911."
      : "🚨 This sounds like an emergency. Call 911 now. I can't give medical advice, so please follow what the 911 operator tells you.",

  crisis_emotional: (lang: Language): string =>
    lang === "es"
      ? "Me alegra que me lo hayas contado. 💙 Si tú o alguien contigo está en peligro inmediato, llama al 911 ahora. También puedes llamar o enviar un mensaje al 988 (Línea de Prevención del Suicidio y Crisis), a cualquier hora."
      : "I'm really glad you told me. 💙 If you or someone with you is in immediate danger, call 911 now. You can also call or text 988 (Suicide & Crisis Lifeline), any time, day or night.",

  crisis_help: (lang: Language): string =>
    lang === "es"
      ? "¿Es una emergencia? Si alguien está en peligro, llama al 911 ahora. Cuéntame qué pasa y nuestro equipo lo verá."
      : "Is this an emergency? If anyone is in danger, call 911 now. Tell me what's happening and our team will see it.",

  crisis_followup: (lang: Language, names: string[]): string => {
    const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} ${lang === "es" ? "y" : "and"} ${names[names.length - 1]}` : names[0];
    if (lang === "es") return who ? `También le escribí a ${who}. Nuestro equipo ya fue avisado.` : "Nuestro equipo ya fue avisado.";
    return who ? `I've also texted ${who}. Our team has been alerted.` : "Our team has been alerted.";
  },

  welcome_back: (lang: Language): string =>
    lang === "es"
      ? "Bienvenido de nuevo — retomamos donde nos quedamos."
      : "Welcome back — picking up where we left off.",

  session_timeout_onboarding: (lang: Language): string =>
    lang === "es"
      ? "Tu sesión expiró. No te preocupes, guardé tu progreso.\n\n¿Quieres continuar donde lo dejaste o empezar de nuevo? Di \"resume\" o \"start over\"."
      : "Your session timed out. No worries, I saved your progress!\n\nWant to pick up where you left off, or start over? Say resume, or start over.",

  session_timeout_generic: (lang: Language): string =>
    lang === "es"
      ? "Tu sesión anterior expiró — solo escríbeme si quieres continuar."
      : "Your previous session timed out — just text me if you'd like to continue.",

  session_timeout_flow: (flowLabel: string, lang: Language): string =>
    lang === "es"
      ? `Parece que nuestra conversación sobre ${flowLabel} expiró. ¿Quieres retomarla? Solo dime qué te gustaría hacer y te ayudo.`
      : `Looks like our ${flowLabel} conversation timed out. Want to pick it back up? Just tell me what you'd like to do next and I'll get you going.`,

  opt_out_confirmation: (lang: Language): string =>
    lang === "es"
      ? "Te has dado de baja de los mensajes de RosalyCares. Responde START en cualquier momento para reactivarlos."
      : "You've been unsubscribed from RosalyCares messages. Reply START anytime to reactivate.",

  opt_in_welcome_back: (lang: Language): string =>
    lang === "es"
      ? "Bienvenido de nuevo — he reactivado los mensajes de RosalyCares para este número. Responde STOP en cualquier momento para volver a darte de baja."
      : "Welcome back — I've reactivated RosalyCares messages for this number. Reply STOP anytime to opt out again.",
};

// Map of localized "flow labels" used by session_timeout_flow.
export const flowLabel = (key: string, lang: Language): string => {
  const labels: Record<string, { en: string; es: string }> = {
    job_posting:           { en: "posting a job",                  es: "publicar un trabajo" },
    booking:               { en: "sending a booking request",      es: "enviar una solicitud de reserva" },
    interview:             { en: "setting up an interview",        es: "programar una entrevista" },
    review:                { en: "leaving a review",               es: "dejar una reseña" },
    modify_schedule:       { en: "changing your recurring schedule", es: "cambiar tu horario recurrente" },
    healthcare:            { en: "a healthcare action",             es: "una acción médica" },
    credential:            { en: "saving a portal login",           es: "guardar un acceso de portal" },
    hire:                  { en: "hiring a care provider",              es: "contratar un/a cuidador/a" },
    matches:               { en: "reviewing care provider matches",     es: "revisar opciones de cuidadores" },
    booking_confirm:       { en: "confirming a booking",            es: "confirmar una reserva" },
  };
  const entry = labels[key];
  if (!entry) return key;
  return lang === "es" ? entry.es : entry.en;
};
