/**
 * The three decision call sites' *content*: the questions each site asks and
 * the wording each site injects. Pure — no I/O, no config, no session.
 * Ported from dsh-orchestrator 0.8.0 `src/decision/sites.ts`; the dsh
 * `noul` question type maps onto pi-ai's `bool` question type.
 *
 * Two design rules run through every question set:
 *
 * - **One narrow thing per question.** A decision model is accurate when each
 *   question is specific, and it cannot follow a multi-step chain. Verdicts
 *   are split into separate questions rather than compounding them.
 * - **Criteria descriptions carry the boundary**, because the criteria are
 *   the only place the model learns the definition at call time. "change" is
 *   not "any new instruction": it is specifically a change to what "done"
 *   looks like. Implementation detail inside the current plan is not a
 *   change.
 *
 * The questions are deep-frozen: they are constants, and a caller mutating
 * one would silently change every later session's classification.
 */

import type { ClassifierContext, ClassifierQuestion } from "@earendil-works/pi-ai";

/** Deep-freeze a question set (records and arrays, not just the top level). */
function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) frozen(entry);
    Object.freeze(value);
  }
  return value;
}

/** The five kinds of incoming user message. */
export const CLASSIFY_KINDS = ["request", "change", "unrelated", "status", "cancel"] as const;
export type ClassifyKind = (typeof CLASSIFY_KINDS)[number];

