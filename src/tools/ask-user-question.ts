/**
 * `ask_user_question` built-in tool (WP-10).
 *
 * Three-tier runtime adaptation:
 *   1. `!ctx.hasUI` (print / json): non-blocking degradation, `cancelled: true`.
 *   2. `ctx.mode === "rpc"` or `ui.custom` unavailable: one question at a time
 *      through `ui.select()` plus `ui.input()` for the `Other...` choice.
 *   3. Normal TUI: the structured multi-question overlay (`src/tui/ask-overlay.ts`).
 *
 * Regardless of the path, the batch is written into the open Phase Card via
 * `runtime.recordAskBatch()`. Cancellation carries `details.cancelled === true`
 * so P1-3 `isExecutorFailure` exempts it from the failure counter.
 *
 * WP-11 additionally exports `askUserQuestions()`, a reusable helper that lets
 * extension code (not the model) ask the user through the same UI paths.
 *
 * All copy is English (Batch 1 rule).
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { OrchestratorState, PhaseAskBatch, PhaseAskItem } from "../core/types.ts";
import type { AskOverlayAnswer, AskOverlayResult, AskQuestionInput } from "../tui/ask-overlay.ts";
import { runAskOverlay } from "../tui/ask-overlay.ts";

/** Narrow runtime view: the role invariant check and the ask-batch write-back hook. */
export interface AskUserQuestionRuntime {
  readonly getState: () => Pick<OrchestratorState, "role">;
  readonly recordAskBatch: (batch: PhaseAskBatch) => void;
}

export interface AskUserQuestionDetails {
  readonly cancelled: boolean;
  readonly answers: readonly AskOverlayAnswer[];
  readonly reason?: "non-interactive" | "user-cancelled" | "answered" | "inactive";
}

/** Questions normalized here carry the model-supplied id (1-based default). */
interface NormalizedQuestion extends AskQuestionInput {
  readonly id: string;
}

const OTHER_LABEL = "Other...";
const MAX_QUESTIONS = 8;

/** Never-throw degradation (R-2): a rejecting UI stack reads as "cancelled". */
const CANCELLED_OVERLAY: AskOverlayResult = { cancelled: true, answers: [] };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeQuestions(raw: unknown): NormalizedQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_QUESTIONS).map((entry, index) => {
    const record = asRecord(entry) ?? {};
    const question = typeof record["question"] === "string" ? record["question"] : "";
    const header = typeof record["header"] === "string" ? record["header"] : "";
    const idRaw = typeof record["id"] === "string" ? record["id"].trim() : "";
    const multiSelect = record["multiSelect"] === true;
    const options: { label: string; description?: string }[] = [];
    if (Array.isArray(record["options"])) {
      for (const option of record["options"]) {
        const optionRecord = asRecord(option) ?? {};
        const label = typeof optionRecord["label"] === "string" ? optionRecord["label"].trim() : "";
        if (label === "") continue;
        const description =
          typeof optionRecord["description"] === "string" ? optionRecord["description"] : "";
        options.push(description === "" ? { label } : { label, description });
      }
    }
    return {
      id: idRaw !== "" ? idRaw : String(index + 1),
      ...(header.trim() !== "" ? { header: header.trim() } : {}),
      question,
      multiSelect,
      options,
    };
  });
}

/** Overlay/select answers use 1-based ids; re-key them to model-supplied ids. */
function rekeyAnswers(
  questions: readonly NormalizedQuestion[],
  result: AskOverlayResult,
): AskOverlayResult {
  if (result.cancelled) return result;
  return {
    cancelled: false,
    answers: result.answers.map((answer, index) => ({
      ...answer,
      id: questions[index]?.id ?? answer.id,
    })),
  };
}

/** Map an overlay/select result onto the canonical Phase Card batch shape. */
function buildBatch(
  callId: string,
  questions: readonly NormalizedQuestion[],
  result: AskOverlayResult,
): PhaseAskBatch {
  const items: PhaseAskItem[] = questions.map((question, index) => {
    const id = question.id;
    const answer = result.answers.find((item) => item.id === id) ?? result.answers[index];
    if (result.cancelled || answer === undefined) {
      return { id, question: question.question, answer: null, status: "cancelled" };
    }
    const custom = answer.custom.trim();
    const text = custom !== "" ? custom : answer.selected.join(", ");
    return {
      id,
      question: question.question,
      answer: text === "" ? null : text,
      status: text === "" ? "cancelled" : "answered",
    };
  });
  return { callId, items };
}

