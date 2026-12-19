/**
 * Decision style (plan-execution gate), pure core.
 *
 * Before a session's first plan is written the loop asks the user once — a
 * multi-select panel — which categories of decisions need their explicit
 * sign-off. Checked categories must be asked through `ask_user_question`
 * before the planner writes such a decision into a plan; unchecked
 * categories are decided by the planner / plan on their own.
 *
 * The style is a CONFIG value first: `askStyle` (workspace non-empty value
 * overrides global) is parsed by {@link styleFromAskStyle} and short-circuits
 * the panel entirely. `""` means NOT configured (the first ask decides and
 * writes the value back to the global layer); `"none"` means every category
 * is agent-decided; any other value is a separator-separated category list.
 *
 * This module holds the pure folds only — no host imports, no hooks, no
 * runtime modules. `src/runtime/decision-style-ask.ts` (WP-14b) supplies the
 * live ask service, the timeout handling and the per-session storage.
 *
 * @module decision-style
 */

/** The panel's question id. A planner re-ask uses the SAME id to overwrite. */
export const DECISION_STYLE_ID = "decision-style";

/** The configured category list that means "explicitly nothing needs the user". */
export const ASK_STYLE_NONE = "none";

/** The fixed categories offered by the panel; anything else arrives as free text. */
export const DECISION_STYLE_CATEGORIES = [
  "Technical decisions",
  "Security decisions",
  "Scope changes",
] as const;

/**
 * How long the first-ask panel waits unattended before the loop degrades to
 * all-agent decisions (5 minutes). The caller injects a shorter deadline in
 * tests through its own seam.
 */
export const DECISION_STYLE_ASK_TIMEOUT_MS = 5 * 60 * 1000;

/** One session's recorded style. Absent from the runtime store = the ask has not happened yet. */
export interface DecisionStyle {
  /** The first-plan ask already happened — answered, or degraded to unanswered. */
  readonly asked: boolean;
  /** A real answer landed (the first-ask panel, or a planner re-ask). */
  readonly answered: boolean;
  /** Categories that need the user's sign-off; empty = every category is agent-decided. */
  readonly categories: readonly string[];
}

/** One selectable option of the decision-style panel. */
export interface DecisionStyleOption {
  readonly label: string;
  readonly description: string;
}

/**
 * The multi-select panel shown once per session, before the first plan is
 * written. Shape-compatible with the question objects accepted by the
 * `ask_user_question` tool and the ask helper, so callers can pass it
 * through unchanged.
 */
export interface DecisionStyleQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: true;
  readonly options: readonly DecisionStyleOption[];
}

/** Separators accepted in a configured category list and in typed free text. */
const CATEGORY_SPLIT = /[、,，;；\n]/;

