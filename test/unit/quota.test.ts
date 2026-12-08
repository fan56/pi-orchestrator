/**
 * Unit tests for the provider quota pure functions (`src/core/quota.ts`):
 * the three parsers' positive and negative shapes, baseURL-first provider
 * identification and its prefix boundaries, the level thresholds, the chip
 * formatting and the reset countdown.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  formatQuota,
  identifyProvider,
  isChinaRoute,
  parseMinimaxRemains,
  parseOpencodeUsage,
  parseQuotaBody,
  parseZaiLimit,
  quotaLevel,
  quotaResetIn,
} from "../../src/core/quota.ts";
import { QuotaService } from "../../src/runtime/quota-service.ts";

describe("identifyProvider", () => {
  test("built-in catalog ids match on separator boundaries", () => {
    assert.equal(identifyProvider("opencode-go", undefined), "opencode");
    assert.equal(identifyProvider("zai", undefined), "zai");
    assert.equal(identifyProvider("zai-coding-cn", undefined), "zai");
    assert.equal(identifyProvider("zai_2", undefined), "zai");
    assert.equal(identifyProvider("minimax", undefined), "minimax");
    assert.equal(identifyProvider("minimax-cn", undefined), "minimax");
    // Bare substrings must not match.
    assert.equal(identifyProvider("zaicn", undefined), undefined);
    assert.equal(identifyProvider("opencodego", undefined), undefined);
    assert.equal(identifyProvider("anthropic", undefined), undefined);
    assert.equal(identifyProvider("", undefined), undefined);
  });

  test("a declared baseURL is authoritative: official hosts only", () => {
    assert.equal(identifyProvider("whatever", "https://api.z.ai/v1"), "zai");
    assert.equal(identifyProvider("whatever", "https://open.bigmodel.cn/api"), "zai");
    assert.equal(identifyProvider("whatever", "https://opencode.ai/inference/go/v1"), "opencode");
    assert.equal(identifyProvider("whatever", "https://www.minimax.io/v1"), "minimax");
    assert.equal(identifyProvider("whatever", "https://minimaxi.com/v1"), "minimax");
    // Subdomain of an official host matches.
    assert.equal(identifyProvider("whatever", "https://api.bigmodel.cn/x"), "zai");
    // Proxy / gateway / localhost: never identified, never queried.
    assert.equal(identifyProvider("zai", "https://my-proxy.example.com/v1"), undefined);
    assert.equal(identifyProvider("zai", "http://localhost:8080/v1"), undefined);
    // An unparsable declaration is a custom endpoint, not a fallback trigger.
    assert.equal(identifyProvider("zai", "::not-a-url::"), undefined);
    // Empty string behaves like "no baseURL".
    assert.equal(identifyProvider("zai", "  "), "zai");
  });
});

describe("isChinaRoute", () => {
  test("hostnames decide; minimaxi.com counts as China", () => {
    assert.equal(isChinaRoute("r", "https://open.bigmodel.cn/x"), true);
    assert.equal(isChinaRoute("r", "https://api.z.ai/x"), false);
    assert.equal(isChinaRoute("r", "https://minimaxi.com/v1"), true);
    assert.equal(isChinaRoute("r", "https://www.minimax.io/v1"), false);
    assert.equal(isChinaRoute("r", "https://other.example.cn/x"), true);
  });

  test("ids decide on -cn/_cn segment boundaries only", () => {
    assert.equal(isChinaRoute("zai-coding-cn", undefined), true);
    assert.equal(isChinaRoute("minimax_cn", undefined), true);
    assert.equal(isChinaRoute("zai", undefined), false);
    // Bare `cn` substring is not a segment.
    assert.equal(isChinaRoute("zaircn", undefined), false);
  });
});

describe("parseOpencodeUsage", () => {
  test("parses rolling/weekly/monthly as percent remaining", () => {
    const parsed = parseOpencodeUsage({
      rolling: { status: "ok", percent: 30, resetsAt: 1_700_000_000 },
      weekly: { percent: 55 },
      monthly: { percent: 80 },
    });
    assert.deepEqual(parsed.windows.map(w => w.key), ["5h", "w", "m"]);
    assert.equal(parsed.windows[0]?.remainingPct, 70);
    assert.equal(parsed.windows[0]?.resetsAt, 1_700_000_000_000);
    assert.equal(parsed.windows[1]?.remainingPct, 45);
    assert.equal(parsed.windows[2]?.remainingPct, 20);
    assert.equal(parsed.error, undefined);
  });

  test("unwraps a usage envelope and rejects out-of-range percents", () => {
    const parsed = parseOpencodeUsage({
      usage: { rolling: { percent: 0.4 }, weekly: { percent: 150 } },
    });
    assert.deepEqual(parsed.windows.map(w => w.key), ["5h"]);
    assert.equal(parsed.windows[0]?.remainingPct, 100);
    // 99.6 used is exactly 0 remaining.
    const exhausted = parseOpencodeUsage({ rolling: { percent: 99.6 } });
    assert.equal(exhausted.windows[0]?.remainingPct, 0);
    assert.equal(parseOpencodeUsage("nope").windows.length, 0);
    assert.equal(parseOpencodeUsage({ rolling: { percent: "x" } }).error, "no usable usage windows");
  });
});

describe("parseZaiLimit", () => {
  test("maps unit/number rows and the TIME_LIMIT monthly row", () => {
    const parsed = parseZaiLimit({
      data: {
        limits: [
          { unit: 3, number: 5, percent: 25, resetTime: "2026-01-01T00:00:00Z" },
          { unit: 6, number: 1, percent: 40 },
          { type: "TIME_LIMIT", percent: 10 },
          { unit: 3, number: 1, percent: 5 }, // 1h quota: must not displace 5h
        ],
      },
    });
    assert.deepEqual(parsed.windows.map(w => w.key), ["5h", "w", "m"]);
    assert.equal(parsed.windows[0]?.remainingPct, 75);
    assert.equal(parsed.windows[0]?.resetsAt, Date.parse("2026-01-01T00:00:00Z"));
    assert.equal(parsed.windows[2]?.remainingPct, 90);
  });

  test("a 1h-only body yields no 5h window and errors", () => {
    const parsed = parseZaiLimit({ limits: [{ unit: 3, number: 1, percent: 5 }] });
    assert.deepEqual(parsed.windows, []);
    assert.match(parsed.error ?? "", /no usable limit rows/);
    assert.equal(parseZaiLimit({ nope: true }).error, "body has no limits array");
  });
});

describe("parseMinimaxRemains", () => {
  test("keeps remaining percent, hides status===3 windows", () => {
    const parsed = parseMinimaxRemains({
      detail: [{
        model_name: "general",
        five_hour_remains_percent: 66.4,
        week_remains_percent: 30,
        month_remains_percent: 90,
        month_status: 3,
      }],
    });
    assert.deepEqual(parsed.windows.map(w => w.key), ["5h", "w"]);
    assert.equal(parsed.windows[0]?.remainingPct, 66);
  });

  test("plan not found errors the whole body", () => {
    assert.equal(parseMinimaxRemains({ message: "plan not found", detail: [] }).error, "plan not found");
    assert.equal(
      parseMinimaxRemains({ base_resp: { status_msg: "Plan Not Found" }, detail: [] }).error,
      "plan not found",
    );
    assert.equal(parseMinimaxRemains({ detail: [] }).error, "no plan row");
  });
});

describe("formatQuota / quotaLevel / quotaResetIn", () => {
  test("formatQuota joins visible windows", () => {
    assert.equal(
      formatQuota([
        { key: "5h", remainingPct: 70 },
        { key: "w", remainingPct: 9 },
        { key: "m", remainingPct: 3 },
      ]),
      "5h 70% | W 9% | M 3%",
    );
    assert.equal(formatQuota([]), "");
  });

  test("quotaLevel thresholds: <10 err, 10-20 warn, >20 ok; worst wins", () => {
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 70 }]), "ok");
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 20.5 }]), "ok");
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 20 }]), "warn");
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 9.9 }]), "err");
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 70 }, { key: "m", remainingPct: 15 }]), "warn");
    assert.equal(quotaLevel([{ key: "5h", remainingPct: 70 }, { key: "m", remainingPct: 9 }]), "err");
  });

  test("quotaResetIn shows the earliest future reset; expired windows never swallow others", () => {
    const now = 1_000_000_000_000;
    assert.equal(quotaResetIn([{ key: "w", remainingPct: 50, resetsAt: now - 5 }, { key: "m", remainingPct: 50, resetsAt: now + 7_200_000 }], now), "2h 0m");
    assert.equal(quotaResetIn([{ key: "w", remainingPct: 50, resetsAt: now + 30_000 }], now), "<1m");
    assert.equal(quotaResetIn([{ key: "w", remainingPct: 50, resetsAt: now - 1000 }], now), "");
    assert.equal(quotaResetIn([], now), "");
  });
});

describe("parseQuotaBody dispatch", () => {
  test("routes by provider", () => {
    assert.equal(parseQuotaBody("opencode", { rolling: { percent: 10 } }).windows.length, 1);
    assert.equal(parseQuotaBody("zai", { limits: [{ unit: 3, number: 5, percent: 10 }] }).windows.length, 1);
    assert.equal(
      parseQuotaBody("minimax", { detail: [{ model_name: "general", five_hour_remains_percent: 10 }] }).windows.length,
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// QuotaService (A3/B4 oldfox regression): cache keys, per-route failures
// ---------------------------------------------------------------------------

describe("QuotaService route consistency", () => {
  // opencode-shaped body (rolling/weekly/monthly); routeKeys use the
  // `opencode-go` provider id so `identifyProvider` + `parseQuotaBody`
  // agree on the opencode parser.
  const USAGE_BODY = { rolling: { status: "ok", percent: 30, resetsAt: 1_700_000_000 } };
  const WINDOWS = 1;
  const FAILURE_WINDOW_MS = 5 * 60_000;

  function serviceWith(
    options: {
      requestedKeys?: string[];
      now?: () => number;
      fetchImpl?: typeof fetch;
    } = {},
  ): QuotaService {
    const registry = {
      find: (_provider: string, modelId: string) => ({ provider: _provider, id: modelId }),
      getApiKeyForProvider: async () => "key",
      getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "key", baseUrl: undefined }),
    };
    const fetchImpl: typeof fetch =
      options.fetchImpl ??
      (async () => new Response(JSON.stringify(USAGE_BODY), { headers: { "content-type": "application/json" } }));
    return new QuotaService({
      enabled: () => true,
      // A3: the route is resolved FROM the routeKey; the spy records keys.
      route: (routeKey: string) => {
        (options.requestedKeys ??= []).push(routeKey);
        const separator = routeKey.indexOf("/");
        if (separator <= 0) return null;
        return {
          registry: registry as never,
          provider: routeKey.slice(0, separator),
          modelId: routeKey.slice(separator + 1),
        };
      },
      fetchImpl,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }

  test("route is resolved from the routeKey, not the call-time live route", async () => {
    const requestedKeys: string[] = [];
    const service = serviceWith({ requestedKeys });
    const reply = await service.quotaFor("opencode-go/usage-model");
    assert.equal(reply.windows.length, WINDOWS);
    assert.deepEqual(requestedKeys, ["opencode-go/usage-model"], "deps.route must receive the cached key verbatim");
  });

  test("different routeKeys cache independently (no cross-role pollution)", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify(USAGE_BODY), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const service = serviceWith({ fetchImpl });
    const plannerReply = await service.quotaFor("opencode-go/planner-model");
    const executorReply = await service.quotaFor("opencode-go/executor-model");
    assert.equal(plannerReply.windows.length, WINDOWS);
    assert.equal(executorReply.windows.length, WINDOWS);
    assert.equal(calls, 2, "each route key fetches its own endpoint");
    // Both keys are now cached: repeat reads perform zero fetches.
    await service.quotaFor("opencode-go/planner-model");
    await service.quotaFor("opencode-go/executor-model");
    assert.equal(calls, 2);
  });

  test("a failed fetch silences only its own routeKey bucket", async () => {
    let clock = 1_000_000;
    let fail = true;
    const fetchImpl = (async () =>
      new Response(fail ? "{}" : JSON.stringify(USAGE_BODY), {
        status: fail ? 500 : 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const service = serviceWith({ fetchImpl, now: () => clock });
    await service.quotaFor("opencode-go/broken");
    assert.deepEqual(
      (await service.quotaFor("opencode-go/broken")).windows,
      [],
      "the failed route is silenced within its failure window",
    );
    // The OTHER route is not silenced by that bucket: it still attempts (and
    // currently fails, since the endpoint is down) on its own.
    assert.deepEqual(
      (await service.quotaFor("opencode-go/healthy")).windows,
      [],
      "the healthy route's first attempt goes out even while the broken route backs off",
    );
    // The endpoint recovers: the healthy route succeeds, the broken route
    // stays silenced until ITS OWN failure window expires.
    fail = false;
    clock += FAILURE_WINDOW_MS + 1;
    const healthy = await service.quotaFor("opencode-go/healthy");
    assert.equal(healthy.windows.length, WINDOWS, "the healthy route must not inherit the broken route's backoff");
    // Advancing past the broken route's own window lets it recover too.
    const broken = await service.quotaFor("opencode-go/broken");
    assert.equal(broken.windows.length, WINDOWS, "the broken route recovers after its own window expires");
  });
});
