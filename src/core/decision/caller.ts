/**
 * The decision layer's single runtime entry point.
 *
 * Everything that can go wrong with a decision call is a *reason to do
 * nothing* in this plugin: the layer is advisory, so a disabled call site, a
 * missing catalog model, a timeout, or an error response all resolve the
 * same way — `{ kind: 'failed' | 'off' }` — and the call site keeps its
 * pre-existing behaviour. This module never throws: a throwing background
 * seam would turn "the decision model is down" into "the orchestrator loop
 * is down", which is exactly backwards.
 *
 * The transport is pi-ai's native `ModelRegistry.classify()` ("Never
 * rejects"): it resolves request-time credentials itself and converts every
 * failure into a `ClassifierResult` with `stopReason: "error"`, so fail-open
 * is the host's own guarantee. The registry is injected structurally so unit
 * tests need no host.
 *
 * Three call sites share it (`classify`, `review`, `goal`), each gated by
 * its own config switch read from the effective config. The counters it
 * keeps are the only observability the layer has by default; they feed the
 * `decision:` status line and the telemetry log, and nothing else.
 */

import type { ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import {
  classifyContext,
  goalContext,
  renderClassifyNotice,
  renderGoalHint,
  renderReviewHint,
  reviewContext,
  type DecisionAnswerView,
  type DecisionAnswers,
} from "./sites.ts";

/** Which call site a result came from. */
export type DecisionSite = "classify" | "review" | "goal";

/** pi-ai provider ids serving classifier models (in the 1.8.0 catalog). */
const BACKEND_PROVIDERS = {
  typesafe: "typesafe",
  "opencode-go": "opencode-go",
} as const;

/** Default classifier model id per backend (`decisionModel: ''`). */
const BACKEND_DEFAULT_MODELS = {
  typesafe: "jev-latest",
  "opencode-go": "jev-1.14",
} as const;

/** The longest state text sent to a model: a plugin-side budget. */
export const STATE_MAX_CHARS = 12_000;

/** Per-call outcome. `off` and `failed` are both "keep your existing behaviour". */
export type DecisionResult =
  | { readonly kind: "off" }
  | { readonly kind: "failed"; readonly code: string; readonly message: string }
  | {
      readonly kind: "ok";
      readonly site: DecisionSite;
      readonly answers: DecisionAnswers;
      /** Confidence of the primary answer, in [0, 1]; undefined when none. */
      readonly confidence: number | undefined;
      readonly latencyMs: number;
      readonly model: string;
      /** True when the state was cut before sending. */
      readonly truncated: boolean;
    };

/**
 * A completed call result, flattened for telemetry. `site` and `messageId`
 * are supplied by the caller because a bare `DecisionResult` does not carry
 * them on the off/failed branches.
 */
export interface DecisionOutcome {
  readonly site: DecisionSite;
  readonly kind: DecisionResult["kind"];
  readonly code?: string;
  readonly primary?: string | number;
  readonly confidence?: number;
  readonly latencyMs?: number;
  readonly model?: string;
  readonly truncated?: boolean;
  readonly messageId?: string;
}

/** Telemetry hook. Must never affect the result: exceptions are swallowed. */
export type DecisionResultHook = (outcome: DecisionOutcome) => void;

/**
 * Process-lifetime call accounting.
 *
 * The three counters are nested, not disjoint: `failures ⊆ calls`, and
 * `skipped` sits outside both because no request was ever made.
 */
export interface DecisionStats {
  calls: number;
  failures: number;
  skipped: number;
  bySite: Record<DecisionSite, number>;
}

/** The effective-config slice the caller needs (all resolved, no refs). */
export interface DecisionConfigSlice {
  readonly decisionEnabled: boolean;
  readonly decisionClassify: boolean;
  readonly decisionReview: boolean;
  readonly decisionGoal: boolean;
  /** '' = the default backend (typesafe). */
  readonly decisionBackend: string;
  /** '' = the backend's own default model. */
  readonly decisionModel: string;
  readonly decisionTimeoutMs: number;
}

/** Structural slice of the host `ModelRegistry` (mockable in tests). */
export interface DecisionRegistryLike {
  findOfType(
    type: "classifier",
    provider: string,
    modelId: string,
  ): (ClassifierModel<string> & { readonly id: string; readonly provider: string }) | undefined;
  classify(
    model: ClassifierModel<string>,
    context: ClassifierContext,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly maxRetries?: number },
  ): Promise<ClassifierResult>;
}

