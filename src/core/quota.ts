/**
 * Provider quota parsing — pure functions, zero Pi / TUI / Node runtime
 * dependencies (architecture §8 Layer 1), ported from dsh-orchestrator
 * 0.8.0 `src/quota.ts`.
 *
 * Three providers expose plan-usage endpoints that accept the same reasoning
 * API key the route already uses:
 * - opencode go  GET https://opencode.ai/inference/go/v1/usage
 * - zai          GET {https://open.bigmodel.cn | https://api.z.ai}/api/monitor/usage/quota/limit
 * - minimax      GET {https://www.minimax.cn | https://www.minimax.io}/v1/token_plan/remains
 *
 * Other providers (bailian/qwen, Volcano, mimo) expose no reasoning-key
 * quota API, so they are absent from the directory and never queried.
 *
 * Provider identification is baseURL-first: a route that declares a
 * `baseURL` is classified by its hostname alone, and only a provider's
 * official hosts qualify — a proxy, gateway or localhost baseURL makes the
 * route unsupported, so its key is never sent to a provider's usage
 * endpoint. Built-in pi-ai catalog routes (`opencode-go` / `zai-coding-cn`)
 * carry no stored baseURL; those are identified by route id, matched on
 * separator boundaries.
 */

export type QuotaProvider = "opencode" | "zai" | "minimax";

/** One usage window. `remainingPct` is percent *remaining*. */
export interface QuotaWindow {
  /** Stable window key: `5h` (short rolling), `w` (weekly), `m` (monthly). */
  readonly key: "5h" | "w" | "m";
  /** Percent remaining, 0–100. */
  readonly remainingPct: number;
  /** Epoch ms when the window resets, when the provider discloses one. */
  readonly resetsAt?: number;
}

/** Outcome of parsing one provider's usage body. */
export interface QuotaParse {
  readonly windows: readonly QuotaWindow[];
  /** Machine-readable reason when the body is unusable (no windows emitted). */
  readonly error?: string;
}

// ---------------------------------------------------------------- identification

interface ProviderDirectoryEntry {
  readonly provider: QuotaProvider;
  /** Official inference hosts; a declared baseURL must land on one of these. */
  readonly hosts: readonly string[];
  /** Built-in pi-ai route-id prefix (catalog routes carry no baseURL). */
  readonly idPrefix: string;
  /** Hosts served by the China endpoint; the rest are international. */
  readonly chinaHosts: readonly string[];
}

/**
 * Official hosts of the three providers' usage APIs. `minimaxi.com` is the
 * China inference host MiniMax's own SDKs use; it is not a `.cn` name.
 */
