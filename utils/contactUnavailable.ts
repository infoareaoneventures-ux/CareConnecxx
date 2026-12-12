// What a person sees when the rules refuse to let them reach someone (2026-12-12). A block is the usual reason; the wording
// never says so. Same line as functions/src/utils/contactBlocks.ts.
export const CONTACT_UNAVAILABLE_TEXT = "This person isn't available.";

export const isPermissionDenied = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'permission-denied';
