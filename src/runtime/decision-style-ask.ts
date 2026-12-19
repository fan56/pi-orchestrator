/**
 * Decision style first ask (WP-14b), the live side of the pure core in
 * `src/core/decision-style.ts`.
 *
 * Wired as `beforeFirstHandoff` (sync-v2 §4.8): before the FIRST handoff of a
 * plan, when neither a session style nor a configured `askStyle` exists, the
 * user is asked ONCE — through the same UI paths as `ask_user_question` —
 * which categories of decisions need their sign-off. The answer is recorded on
 * `runtime.decisionStyle` for this session and persisted best-effort to the
 * GLOBAL config layer's `askStyle`, so later sessions skip the ask.
 *
 * Every outcome lets the handoff proceed (`false`) except an external
 * cancellation (`true`): answered, empty selection ("check nothing"), timeout
 * and no-UI degrades all continue the run; only `cancelled` / an already
 * aborted `signal` aborts it.
 *
 * This module is NOT imported by `hooks.ts`; the composition root (WP-15)
 * passes `createBeforeFirstHandoff(pi, runtime)` into `createHandoffTool`.
 *
 * @module decision-style-ask
 */

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import {
  DECISION_STYLE_ASK_TIMEOUT_MS,
  askStyleFromCategories,
  decisionStyleQuestion,
  decisionStyleUnanswered,
  styleFromAskStyle,
  styleFromFirstAsk,
} from "../core/decision-style.ts";
import type { DecisionStyle } from "../core/decision-style.ts";
import type { PhaseAskBatch } from "../core/types.ts";
import type { ConfigStore } from "../infra/config-store.ts";
import { askUserQuestions } from "../tools/ask-user-question.ts";
import type { AskHelperResult } from "../tools/ask-user-question.ts";
import type { HandoffHook } from "../tools/handoff.ts";
import type { SessionRuntime } from "./session-runtime.ts";

/** Phase-card callId of the one-time first ask; a same-callId batch replaces the row in place. */
export const DECISION_STYLE_ASK_CALL_ID = "orchestrator:decision-style";

/** One-line English hint shown when the best-effort persist did not land. */
const PERSIST_FAILED_NOTICE =
  "Decision style could not be saved to pi-orchestrator.json; it still applies to this session.";

/**
 * Optional overrides for {@link createBeforeFirstHandoff}. The short deadline
 * seam: tests inject a small `timeoutMs` instead of waiting out the
 * {@link DECISION_STYLE_ASK_TIMEOUT_MS} default.
 */
export interface BeforeFirstHandoffOptions {
  readonly timeoutMs?: number;
}

/**
 * Build the `beforeFirstHandoff` hook. Configuration and persistence are
 * reached through `runtime` itself (`runtime.getEffectiveConfig` /
 * `runtime.configStore`), so the design signature needs no extra parameter
 * beyond the test-seam `options`.
 */
export function createBeforeFirstHandoff(
  pi: ExtensionAPI,
  runtime: SessionRuntime,
  options: BeforeFirstHandoffOptions = {},
): NonNullable<HandoffHook["beforeFirstHandoff"]> {
  return async (ctx: ExtensionToolContext, signal: AbortSignal | undefined): Promise<boolean> => {
    // Already answered (or degraded) in this session — never ask twice.
    if (runtime.decisionStyle !== null) return false;

    // A configured `askStyle` (workspace non-empty value overrides global)
    // short-circuits the panel entirely.
    const configured = styleFromAskStyle(runtime.getEffectiveConfig(ctx.cwd).askStyle);
    if (configured !== undefined) {
      runtime.decisionStyle = configured;
      return false;
    }

    // An external abort before the panel even opens is not a degrade: the
    // handoff itself is being torn down.
    if (signal?.aborted) return true;

    const question = decisionStyleQuestion();
    recordAskRow(runtime, {
      callId: DECISION_STYLE_ASK_CALL_ID,
      items: [{ id: question.id, question: question.question, answer: null, status: "pending" }],
    });

    let result: AskHelperResult;
    try {
      result = await askUserQuestions(ctx, [question], {
        signal,
        timeoutMs: options.timeoutMs ?? DECISION_STYLE_ASK_TIMEOUT_MS,
      });
    } catch {
      // The ask helper never resolves by throwing by contract; a broken UI
      // stack degrades exactly like "unavailable" instead of failing the handoff.
      result = { status: "unavailable", answers: {} };
    }
    if (signal?.aborted) return true;

    if (result.status === "cancelled") return true;

    const style: DecisionStyle =
      result.status === "answered"
        ? (styleFromFirstAsk(result.answers) ?? decisionStyleUnanswered())
        : // timeout / unavailable: the panel was never really answered.
          decisionStyleUnanswered();
    runtime.decisionStyle = style;

    recordAskRow(runtime, {
      callId: DECISION_STYLE_ASK_CALL_ID,
      items: [
        {
          id: question.id,
          question: question.question,
          answer: style.categories.length > 0 ? style.categories.join(", ") : null,
          status: style.answered ? "answered" : "cancelled",
        },
      ],
    });

    if (result.status === "answered") {
      persistAskStyle(pi, runtime.configStore, askStyleFromCategories(style.categories));
    }
    return false;
  };
}

/**
 * Record (or replace) the first-ask's phase-card row. Best-effort: the runtime
 * no-ops the write while no planner card is open.
 */
function recordAskRow(runtime: SessionRuntime, batch: PhaseAskBatch): void {
  try {
    runtime.recordAskBatch(batch);
  } catch {
    // The ask row is display-only; a card failure must never break the handoff.
  }
}

/**
 * Best-effort persist of `askStyle` into the GLOBAL config layer (sync-v2
 * §4.8). Revision-fenced: on a fence conflict the file is re-read and the save
 * retried ONCE. Never throws — any failure reports `false` (the style still
 * applies to this session through `runtime.decisionStyle`) and shows the user
 * a one-line English hint. The hint is fire-and-forget: a failing message
 * channel must not turn a handled degradation into an error.
 */
export function persistAskStyle(
  pi: ExtensionAPI,
  configStore: ConfigStore,
  value: string,
): boolean {
  const attempt = (): boolean => {
    const loaded = configStore.load();
    const result = configStore.save({ ...loaded.config, askStyle: value }, loaded.revision);
    return result.ok;
  };

  try {
    if (attempt()) return true;
    // Fence conflict: the file changed under us — re-read (load() re-stats)
    // and retry exactly once before giving up.
    if (attempt()) return true;
  } catch {
    // Fall through to the user hint below.
  }
  try {
    void pi.sendMessage(
      {
        customType: DECISION_STYLE_ASK_CALL_ID,
        content: PERSIST_FAILED_NOTICE,
        display: true,
        details: { v: 1, kind: "decision-style-persist-failed" },
      },
      { deliverAs: "steer" },
    );
  } catch {
    // Even the hint is best-effort.
  }
  return false;
}