/** The review verdicts a report can get. */
export const REVIEW_VERDICTS = ["accept", "send-back", "user-needed"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** The answer of one question, narrowed structurally for rendering. */
export interface DecisionAnswerView {
  readonly type: string;
  /** choice: the winning label. */
  readonly choice?: string;
  /** choice: the calibrated confidence in [0, 1]. */
  readonly confidence?: number;
  /** bool: the probability of the `true` criterion. */
  readonly probability?: number;
}

/** Answers keyed by question id, as returned by a classify call. */
export type DecisionAnswers = Readonly<Record<string, DecisionAnswerView>>;

/**
 * Input classification: what kind of turn is this, and does it bundle several
 * unrelated asks? `multi` exists because the kind question is single-choice
 * while one message can carry two jobs ("fix the bug AND also change the goal").
 */
export function classifyContext(message: string): ClassifierContext {
  return frozen({
    state: { message },
    questions: {
      kind: {
        type: "choice",
        instructions: "Which single category best describes what this user message asks for?",
        criteria: {
          request:
            "Asks for work to be done: a task, a feature, a fix, an investigation, or a question about how to do something. The default for actionable messages.",
          change:
            'Changes what "done" looks like for work already agreed: a different outcome, a different acceptance criterion, a reversal of an earlier decision. An implementation detail inside the current plan is NOT a change; it is still a request.',
          unrelated:
            "A question or remark that has nothing to do with the work in progress and asks for no change to it: general knowledge, another project, chat.",
          status:
            "Asks where things stand right now: progress, what is running, what is left. Wants an answer, not new work.",
          cancel: "Stops or abandons the work in progress, or withdraws an earlier request.",
        },
      },
      multi: {
        type: "bool",
        instructions: "Does this message bundle two or more independent asks that would each deserve their own turn?",
        criteria: {
          true: "It contains two or more independent asks that would each deserve their own turn.",
          false: "It is one coherent ask, even if it has several parts that belong together.",
        },
      },
    } satisfies Record<string, ClassifierQuestion>,
  }) as ClassifierContext;
}

/**
 * Review screening: is the executor's report good enough to accept, does it
 * need another round, or does it need the user?
 */
export function reviewContext(report: string, plan: string | null): ClassifierContext {
  // Both halves go into one state: the plan is the criterion set the report
  // must satisfy, and a screener without it can only judge prose quality.
  const state = plan === null ? { report } : { plan, report };
  return frozen({
    state,
    questions: {
      verdict: {
        type: "choice",
        instructions: "The executor's report follows. Does it satisfy the plan and its acceptance criteria?",
        criteria: {
          accept:
            "Every step of the plan is done and the stated acceptance criteria are demonstrably met; anything omitted is explicitly reported as out of scope. No further work is needed on this plan.",
          "send-back":
            "The plan is not finished, a step failed or was skipped, an acceptance criterion is unmet, or the report claims completion without stating how it was verified.",
          "user-needed":
            "The executor is blocked on information or a decision only the user can give: a credential, an access grant, a product choice, a confirmation. More executor rounds cannot unblock it.",
        },
      },
      criteria_met: {
        type: "bool",
        instructions:
          "Does the report state, concretely, how each acceptance criterion was verified (a command, a test, a file, an observation)?",
        criteria: {
          true: "Every acceptance criterion has a concrete verification statement.",
          false: "At least one criterion is claimed without stating how it was checked.",
        },
      },
    } satisfies Record<string, ClassifierQuestion>,
  }) as ClassifierContext;
}

/**
 * Goal lifecycle: does this session actually need a goal, and does the work
 * look complete enough to consider closing one? The planner still owns both
 * decisions (a goal needs the user's confirmation), so these are hints.
 */
export function goalContext(taskDescription: string): ClassifierContext {
  return frozen({
    state: { task: taskDescription },
    questions: {
      needs_goal: {
        type: "bool",
        instructions:
          "Will this task realistically need three or more planner-to-executor handoffs, or continue across separate sessions?",
        criteria: {
          true: "It is a multi-step build, a migration, or a long investigation that will need several review rounds or a later session.",
          false: "It is a single focused change or a question that one executor round can finish.",
        },
      },
      looks_complete: {
        type: "bool",
        instructions: "Does the work described look fully finished, with nothing obviously left to do?",
        criteria: {
          true: "The description shows the work finished and verified, with no remaining step.",
          false: "Work remains, or the description does not show it is finished.",
        },
      },
    } satisfies Record<string, ClassifierQuestion>,
  }) as ClassifierContext;
}

/** Format a confidence as two decimals; `n/a` when the model gave none. */
function fmt(confidence: number | undefined): string {
  return confidence === undefined ? "n/a" : confidence.toFixed(2);
}

/** Read a bool answer's probability through its discriminated field. */
function boolProbability(answer: DecisionAnswerView | undefined): number | undefined {
  return answer !== undefined && answer.type === "bool" && typeof answer.probability === "number"
    ? answer.probability
    : undefined;
}

/**
 * The notice injected for a classified user turn.
 *
 * The planner still emits its own classification marker line: this is an
 * input to its decision, not a replacement for the machine-checkable output
 * discipline.
 */
export function renderClassifyNotice(answers: DecisionAnswers | undefined): string | undefined {
  const kind = answers?.["kind"];
  if (kind === undefined || kind.type !== "choice" || typeof kind.choice !== "string") return undefined;
  const multi = boolProbability(answers?.["multi"]);
  const bundled = multi !== undefined && multi >= 0.5;
  const lines = [
    `Decision layer classified this message: ${kind.choice} (confidence ${fmt(kind.confidence)}).`,
  ];
  if (bundled) {
    lines.push("It appears to bundle more than one independent ask: split them, and treat each in its own turn.");
  }
  lines.push(
    "This is an input to your own classification, not a replacement for the marker line you must still emit. Emit that marker line on its own line as exactly: `Classification: request|change|unrelated|status|cancel`",
  );
  return lines.join("\n");
}

/**
 * The review hint injected into the planner's review prompt. `hint` mode only:
 * the planner still decides, this just tells it what the screener saw.
 */
export function renderReviewHint(answers: DecisionAnswers | undefined): string | undefined {
  const verdict = answers?.["verdict"];
  if (verdict === undefined || verdict.type !== "choice" || typeof verdict.choice !== "string") return undefined;
  const criteria = boolProbability(answers?.["criteria_met"]);
  const lines = [
    `Decision layer reviewed the executor's report: ${verdict.choice} (confidence ${fmt(verdict.confidence)}).`,
  ];
  if (criteria !== undefined) {
    lines.push(
      criteria >= 0.5
        ? "It reads the report as stating how each acceptance criterion was verified."
        : "It reads the report as claiming at least one criterion without stating how it was checked.",
    );
  }
  lines.push("This is advisory: your review decides.");
  return lines.join("\n");
}

/** The goal hint appended to the planner's first-pass prompt. */
export function renderGoalHint(answers: DecisionAnswers | undefined): string | undefined {
  const needs = boolProbability(answers?.["needs_goal"]);
  const complete = boolProbability(answers?.["looks_complete"]);
  if (needs === undefined && complete === undefined) return undefined;
  const lines: string[] = [];
  if (needs !== undefined) {
    lines.push(
      needs >= 0.5
        ? "Decision layer suggests this task needs a session goal (it looks like three or more handoffs, or cross-session work). Consider proposing one with `ask_user_question`, then `create_goal` if the user confirms."
        : "Decision layer suggests this task does NOT need a session goal (one executor round should finish it).",
    );
  }
  if (complete !== undefined) {
    lines.push(
      complete >= 0.5
        ? "Decision layer reads the described work as finished."
        : "Decision layer reads the described work as having something left to do.",
    );
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}