/** RPC / custom-unavailable degradation: one `select` (plus `input`) per question. */
async function collectViaSelect(
  ui: Pick<ExtensionToolContext["ui"], "select" | "input">,
  questions: readonly NormalizedQuestion[],
  signal: AbortSignal | undefined,
): Promise<AskOverlayResult> {
  const answers: AskOverlayAnswer[] = [];
  for (const question of questions) {
    if (signal?.aborted) return { cancelled: true, answers: [] };
    const id = question.id;
    const labels = question.options.map((option) => option.label);
    const title = !question.header ? question.question : `${question.header}: ${question.question}`;
    const picked = await ui.select(title, [...labels, OTHER_LABEL], { signal });
    if (picked === undefined || signal?.aborted) return { cancelled: true, answers: [] };
    if (picked === OTHER_LABEL) {
      const custom = await ui.input(title, "Type your answer", { signal });
      if (signal?.aborted || custom === undefined || custom.trim() === "") {
        return { cancelled: true, answers: [] };
      }
      answers.push({ id, question: question.question, selected: [], custom: custom.trim() });
    } else {
      answers.push({ id, question: question.question, selected: [picked], custom: "" });
    }
  }
  return { cancelled: false, answers };
}

function resultText(
  questions: readonly AskQuestionInput[],
  result: AskOverlayResult,
  reason: AskUserQuestionDetails["reason"],
): string {
  if (reason === "non-interactive") {
    return "No interactive UI is available in this mode. These questions were not answered; " +
      "proceed with your best assumption and note any open items.";
  }
  if (result.cancelled) {
    return "Question batch cancelled by the user. Continue with your best assumption " +
      "or report the items that still need confirmation.";
  }
  const lines = result.answers.map((answer, index) => {
    const question = questions[index]?.question ?? answer.question;
    const value = answer.custom.trim() !== "" ? answer.custom.trim() : answer.selected.join(", ");
    return `${index + 1}. ${question} -> ${value === "" ? "(no answer)" : value}`;
  });
  return `Answers recorded (${lines.length}):\n${lines.join("\n")}`;
}

/**
 * Build the `ask_user_question` tool definition. Parameters are created inside
 * the factory to keep the module free of mutable top-level state.
 */
