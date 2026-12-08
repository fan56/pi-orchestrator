/**
 * Native assistant-body muting transformer (ADR-0005, the opt-in switch the
 * ADR-0002 "later batch" clause reserved).
 *
 * The host snapshots the transformer registry when a component is CONSTRUCTED
 * (interactive-mode.js:3022 live / :3407 replay), so this must be registered
 * once at extension load; the mute verdict is therefore evaluated per call:
 *
 * - only while orchestration is active (`runtime.getState().role !== null`),
 * - only on the `assistant` surface (options.messageTypes gates the rest),
 * - only when the exact body is not in the fold-maintained exemption store
 *   (error / aborted half texts and the done-path final reply stay visible),
 * - only when `muteIntermediateText` is on (default true).
 *
 * pi-tui's Markdown caches per (text, width) and re-runs transforms on every
 * cache miss, and the fold seeds the store inside `session_start` — which the
 * host awaits before rendering replay frames — so exemption state is correct
 * on first paint for live and replay paths alike. ADR-0001: public API only.
 */

import type { MarkdownTransformer } from "@earendil-works/pi-coding-agent";

import type { SessionRuntime } from "../runtime/session-runtime.ts";

export function createAssistantBodyMuter(runtime: SessionRuntime): MarkdownTransformer {
  return (markdown, context) => {
    try {
      if (context.messageType !== "assistant") return markdown;
      if (runtime.getState().role === null) return markdown;
      if (runtime.muteExemptTexts.has(markdown)) return markdown;
      if (runtime.getEffectiveConfig("").muteIntermediateText !== true) return markdown;
      return "";
    } catch {
      // Never break the host render path; keep the body as-is on any failure.
      return markdown;
    }
  };
}
