/**
 * Dock quota chip backend (dsh-orchestrator 0.8.0 `quota-rpc` parity).
 *
 * One service per session: it resolves the active role's provider from the
 * host model registry (`getApiKeyForProvider` / `getApiKeyAndHeaders` with
 * its `baseUrl`), classifies the route with the pure `identifyProvider`
 * directory, and fetches the provider's plan-usage endpoint.
 *
 * Hard gates (acceptance criteria):
 * - `quotaEnabled: false` → `quotaFor` returns an empty reply with ZERO
 *   fetches and ZERO credential reads;
 * - a route outside the three supported providers is never queried;
 * - failures are silent: an error reply carries no windows, so the chip
 *   simply disappears, and a failed fetch opens a 5-minute failure window
 *   instead of hammering the endpoint.
 *
 * Caching: 5-minute TTL per route, concurrent calls share one in-flight
 * fetch, `force` bypasses both. No module-level mutable state: everything
 * lives on the instance created by the composition root.
 */

import { identifyProvider, isChinaRoute, parseQuotaBody } from "../core/quota.ts";
import type { QuotaProvider, QuotaWindow } from "../core/quota.ts";

/** One quota reply: windows only, no secrets. */
export interface QuotaReply {
  readonly windows: readonly QuotaWindow[];
}

const TTL_MS = 5 * 60_000;
const FAILURE_WINDOW_MS = 5 * 60_000;

/** Usage endpoints per provider; China hosts get the `.cn` endpoint. */
function endpointOf(provider: QuotaProvider, china: boolean): string {
  if (provider === "opencode") return "https://opencode.ai/inference/go/v1/usage";
  if (provider === "zai") {
    return china
      ? "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
      : "https://api.z.ai/api/monitor/usage/quota/limit";
  }
  return china
    ? "https://www.minimax.cn/v1/token_plan/remains"
    : "https://www.minimax.io/v1/token_plan/remains";
}

/** Structural slice of the host ModelRegistry this service needs. */
export interface QuotaRegistryLike {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
  getApiKeyAndHeaders(model: {
    readonly provider: string;
    readonly id: string;
  }): Promise<{ ok: true; apiKey?: string; baseUrl?: string } | { ok: false; error: string }>;
  find(provider: string, modelId: string): unknown | undefined;
}

export interface QuotaServiceDeps {
  /** Master switch read per call (`quotaEnabled`); off = zero I/O. */
  readonly enabled: () => boolean;
  /**
   * The route ONE route key points at (A3 oldfox): the service hands the
   * cached key back so the resolved route ALWAYS matches the cache bucket —
   * resolving the call-time live route here would let one role's quota land
   * under another role's key.
   */
  readonly route: (routeKey: string) => {
    readonly registry: QuotaRegistryLike | null;
    readonly provider: string;
    readonly modelId: string;
  } | null;
  /** Injectable fetch for tests. */
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

interface CacheEntry {
  readonly reply: QuotaReply;
  readonly at: number;
}

export class QuotaService {
  private readonly deps: QuotaServiceDeps;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<QuotaReply>>();
  /** Per-routeKey failure buckets (A3): one route's failure must not silence another's chip. */
  private readonly lastFailureAt = new Map<string, number>();

  constructor(deps: QuotaServiceDeps) {
    this.deps = deps;
  }

  /** Drop every cached entry (tests, and a manual refresh path). */
  clearForTest(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.lastFailureAt.clear();
  }

  /**
   * Windows for one route key (`provider/modelId`). `force` skips the TTL.
   * Never throws: every failure resolves to `{ windows: [] }`.
   */
  async quotaFor(routeKey: string, options: { readonly force?: boolean } = {}): Promise<QuotaReply> {
    if (this.deps.enabled() !== true) return { windows: [] };
    const now = this.deps.now ?? Date.now;
    // A recent failure OF THIS ROUTE silences further attempts for the window.
    const failedAt = this.lastFailureAt.get(routeKey);
    if (failedAt !== undefined && now() - failedAt < FAILURE_WINDOW_MS) {
      return { windows: [] };
    }
    const cached = this.cache.get(routeKey);
    if (cached !== undefined && options.force !== true && now() - cached.at < TTL_MS) {
      return cached.reply;
    }
    const inFlight = this.inFlight.get(routeKey);
    if (inFlight !== undefined) return inFlight;
    const promise = this.fetchRoute(routeKey);
    this.inFlight.set(routeKey, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(routeKey);
    }
  }

  private async fetchRoute(routeKey: string): Promise<QuotaReply> {
    const now = this.deps.now ?? Date.now;
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    try {
      // A3: resolve the route FROM the cache key, never from the live
      // call-time selection, so cache buckets cannot cross roles.
      const route = this.deps.route(routeKey);
      const registry = route?.registry ?? null;
      if (route === null || registry === null) return { windows: [] };
      const separator = routeKey.indexOf("/");
      const routeProvider = separator < 0 ? "" : routeKey.slice(0, separator);
      const modelId = separator < 0 ? "" : routeKey.slice(separator + 1);
      if (routeProvider === "" || modelId === "") return { windows: [] };

      const model = registry.find(routeProvider, modelId);
      if (model === undefined || model === null) return { windows: [] };
      const auth = await registry.getApiKeyAndHeaders(model as { provider: string; id: string });
      if (auth.ok !== true) return { windows: [] };
      const apiKey = auth.apiKey ?? "";
      const declaredBaseUrl = typeof auth.baseUrl === "string" ? auth.baseUrl : undefined;
      if (apiKey.trim() === "") return { windows: [] };

      // baseURL-first identification: a declared custom endpoint that is not
      // an official host makes the route unsupported (its key must never be
      // sent to a provider's usage endpoint). Identification reads the
      // routeKey's PROVIDER segment (before the `/`), matching dsh's
      // route-id semantics — the full key's `/modelId` suffix would break
      // the dash/underscore-boundary prefix match.
      const provider = identifyProvider(routeProvider, declaredBaseUrl);
      if (provider === undefined) return { windows: [] };
      const china = isChinaRoute(routeProvider, declaredBaseUrl);

      const response = await fetchImpl(endpointOf(provider, china), {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}` },
      });
      if (!response.ok) {
        this.lastFailureAt.set(routeKey, now());
        return { windows: [] };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        this.lastFailureAt.set(routeKey, now());
        return { windows: [] };
      }
      const parsed = parseQuotaBody(provider, body);
      const reply: QuotaReply = { windows: parsed.windows };
      if (parsed.windows.length > 0) {
        this.cache.set(routeKey, { reply, at: now() });
      } else {
        // A structurally unusable body is also a soft failure: back off.
        this.lastFailureAt.set(routeKey, now());
      }
      return reply;
    } catch {
      this.lastFailureAt.set(routeKey, now());
      return { windows: [] };
    }
  }
}

/** Route key used by the dock chip: `provider/modelId` of the active role. */
export function quotaRouteKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}