/** Everything the caller needs; injectable for tests. */
export interface DecisionCallerDeps {
  /** Effective-config reader (hot: read per call, mirrors dsh volatile refs). */
  readonly config: () => DecisionConfigSlice;
  /** Host registry; `null`/absent means every call returns `off`. */
  registry: DecisionRegistryLike | null;
  /** Injectable clock so latency assertions are stable. */
  readonly now?: () => number;
  /** Optional telemetry sink; absent means zero behaviour change. */
  readonly onResult?: DecisionResultHook;
}

/** The runtime facade the three call sites use. */
export interface DecisionCaller {
  classify(text: string, messageId?: string): Promise<DecisionResult>;
  review(report: string, plan: string | null): Promise<DecisionResult>;
  goal(context: string): Promise<DecisionResult>;
  /** A notice for a classification result, or undefined when nothing to inject. */
  classifyNotice(result: DecisionResult): string | undefined;
  /** A review hint for a result, or undefined. */
  reviewHint(result: DecisionResult): string | undefined;
  /** A goal hint for a result, or undefined. */
  goalHint(result: DecisionResult): string | undefined;
  getStats(): DecisionStats;
}

/** Cut `text` to the state budget and say whether it was cut. */
export function truncateState(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= STATE_MAX_CHARS) return { text, truncated: false };
  // Keep the head: a decision model loses the question's premise at the tail,
  // not at the start, and the marker tells the reader the tail is missing.
  return {
    text: `${text.slice(0, STATE_MAX_CHARS)}\n\n[truncated: ${text.length - STATE_MAX_CHARS} characters omitted]`,
    truncated: true,
  };
}

/** Normalize one pi-ai answer onto the structural view the renderers read. */
function answerView(raw: unknown): DecisionAnswerView | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const type = record["type"];
  if (type === "choice") {
    const choice = record["choice"];
    const confidence = record["confidence"];
    if (typeof choice !== "string") return undefined;
    return {
      type,
      choice,
      ...(typeof confidence === "number" && Number.isFinite(confidence) ? { confidence } : {}),
    };
  }
  if (type === "bool") {
    const probability = record["probability"];
    if (typeof probability !== "number" || !Number.isFinite(probability)) return undefined;
    return { type, probability };
  }
  if (type === "score") {
    const confidence = record["confidence"];
    return {
      type,
      ...(typeof confidence === "number" && Number.isFinite(confidence) ? { confidence } : {}),
    };
  }
  return undefined;
}

function answersOf(result: ClassifierResult): DecisionAnswers {
  const out: Record<string, DecisionAnswerView> = {};
  for (const [id, raw] of Object.entries(result.answers ?? {})) {
    const view = answerView(raw);
    if (view !== undefined) out[id] = view;
  }
  return out;
}

/** The confidence of a site's primary answer: a choice's own confidence, or how far a bool is from a coin flip. */
export function confidenceOf(site: DecisionSite, answers: DecisionAnswers): number | undefined {
  const primary =
    site === "classify" ? answers["kind"] : site === "review" ? answers["verdict"] : answers["needs_goal"];
  if (primary === undefined) return undefined;
  if (primary.type === "choice" && typeof primary.confidence === "number") return primary.confidence;
  if (primary.type === "bool" && typeof primary.probability === "number") {
    // A bool's calibration lives in its distance from 0.5: 1.0 and 0.0 are
    // both maximally confident, 0.5 is no confidence at all.
    return Math.abs(primary.probability - 0.5) * 2;
  }
  return undefined;
}

function primaryOf(site: DecisionSite, result: DecisionResult): string | number | undefined {
  if (result.kind !== "ok") return undefined;
  const answer = result.answers[site === "classify" ? "kind" : site === "review" ? "verdict" : "needs_goal"];
  if (answer === undefined) return undefined;
  if (answer.type === "choice") return answer.choice;
  if (answer.type === "bool") return answer.probability !== undefined && answer.probability >= 0.5 ? 1 : 0;
  return undefined;
}

/** Resolve the backend provider id: '' falls back to typesafe. */
function backendProviderOf(configured: string): string {
  if (configured === "opencode-go") return BACKEND_PROVIDERS["opencode-go"];
  return BACKEND_PROVIDERS.typesafe;
}

/** Resolve the model id: '' falls back to the backend's own default. */
function backendModelOf(configured: string, provider: string): string {
  if (configured !== "") return configured;
  return provider === BACKEND_PROVIDERS["opencode-go"]
    ? BACKEND_DEFAULT_MODELS["opencode-go"]
    : BACKEND_DEFAULT_MODELS.typesafe;
}