export function createAskUserQuestionTool(runtime: AskUserQuestionRuntime) {
  const parameters = Type.Object({
    questions: Type.Array(
      Type.Object({
        id: Type.Optional(Type.String()),
        header: Type.Optional(Type.String()),
        question: Type.String(),
        multiSelect: Type.Optional(Type.Boolean()),
        options: Type.Array(
          Type.Object({
            label: Type.String(),
            description: Type.Optional(Type.String()),
          }),
        ),
      }),
    ),
  });

  return defineTool<typeof parameters, AskUserQuestionDetails>({
    name: "ask_user_question",
    label: "Ask User Question",
    description:
      "Ask the user one or more structured questions. Use only when a decision genuinely requires their input.",
    exposure: "model-only",
    executionMode: "sequential",
    parameters,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (runtime.getState().role === null) {
        return {
          content: [{
            type: "text" as const,
            text: "ask_user_question is only available while Orchestration is active.",
          }],
          details: { cancelled: true, answers: [], reason: "inactive" as const },
          isError: true,
        };
      }

      const questions = normalizeQuestions(params.questions);

      if (signal?.aborted) {
        const cancelled: AskOverlayResult = { cancelled: true, answers: [] };
        runtime.recordAskBatch(buildBatch(toolCallId, questions, cancelled));
        return {
          content: [{
            type: "text" as const,
            text: resultText(questions, cancelled, "user-cancelled"),
          }],
          details: { cancelled: true, answers: [], reason: "user-cancelled" as const },
        };
      }

      // Tier 1: no dialog-capable UI (print / json) -- never block the agent.
      if (!ctx.hasUI) {
        const result: AskOverlayResult = { cancelled: true, answers: [] };
        runtime.recordAskBatch(buildBatch(toolCallId, questions, result));
        return {
          content: [{ type: "text" as const, text: resultText(questions, result, "non-interactive") }],
          details: { cancelled: true, answers: [], reason: "non-interactive" as const },
        };
      }

      let result: AskOverlayResult;
      let reason: AskUserQuestionDetails["reason"] = "answered";

      if (ctx.mode === "rpc") {
        result = await collectViaSelect(ctx.ui, questions, signal).catch(() => CANCELLED_OVERLAY);
      } else {
        const overlay: AskOverlayResult | undefined = await runAskOverlay(ctx.ui, questions, signal)
          .catch(() => undefined);
        result =
          overlay === undefined || overlay === null || typeof overlay.cancelled !== "boolean"
            ? await collectViaSelect(ctx.ui, questions, signal).catch(() => CANCELLED_OVERLAY)
            : overlay;
      }
      result = rekeyAnswers(questions, result);
      if (result.cancelled) reason = "user-cancelled";

      runtime.recordAskBatch(buildBatch(toolCallId, questions, result));
      return {
        content: [{ type: "text" as const, text: resultText(questions, result, reason) }],
        details: { cancelled: result.cancelled, answers: result.answers, reason },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// WP-11 helper: ask the user from extension code, outside the tool surface.
// ---------------------------------------------------------------------------

/** One folded answer: the chosen option labels plus the `Other...` free text. */
export interface AskHelperAnswer {
  readonly selected: readonly string[];
  readonly custom: string;
}

export interface AskHelperResult {
  readonly status: "answered" | "cancelled" | "unavailable" | "timeout";
  /** Answers keyed by the model-supplied question id. */
  readonly answers: Readonly<Record<string, AskHelperAnswer>>;
}

export interface AskHelperOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Fold an overlay result onto the helper's id-keyed answer map. */
function foldHelperAnswers(
  questions: readonly NormalizedQuestion[],
  result: AskOverlayResult,
): AskHelperResult {
  if (result.cancelled) return { status: "cancelled", answers: {} };
  const answers: Record<string, AskHelperAnswer> = {};
  for (const answer of rekeyAnswers(questions, result).answers) {
    answers[answer.id] = { selected: answer.selected, custom: answer.custom };
  }
  return { status: "answered", answers };
}

/**
 * Ask the user `questions` from extension code (WP-11) through the same
 * overlay / select degradation paths as the `ask_user_question` tool.
 *
 * Multi-select answers fold into `{ selected, custom }`; an already-aborted
 * `signal` yields `"cancelled"`; `!ctx.hasUI` yields `"unavailable"` without
 * blocking; a `timeoutMs` deadline that elapses first closes the still-visible
 * panel and yields `"timeout"`.
 * `createAskUserQuestionTool` keeps its signature and behavior unchanged.
 */
export async function askUserQuestions(
  ctx: ExtensionToolContext,
  questions: readonly unknown[],
  options: AskHelperOptions = {},
): Promise<AskHelperResult> {
  // Tier 1: no dialog-capable UI (print / json) -- never block the caller.
  if (!ctx.hasUI) return { status: "unavailable", answers: {} };
  const signal = options.signal;
  if (signal?.aborted) return { status: "cancelled", answers: {} };

  const normalized = normalizeQuestions(questions);
  // WP-11b: helper-owned close signal. Both host versions (1.8 / 1.10) expose
  // programmatic panel close only through the abort listener `runAskOverlay`
  // registers with `ui.custom`'s `onHandle`, so a timeout closes the panel by
  // aborting this controller on the merged signal.
  const closePanel = new AbortController();
  const panelSignal = signal === undefined
    ? closePanel.signal
    : AbortSignal.any([signal, closePanel.signal]);

  let pending: Promise<AskOverlayResult>;
  if (ctx.mode === "rpc") {
    pending = collectViaSelect(ctx.ui, normalized, panelSignal);
  } else {
    pending = runAskOverlay(ctx.ui, normalized, panelSignal)
      .catch(() => undefined)
      .then((overlay) =>
        overlay === undefined || overlay === null || typeof overlay.cancelled !== "boolean"
          ? collectViaSelect(ctx.ui, normalized, panelSignal)
          : overlay,
      );
  }
  // R-2: the helper's contract is to never end by throwing. A UI stack that
  // rejects (broken RPC pipe, hostile stub) degrades to "cancelled".
  pending = pending.catch(() => CANCELLED_OVERLAY);
  // Swallow a late rejection when the timeout already won the race below.
  pending.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline: Promise<"timeout"> | undefined = options.timeoutMs === undefined
    ? undefined
    : new Promise((resolve) => {
        timer = setTimeout(() => {
          // Shut the still-visible panel down first, then report the timeout.
          closePanel.abort();
          resolve("timeout");
        }, options.timeoutMs);
      });

  try {
    const outcome = deadline === undefined ? await pending : await Promise.race([pending, deadline]);
    return outcome === "timeout"
      ? { status: "timeout", answers: {} }
      : foldHelperAnswers(normalized, outcome);
  } finally {
    // Belt and braces: never leave the panel open once the helper settles.
    closePanel.abort();
    if (timer !== undefined) clearTimeout(timer);
  }
}