/** The multi-select panel for the once-per-session first ask. */
export function decisionStyleQuestion(): DecisionStyleQuestion {
  return {
    id: DECISION_STYLE_ID,
    header: "Decision style",
    question:
      "Which categories of decisions need your sign-off in this session? (multi-select)",
    multiSelect: true,
    options: DECISION_STYLE_CATEGORIES.map((category) => ({
      label: category,
      description: category,
    })),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Split free text on the usual separators; trim, drop empties. */
function splitCategories(text: string): string[] {
  return text
    .split(CATEGORY_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** Labels of one answer: only real strings survive, trimmed, empties dropped, deduplicated in order. */
function selectedLabels(selected: unknown): string[] {
  if (!Array.isArray(selected)) return [];
  const labels = selected
    .filter((label): label is string => typeof label === "string")
    .map((label) => label.trim())
    .filter((label) => label !== "");
  return [...new Set(labels)];
}

/** Fold one answer entry: selected labels and typed free text both become categories. */
function foldAnswerEntry(entry: Record<string, unknown>): DecisionStyle {
  const custom = typeof entry["custom"] === "string" ? entry["custom"] : "";
  const categories = [
    ...new Set([...selectedLabels(entry["selected"]), ...splitCategories(custom)]),
  ];
  return { asked: true, answered: true, categories };
}

/**
 * Fold the FIRST-ASK panel's response. Two degrade classes, deliberately kept
 * apart (see {@link decisionStyleText}):
 * - The panel was really shown and returned — ANY response batch counts as a
 *   real user pass over the panel: a present decision-style entry folds
 *   through its selected labels and typed free text (an empty selection is an
 *   explicit "check nothing", `answered: true`), and a batch without the
 *   entry is the skip path with the same `answered: true, categories: []`.
 * - The ask threw, timed out, or there is no question UI at all: the panel
 *   was never really answered — that degrade is {@link decisionStyleUnanswered}
 *   (`answered: false`), produced by the caller, never here.
 *
 * Accepted shapes (`undefined` = the ask produced no answer at all):
 * - an array of answer items, the decision-style entry found by id
 *   (`{ id, selected, custom }`, the batch shape of the ask batch);
 * - a record keyed by question id (`Record<string, { selected, custom }>`,
 *   the ask helper's answer map);
 * - the single answer entry itself (`{ selected, custom }`).
 */
export function styleFromFirstAsk(answers: unknown): DecisionStyle | undefined {
  if (answers === undefined || answers === null) return undefined;
  if (Array.isArray(answers)) {
    const item = answers.find((entry) => asRecord(entry)?.["id"] === DECISION_STYLE_ID);
    return item !== undefined
      ? foldAnswerEntry(asRecord(item) as Record<string, unknown>)
      : { asked: true, answered: true, categories: [] };
  }
  const record = asRecord(answers);
  if (record === null) return undefined;
  const entry = asRecord(record[DECISION_STYLE_ID]);
  if (entry !== null) return foldAnswerEntry(entry);
  const isSingleAnswer =
    Array.isArray(record["selected"]) || typeof record["custom"] === "string";
  if (isSingleAnswer) return foldAnswerEntry(record);
  return { asked: true, answered: true, categories: [] };
}

/** The no-response degrade: the ask happened, nothing was answered, every category stays agent-decided. */
export function decisionStyleUnanswered(): DecisionStyle {
  return { asked: true, answered: false, categories: [] };
}

/**
 * The planner-visible rendering. `''` before the style is in effect, so the
 * prompt section stays free of the gate until it applies.
 */
export function decisionStyleText(style: DecisionStyle | undefined): string {
  if (style === undefined) return "";
  if (!style.answered || style.categories.length === 0) {
    const why = style.answered
      ? "The user checked no categories"
      : "The session-start confirmation got no response";
    return (
      `${why}: every category of decision in this session is decided by you ` +
      "(the planner) / the plan on its own; do not call ask_user_question for them."
    );
  }
  return (
    `Categories that need the user's sign-off: ${style.categories.join(", ")}. ` +
    "Decisions in these categories must be asked through ask_user_question and " +
    "answered before they are written into a plan; all other categories are " +
    "decided by you / the plan on its own without asking. This constraint covers " +
    "plan-level decision categories only; it does not override mandatory tool " +
    "policies such as cd-approval, nor the user's explicit requests."
  );
}

/**
 * Parse a configured `askStyle` string into a session style.
 *
 * - `''` / whitespace → `undefined`: NOT configured. The caller keeps looking
 *   (workspace → global) and asks the user once when both layers are empty.
 * - `'none'` (case-insensitive) → an explicit, answered "check nothing":
 *   `categories: []`.
 * - a list → the trimmed, de-duplicated categories, order kept.
 *
 * `undefined` is the only "not configured" signal, so an explicit empty
 * selection can never be confused with an absent setting.
 */
export function styleFromAskStyle(raw: string | undefined): DecisionStyle | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text === "") return undefined;
  if (text.toLowerCase() === ASK_STYLE_NONE) {
    return { asked: true, answered: true, categories: [] };
  }
  return { asked: true, answered: true, categories: [...new Set(splitCategories(text))] };
}

/**
 * Encode one answer into the `askStyle` config value written to the GLOBAL
 * layer after the one-time ask. `categories: []` is the explicit "check
 * nothing" and encodes as `'none'` — never as `''`, which would mean "not
 * configured" and make the next session ask all over again.
 */
export function askStyleFromCategories(categories: readonly string[]): string {
  const cleaned = [
    ...new Set(
      categories.map((category) => category.trim()).filter((category) => category !== ""),
    ),
  ];
  return cleaned.length === 0 ? ASK_STYLE_NONE : cleaned.join("、");
}