/** Build the caller for one plugin instance. */
export function decisionCaller(deps: DecisionCallerDeps): DecisionCaller {
  const now = deps.now ?? Date.now;
  const stats: DecisionStats = { calls: 0, failures: 0, skipped: 0, bySite: { classify: 0, review: 0, goal: 0 } };

  const enabledFor = (site: DecisionSite): boolean => {
    const config = deps.config();
    if (config.decisionEnabled !== true) return false;
    if (site === "classify") return config.decisionClassify === true;
    if (site === "review") return config.decisionReview === true;
    return config.decisionGoal === true;
  };

  function report(build: () => DecisionOutcome): void {
    if (deps.onResult === undefined) return;
    try {
      deps.onResult(build());
    } catch {
      // Telemetry never changes a decision: a throwing sink is a bug in the
      // sink, not a reason to send the loop down a different path.
    }
  }

  async function runInner(site: DecisionSite, context: ClassifierContext, modelLabel: string): Promise<DecisionResult> {
    // The config gate precedes everything: a disabled layer makes zero
    // outbound calls (acceptance criterion).
    try {
      if (!enabledFor(site)) return { kind: "off" };
      const registry = deps.registry;
      if (registry === null) {
        stats.skipped += 1;
        return { kind: "failed", code: "no-registry", message: "decision layer has no model registry" };
      }
      const config = deps.config();
      const provider = backendProviderOf(config.decisionBackend);
      const modelId = backendModelOf(config.decisionModel, provider);
      let model: ClassifierModel<string> | undefined;
      try {
        model = registry.findOfType("classifier", provider, modelId);
      } catch {
        model = undefined;
      }
      if (model === undefined) {
        stats.skipped += 1;
        return {
          kind: "failed",
          code: "backend",
          message: `no classifier model "${provider}/${modelId}" in the catalog`,
        };
      }
      const timeoutMs = config.decisionTimeoutMs;
      // A deadline of our own plus zero retries: classify() never rejects,
      // and a timed-out call lands as stopReason "error" below.
      const signal = AbortSignal.timeout(timeoutMs);
      stats.calls += 1;
      stats.bySite[site] += 1;
      const started = now();
      const result = await registry.classify(model, context, {
        signal,
        timeoutMs,
        maxRetries: 0,
      });
      const latencyMs = Math.max(0, now() - started);
      if (result.stopReason !== "stop") {
        stats.failures += 1;
        return {
          kind: "failed",
          code: result.stopReason === "aborted" ? "timeout" : "error",
          message: result.errorMessage ?? `classifier ${modelLabel} returned ${result.stopReason}`,
        };
      }
      const answers = answersOf(result);
      if (Object.keys(answers).length === 0) {
        stats.failures += 1;
        return { kind: "failed", code: "error", message: "classifier returned no answers" };
      }
      return {
        kind: "ok",
        site,
        answers,
        confidence: confidenceOf(site, answers),
        latencyMs,
        model: typeof result.model === "string" && result.model !== "" ? result.model : modelId,
        truncated: false,
      };
    } catch (error: unknown) {
      // Structural backstop for the "never throws" contract. Counted as
      // `skipped`, not `failures`: everything after `stats.calls += 1` lives
      // inside classify()'s own never-rejecting path, so a throw reaching
      // this handler predates the call — nothing was sent. That keeps
      // `failures ⊆ calls` true by construction.
      stats.skipped += 1;
      return {
        kind: "failed",
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function run(site: DecisionSite, context: ClassifierContext, modelLabel: string, messageId?: string): Promise<DecisionResult> {
    const result = await runInner(site, context, modelLabel);
    report(() => ({
      site,
      messageId,
      kind: result.kind,
      ...(result.kind === "failed" ? { code: result.code } : {}),
      ...(result.kind === "ok"
        ? {
            primary: primaryOf(site, result),
            confidence: result.confidence,
            latencyMs: result.latencyMs,
            model: result.model,
            truncated: result.truncated,
          }
        : {}),
    }));
    return result;
  }

  return {
    classify: (text, messageId) => {
      const { text: cut } = truncateState(text);
      return run("classify", classifyContext(cut), "classify", messageId);
    },
    review: (reportText, plan) => run("review", reviewContext(reportText, plan), "review", undefined),
    goal: (context) => {
      const { text: cut } = truncateState(context);
      return run("goal", goalContext(cut), "goal", undefined);
    },
    classifyNotice: (result) => (result.kind === "ok" ? renderClassifyNotice(result.answers) : undefined),
    reviewHint: (result) => (result.kind === "ok" ? renderReviewHint(result.answers) : undefined),
    goalHint: (result) => (result.kind === "ok" ? renderGoalHint(result.answers) : undefined),
    getStats: () => ({ ...stats, bySite: { ...stats.bySite } }),
  };
}