const PROVIDER_DIRECTORY: readonly ProviderDirectoryEntry[] = [
  { provider: "opencode", hosts: ["opencode.ai"], idPrefix: "opencode-go", chinaHosts: [] },
  { provider: "zai", hosts: ["bigmodel.cn", "z.ai"], idPrefix: "zai", chinaHosts: ["bigmodel.cn"] },
  {
    provider: "minimax",
    hosts: ["minimax.cn", "minimax.io", "minimaxi.com"],
    idPrefix: "minimax",
    chinaHosts: ["minimax.cn", "minimaxi.com"],
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function read(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

/** Whether `hostname` is or ends with the given domain (`a.bigmodel.cn` ends with `bigmodel.cn`). */
function hostMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Classify a declared `baseURL`: `undefined` means the route declares none
 * (built-in catalog routes), a string hostname means it declares one that
 * parses, and `null` means it declares one that does not parse — an
 * unparsable declaration is a custom endpoint, never a reason to fall back
 * to id-based identification and its official-host queries.
 */
function hostnameOf(baseURL: string | undefined): string | null | undefined {
  if (baseURL === undefined || baseURL.trim() === "") return undefined;
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** `zai`, `zai-coding-cn`, `minimax_2` match `zai`/`minimax`; bare substrings like `zaicn` do not. */
function idHasPrefix(id: string, prefix: string): boolean {
  return id === prefix || id.startsWith(`${prefix}-`) || id.startsWith(`${prefix}_`);
}

/**
 * Identify the quota provider behind one route. A declared `baseURL` is
 * authoritative: its hostname must be one of the provider's official hosts,
 * otherwise the route is unsupported (a proxy or gateway key must never be
 * sent to a provider). Only a route without a baseURL is identified by its
 * id, for the built-in pi-ai catalog routes. Returns `undefined` for routes
 * outside the three supported providers — the caller must not query them.
 */
export function identifyProvider(routeId: string, baseURL: string | undefined): QuotaProvider | undefined {
  const hostname = hostnameOf(baseURL);
  if (hostname !== undefined) {
    if (hostname === null) return undefined;
    return PROVIDER_DIRECTORY.find((entry) => entry.hosts.some((domain) => hostMatches(hostname, domain)))?.provider;
  }
  const id = routeId.toLowerCase();
  return PROVIDER_DIRECTORY.find((entry) => idHasPrefix(id, entry.idPrefix))?.provider;
}

/**
 * Whether a zai/minimax route points at the China endpoint. A declared
 * `baseURL` decides by hostname (its `minimaxi.com` host counts as China);
 * a built-in route without one is read from its id on separator boundaries
 * (`-cn` / `_cn` segments), never from a bare `cn` substring.
 */
export function isChinaRoute(routeId: string, baseURL: string | undefined): boolean {
  const hostname = hostnameOf(baseURL);
  if (hostname !== undefined) {
    if (hostname === null) return false;
    const entry = PROVIDER_DIRECTORY.find((candidate) =>
      candidate.hosts.some((domain) => hostMatches(hostname, domain)),
    );
    if (entry === undefined) return hostname.endsWith(".cn");
    return entry.chinaHosts.some((domain) => hostMatches(hostname, domain));
  }
  return /(?:^|[-_])cn(?:$|[-_])/.test(routeId.toLowerCase());
}

// ---------------------------------------------------------------- shared parsing

/**
 * Range-check a raw percent then invert it into a remaining percentage.
 * `100 - raw` is computed on the *raw* value before rounding, so 99.6% used
 * becomes exactly 0% remaining (exhaustion) and 0.4% used becomes 100%.
 * `100.4`/negatives are out of range and rejected rather than clamped.
 */
function remainingFromUsed(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 100) return undefined;
  const remaining = 100 - value;
  return Math.round(remaining < 0 ? 0 : remaining > 100 ? 100 : remaining);
}

/** Range-check a value that is already a remaining percentage (minimax). */
function clampPct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 100) return undefined;
  return Math.round(value);
}

function epochOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // `0` and negatives are the providers' "not set" sentinel.
    if (value <= 0) return undefined;
    // Bare epoch values are seconds below ~10^12, ms above; normalize to ms.
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------- opencode go

/**
 * opencode go usage: `{ rolling: {...}, weekly: ..., monthly: ... }` optionally
 * wrapped in a `usage` envelope. Each window is `{status, percent, resetsAt}`,
 * all *percent used*. `status: 'ok' | 'rate_limited' | ...`; 403 (no Go
 * subscription) is handled by the caller, not here.
 */
export function parseOpencodeUsage(body: unknown): QuotaParse {
  if (!isRecord(body)) {
    return { windows: [], error: "body is not an object" };
  }
  const usage = read(body, "usage");
  const source = isRecord(usage) ? usage : body;
  const slots: ReadonlyArray<readonly [QuotaWindow["key"], string]> = [
    ["5h", "rolling"],
    ["w", "weekly"],
    ["m", "monthly"],
  ];
  const windows: QuotaWindow[] = [];
  for (const [key, field] of slots) {
    const raw = read(source, field);
    if (!isRecord(raw)) continue;
    const remainingPct = remainingFromUsed(
      read(raw, "percent") ?? read(raw, "usedPercent") ?? read(raw, "percentage"),
    );
    if (remainingPct === undefined) continue;
    const resetsAt = epochOf(read(raw, "resetsAt") ?? read(raw, "resetAt"));
    windows.push({ key, remainingPct, ...(resetsAt === undefined ? {} : { resetsAt }) });
  }
  if (windows.length === 0) return { windows: [], error: "no usable usage windows" };
  return { windows };
}

// ---------------------------------------------------------------- zai

/**
 * zai usage limit: `{ limits: [...] }`, optionally wrapped in a `{ data: ... }`
 * envelope. Rows carry `kind|type` and a percent in
 * `percent|usagePercent|percentUsed|usedPercent|percentage`, reset in
 * `resetTime|resetAt|resetsAt|nextResetTime`. Percent fields are *used*.
 * `unit=3, number=5` = 5h; `unit=6, number=1` = weekly; `TIME_LIMIT` = monthly
 * MCP. Pro-protocol bodies carry no monthly row — only present windows show.
 */
export function parseZaiLimit(body: unknown): QuotaParse {
  if (!isRecord(body)) {
    return { windows: [], error: "body is not an object" };
  }
  const data = read(body, "data");
  const source = isRecord(data) ? data : body;
  const limits = read(source, "limits");
  if (!Array.isArray(limits)) return { windows: [], error: "body has no limits array" };
  const windows: QuotaWindow[] = [];
  for (const raw of limits) {
    if (!isRecord(raw)) continue;
    const remainingPct = remainingFromUsed(
      read(raw, "percent") ??
        read(raw, "usagePercent") ??
        read(raw, "percentUsed") ??
        read(raw, "usedPercent") ??
        read(raw, "percentage"),
    );
    if (remainingPct === undefined) continue;
    let key: QuotaWindow["key"];
    // The monthly row is identified by kind/type alone; rolling rows by unit
    // plus window length, so a `unit: 3, number: 1` (1h) quota never displaces
    // the real 5h window.
    if (read(raw, "kind") === "TIME_LIMIT" || read(raw, "type") === "TIME_LIMIT") key = "m";
    else if (read(raw, "unit") === 6 && (read(raw, "number") === undefined || read(raw, "number") === 1)) key = "w";
    else if (read(raw, "unit") === 3 && (read(raw, "number") === undefined || read(raw, "number") === 5)) key = "5h";
    else continue;
    if (windows.some((existing) => existing.key === key)) continue;
    const resetsAt = epochOf(
      read(raw, "resetTime") ?? read(raw, "resetAt") ?? read(raw, "resetsAt") ?? read(raw, "nextResetTime"),
    );
    windows.push({ key, remainingPct, ...(resetsAt === undefined ? {} : { resetsAt }) });
  }
  if (windows.length === 0) return { windows: [], error: "no usable limit rows" };
  return { windows };
}

// ---------------------------------------------------------------- minimax

/**
 * minimax token plan remains: `{ detail: [{ model_name: 'general',
 * five_hour_remains_percent, five_hour_status, week_remains_percent,
 * week_status, month_remains_percent, month_status, ...reset times }] }`.
 * Values are *remaining* percent — kept as-is. `*_status === 3` means the
 * window is exhausted/irrelevant and is hidden (the API reports a
 * meaningless 100% for it); `plan not found` bodies yield an error so the
 * chip disappears entirely.
 */
export function parseMinimaxRemains(body: unknown): QuotaParse {
  if (!isRecord(body)) {
    return { windows: [], error: "body is not an object" };
  }
  // Only the top-level error message field carries "plan not found"; scanning
  // the whole body would let unrelated copy hide a valid `detail` row.
  const baseResp = read(body, "base_resp");
  const message =
    read(body, "message") ??
    read(body, "error") ??
    (isRecord(baseResp) ? read(baseResp, "status_msg") : undefined);
  if (typeof message === "string" && message.toLowerCase().includes("plan not found")) {
    return { windows: [], error: "plan not found" };
  }
  const detail = read(body, "detail") ?? read(body, "details") ?? read(body, "data");
  if (!Array.isArray(detail)) return { windows: [], error: "body has no detail array" };
  const row =
    detail.find((entry) => isRecord(entry) && read(entry, "model_name") === "general") ??
    detail.find((entry) => isRecord(entry));
  if (!isRecord(row)) return { windows: [], error: "no plan row" };
  const slots: ReadonlyArray<readonly [QuotaWindow["key"], string, string, string]> = [
    ["5h", "five_hour_remains_percent", "five_hour_status", "five_hour_reset_time"],
    ["w", "week_remains_percent", "week_status", "week_reset_time"],
    ["m", "month_remains_percent", "month_status", "month_reset_time"],
  ];
  const windows: QuotaWindow[] = [];
  for (const [key, remainsField, statusField, resetField] of slots) {
    if (read(row, statusField) === 3) continue;
    const remains = clampPct(read(row, remainsField));
    if (remains === undefined) continue;
    const resetsAt = epochOf(read(row, resetField));
    windows.push({ key, remainingPct: remains, ...(resetsAt === undefined ? {} : { resetsAt }) });
  }
  if (windows.length === 0) return { windows: [], error: "no usable remains rows" };
  return { windows };
}

/** Parse one provider's body with the right parser. Unknown providers yield an error. */
export function parseQuotaBody(provider: QuotaProvider, body: unknown): QuotaParse {
  if (provider === "opencode") return parseOpencodeUsage(body);
  if (provider === "zai") return parseZaiLimit(body);
  return parseMinimaxRemains(body);
}

// ---------------------------------------------------------------- formatting

const WINDOW_LABEL: Record<QuotaWindow["key"], string> = { "5h": "5h", w: "W", m: "M" };

/** One window as `5h 70%` (percent remaining); hidden when out of range (defensive — parsers clamp already). */
function windowText(window: QuotaWindow): string | undefined {
  const label = WINDOW_LABEL[window.key];
  if (label === undefined) return undefined;
  const pct = clampPct(window.remainingPct);
  if (pct === undefined) return undefined;
  return `${label} ${pct}%`;
}

/** The dock chip's text: `5h 70% | W 9%` (`| M 3%` when only a monthly window exists). */
export function formatQuota(windows: readonly QuotaWindow[]): string {
  return windows
    .map(windowText)
    .filter((text): text is string => text !== undefined)
    .join(" | ");
}

/**
 * The dock chip's level by remaining, worst window wins:
 * `err` below 10 (red), `warn` at 10–20 (yellow), else `ok` (green).
 */
export function quotaLevel(windows: readonly QuotaWindow[]): "ok" | "warn" | "err" {
  let worst: "ok" | "warn" | "err" = "ok";
  for (const window of windows) {
    if (window.remainingPct < 10) return "err";
    if (window.remainingPct <= 20) worst = "warn";
  }
  return worst;
}

/**
 * Relative reset countdown for a tooltip, e.g. `2h 5m` / `<1m`; `''` when no
 * future reset exists (an expired reset must not swallow another window).
 */
export function quotaResetIn(windows: readonly QuotaWindow[], now: number = Date.now()): string {
  let earliest = Number.POSITIVE_INFINITY;
  for (const window of windows) {
    const resetsAt = window.resetsAt;
    if (resetsAt === undefined || resetsAt <= now) continue;
    if (resetsAt < earliest) earliest = resetsAt;
  }
  if (!Number.isFinite(earliest)) return "";
  const totalMinutes = Math.max(1, Math.ceil((earliest - now) / 60_000));
  if (totalMinutes < 60) return "<1m".replace("<1m", totalMinutes <= 1 ? "<1m" : `${totalMinutes}m`);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}
