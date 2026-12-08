/**
 * Native-body muting core (ADR-0005): pure decision + exemption store.
 *
 * While orchestration is active the host renders every assistant text block
 * natively AND the Phase Card carries the same text as a reply — the bug this
 * module fixes. The opt-in `muteIntermediateText` switch (default on) mutes
 * the native body during orchestration; the card stays the single surface.
 * Exceptions (error / aborted half texts, the done-path final reply) must
 * stay visible natively, so the fold maintains an exact-text exemption store
 * consumed by the rendering transformer.
 *
 * The store lives in the fold workspace, so BOTH write paths — the live
 * `applyCommittedEntry` (message_end) and the full `foldOrchestratorBranch`
 * rebuild (session_start / resume / compact / tree) — populate it identically
 * from the same dispatch table. No host private API is touched (ADR-0001).
 */

import type { OrchestratorRole } from "./types.ts";

/**
 * Exact exemption verdict for one finalized assistant message.
 *
 * | stopReason        | role      | plan     | verdict | native body                       |
 * |-------------------|-----------|----------|---------|-----------------------------------|
 * | error / aborted   | any       | any      | exempt  | visible (half text is context)    |
 * | stop / length     | planner   | != null  | exempt  | done-path final reply; the sealed |
 * |                   |           |          |         | card drops its last reply, so the |
 * |                   |           |          |         | native body is the only surface   |
 * | stop / length     | planner   | == null  | mute    | direct answer; the sealed card    |
 * |                   |           |          |         | expands the reply (ADR-0003)      |
 * | stop / length     | executor  | any      | mute    | report; the card expands it       |
 * | toolUse / deferred| any       | any      | mute    | intermediate step; card carries it|
 *
 * `role === null` never reaches this table from the fold (the fold only
 * applies assistant messages under an active role entry); the transformer
 * independently gates on `role === null` and passes everything through.
 */
export function decideBodyExempt(
  stopReason: unknown,
  role: OrchestratorRole | null,
  plan: string | null,
): boolean {
  if (stopReason === "error" || stopReason === "aborted") return true;
  // Only a settled text-only reply (stop / length) can be the done-path final
  // reply; toolUse / deferred mean orchestration continues (intermediate).
  if (stopReason !== "stop" && stopReason !== "length") return false;
  return role === "planner" && plan !== null;
}

/** Concatenated text-block body of an assistant message ("" when none). */
export function assistantBodyText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type !== "text" || typeof item.text !== "string") continue;
    text += item.text;
  }
  return text;
}

/**
 * Bounded exact-text set of assistant bodies exempt from muting. Insertion
 * order evicts the oldest entries past the cap; a conflicting dispatch
 * (`mute`) removes a text again so re-folds stay authoritative.
 */
export class MuteExemptStore {
  private readonly texts = new Set<string>();
  private order: string[] = [];

  exempt(text: string): void {
    if (text === "" || this.texts.has(text)) return;
    this.texts.add(text);
    this.order.push(text);
    while (this.order.length > MUTE_EXEMPT_CAP) {
      const dropped = this.order.shift();
      if (dropped !== undefined) this.texts.delete(dropped);
    }
  }

  mute(text: string): void {
    if (text === "") return;
    if (!this.texts.has(text)) return;
    this.texts.delete(text);
    this.order = this.order.filter((entry) => entry !== text);
  }

  has(text: string): boolean {
    return this.texts.has(text);
  }

  /** Replace the whole content from another store (rehydrate path). */
  resetFrom(other: MuteExemptStore): void {
    this.texts.clear();
    this.order = [];
    for (const text of other.order) this.exempt(text);
  }

  snapshot(): readonly string[] {
    return [...this.order];
  }

  get size(): number {
    return this.order.length;
  }
}

/** Keep the exact-text index bounded like the other fold projections. */
export const MUTE_EXEMPT_CAP = 2000;
