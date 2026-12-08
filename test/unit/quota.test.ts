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
