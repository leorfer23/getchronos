/**
 * How the operator gave a yes, read from the surface's own label. Shared by the executor (src/executor.ts)
 * and the draft outbox (src/draft-outbox.ts): both carry out something that cannot be taken back.
 */
import type { ApprovalHow } from "./store/executor.js";

/** How the yes was given, from the surface's own label (`by`): phone, phone-voice:strong, phone-voice:confirmed… */
export function howOf(by: string | null | undefined): ApprovalHow | null {
  const b = String(by ?? "").toLowerCase();
  if (!b.includes("voice")) return "tap";
  if (b.includes("confirm")) return "voice_confirmed";
  if (b.includes("strong") || /voice$/.test(b)) return "voice_strong";
  // A weak spoken yes ("ok", "bien") on something that cannot be undone is no yes (the phone re-asks it).
  return null;
}
/** Which surface he said it on, from `by` when the body does not say: "phone-voice:strong" → phone. */
export function surfaceOf(by: string | null | undefined): string | null {
  const head = String(by ?? "").toLowerCase().split(/[-:]/)[0].trim();
  return head ? head.slice(0, 24) : null;
}
