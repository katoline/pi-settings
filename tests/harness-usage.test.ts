import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatSubagentDetail, subagentCosts } from "../agent/extensions/harness/usage/children.ts";
import {
  formatAnthropicDetail,
  formatAnthropicStatus,
  formatCodexStatus,
  formatGoStatus,
  formatUsd,
  parseCodexUsage,
  parseOpenCodeGoUsage,
  sumProviderCost,
  sumSubagentUsageCost,
} from "../agent/extensions/harness/usage/parse.ts";
import { registerUsage } from "../agent/extensions/harness/usage/register.ts";
import { runtime } from "./harness-helpers.ts";

const msg = (provider: string, total?: number) => ({
  type: "message",
  message: { role: "assistant", provider, usage: total === undefined ? {} : { cost: { total } } },
});

test("sumProviderCost は空なら 0", () => {
  assert.equal(sumProviderCost([]), 0);
});

test("sumProviderCost は Anthropic 以外を除外し usage エントリも含める", () => {
  const entries = [
    msg("anthropic", 0.1),
    msg("openai-codex", 5),
    {
      type: "message",
      message: { role: "user", provider: "anthropic", usage: { cost: { total: 9 } } },
    },
    { type: "usage", provider: "anthropic", usage: { cost: { total: 0.05 } } },
    { type: "usage", provider: "openai", usage: { cost: { total: 7 } } },
  ];
  assert.ok(Math.abs(sumProviderCost(entries) - 0.15) < 1e-9);
});

test("sumProviderCost は cost が無い・不正なエントリを 0 とみなす", () => {
  assert.equal(
    sumProviderCost([
      msg("anthropic"),
      msg("anthropic", Number.NaN),
      null,
      "x",
      { type: "message" },
    ]),
    0,
  );
});

test("formatUsd は小数 2 桁に丸める", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.424), "$0.42");
  assert.equal(formatUsd(0.426), "$0.43");
  assert.equal(formatUsd(12.3), "$12.30");
  assert.equal(formatUsd(Number.NaN), "$0.00");
});

test("sumSubagentUsageCost は、kind が subagent の usage エントリだけを対象のプロバイダーで合計する", () => {
  assert.equal(sumSubagentUsageCost([]), 0);
  const entries = [
    { type: "usage", kind: "subagent", provider: "anthropic", usage: { cost: { total: 0.25 } } },
    // キャッシュウォームの usage エントリは、サブエージェントの分ではない
    { type: "usage", kind: "cache_warm", provider: "anthropic", usage: { cost: { total: 0.5 } } },
    { type: "usage", kind: "subagent", provider: "opencode-go", usage: { cost: { total: 3 } } },
    { type: "usage", kind: "subagent", provider: "anthropic", usage: { cost: { total: 0.05 } } },
    msg("anthropic", 9),
    null,
  ];
  assert.ok(Math.abs(sumSubagentUsageCost(entries) - 0.3) < 1e-9);
});

test("Anthropic の表示文言", () => {
  assert.equal(formatAnthropicStatus(0.42), "Anthropic $0.42");
  assert.ok(formatAnthropicDetail(0).startsWith("Anthropic API: このセッション $0.00"));
  assert.ok(!formatAnthropicDetail(0.5).includes("うちサブエージェント"));
  assert.ok(
    formatAnthropicDetail(0.5, 0.2).startsWith(
      "Anthropic API: このセッション $0.50（うちサブエージェント $0.20。",
    ),
  );
});

test("parses Codex 5-hour and weekly windows without assuming order", () => {
  const windows = parseCodexUsage(
    {
      rate_limit: {
        allowed: true,
        primary_window: { used_percent: 9, limit_window_seconds: 604_800, reset_at: 1_700_000_000 },
        secondary_window: {
          used_percent: 41,
          limit_window_seconds: 18_000,
          reset_after_seconds: 120,
        },
      },
    },
    1_600_000_000_000,
  );
  assert.deepEqual(
    windows?.map((window) => window.id),
    ["7d", "5h"],
  );
  assert.equal(windows?.[1]?.usedPercent, 41);
  assert.equal(formatCodexStatus(windows ?? []), "Codex 5h:41% · 7d:9%");
});

test("shows a non-weekly Codex window when 5h and weekly are absent", () => {
  const windows = parseCodexUsage({
    rate_limit: {
      primary_window: { used_percent: 0, limit_window_seconds: 2_592_000, reset_at: 1_797_703_054 },
      secondary_window: null,
    },
  });
  assert.equal(windows?.[0]?.id, "30d");
  assert.equal(formatCodexStatus(windows ?? []), "Codex 30d:0%");
});

test("parses OpenCode Go used percentages", () => {
  const windows = parseOpenCodeGoUsage({
    usage: {
      rolling: { status: "ok", percent: 42, resetsAt: "2026-11-19T22:52:17.000Z" },
      weekly: { status: "ok", percent: 17, resetsAt: "2026-11-23T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 91, resetsAt: "2026-11-20T05:32:10.000Z" },
    },
  });
  assert.equal(formatGoStatus(windows ?? []), "OpenCode 5h:42% · 7d:17% · 30d:100%!");
});

test("marks only the exhausted Codex window as limited", () => {
  const windows = parseCodexUsage({
    rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1_700_000_000 },
      secondary_window: {
        used_percent: 100,
        limit_window_seconds: 604_800,
        reset_at: 1_700_000_000,
      },
    },
  });
  assert.equal(formatCodexStatus(windows ?? []), "Codex 5h:20% · 7d:100%!");
});

test("marks every Codex window as limited when blocked with no exhausted window", () => {
  const windows = parseCodexUsage({
    rate_limit: {
      limit_reached: true,
      primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1_700_000_000 },
      secondary_window: {
        used_percent: 30,
        limit_window_seconds: 604_800,
        reset_at: 1_700_000_000,
      },
    },
  });
  assert.equal(formatCodexStatus(windows ?? []), "Codex 5h:20%! · 7d:30%!");
});

const child = (model: string, cost: number) => ({
  model,
  usage: { turns: 1, input: 1, output: 1, cost },
});
const toolResult = (toolName: string, details: unknown) => ({
  type: "message",
  message: { role: "toolResult", toolName, details },
});

test("subagentCosts: プロバイダーごとに集計する（subagent と harness_review の children、details 無しは数えない）", () => {
  const entries = [
    toolResult("subagent", [child("anthropic/haiku", 0.25), child("opencode-go/flash", 0.5)]),
    toolResult("harness_review", { verdict: {}, children: [child("anthropic/sonnet", 0.25)] }),
    toolResult("subagent", undefined),
    toolResult("harness_review", { verdict: {} }),
    toolResult("bash", [child("anthropic/x", 9)]),
    {
      type: "message",
      message: { role: "assistant", provider: "anthropic", usage: { cost: { total: 9 } } },
    },
    toolResult("subagent", [{ model: "broken", usage: { cost: Number.NaN } }]),
  ];
  const t = subagentCosts(entries);
  assert.equal(t.count, 4);
  assert.equal(t.cost, 1);
  assert.deepEqual(t.byProvider, {
    anthropic: { count: 2, cost: 0.5 },
    "opencode-go": { count: 1, cost: 0.5 },
    unknown: { count: 1, cost: 0 },
  });
});

test("subagentCosts: 捨てた分岐のエントリも、渡されたエントリは全部数える。空なら 0", () => {
  assert.deepEqual(subagentCosts([]), { count: 0, cost: 0, byProvider: {} });
  const t = subagentCosts([toolResult("subagent", [child("openai-codex/gpt", 0.1)])]);
  assert.equal(t.byProvider["openai-codex"]?.cost, 0.1);
});

test("formatSubagentDetail: 件数・内訳・見積もりの注記を出す", () => {
  const line = formatSubagentDetail(
    subagentCosts([
      toolResult("subagent", [child("anthropic/a", 0.3), child("opencode-go/b", 0.12)]),
    ]),
  );
  assert.equal(
    line,
    "サブエージェント: $0.42（2 件、内訳: anthropic $0.30 / opencode-go $0.12。OpenCode Go・Codex はサブスクのため、額は pi の見積もり）",
  );
  assert.ok(formatSubagentDetail(subagentCosts([])).startsWith("サブエージェント: $0.00（0 件。"));
});

test("registerUsage: サブエージェントでは何も登録しない。メインではフックとコマンドを登録する", () => {
  const events: string[] = [];
  const commands: string[] = [];
  const pi = {
    on: (name: string) => events.push(name),
    registerCommand: (name: string) => commands.push(name),
  };
  registerUsage(pi as never, runtime({ isSubagent: true }));
  assert.deepEqual([events, commands], [[], []]);
  registerUsage(pi as never, runtime());
  assert.ok(events.includes("turn_end") && commands.includes("usage"));
});

// ---- registerUsage のフックとコマンド（偽の pi・ctx。Codex・Go の取得は差し替え、外部 API は呼ばない） ----

type UsageHandler = (event: unknown, ctx: unknown) => unknown;

function setupUsage() {
  const handlers = new Map<string, UsageHandler>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    on: (name: string, fn: UsageHandler) => handlers.set(name, fn),
    registerCommand: (
      name: string,
      cmd: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => commands.set(name, cmd.handler),
  };
  const fetched: string[] = [];
  registerUsage(pi as never, runtime(), {
    loadCodex: async () => {
      fetched.push("codex");
      return { kind: "missing", message: "no codex" };
    },
    loadGo: async () => {
      fetched.push("go");
      return { kind: "missing", message: "no go" };
    },
  });
  return { handlers, commands, fetched };
}

// 親の Anthropic $0.10（メッセージ）と子の Anthropic $0.25（pi.appendUsage の usage エントリ）、
// 子は anthropic $0.25・opencode-go $0.50（details）
const usageEntry = (provider: string, total: number) => ({
  type: "usage",
  kind: "subagent",
  provider,
  model: "m",
  usage: { cost: { total } },
});
const parentEntries = [msg("anthropic", 0.1), msg("opencode-go", 3)];
const childResults = [child("anthropic/haiku", 0.25), child("opencode-go/flash", 0.5)];
const usageEntries = [
  ...parentEntries,
  toolResult("subagent", childResults),
  usageEntry("anthropic", 0.25),
];

function usageCtx(provider: string | undefined, entries: unknown[] = usageEntries) {
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];
  const ctx = {
    hasUI: true,
    model: provider ? { provider, id: "m" } : undefined,
    sessionManager: { getEntries: () => entries },
    ui: {
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      notify: (m: string) => notices.push(m),
    },
  };
  return { ctx, statuses, notices };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("registerUsage: フッターの Anthropic の額は usage エントリから数え、今のモデルに関係なく出す", async () => {
  const { handlers, fetched } = setupUsage();
  const anthropic = usageCtx("anthropic");
  try {
    handlers.get("session_start")?.({ reason: "startup" }, anthropic.ctx);
    await tick();
    handlers.get("turn_end")?.({}, anthropic.ctx);
    assert.deepEqual(fetched.sort(), ["codex", "go"]);
    assert.equal(anthropic.statuses.at(-1), "Codex ! │ OpenCode ! │ Anthropic $0.35");

    // メインが Anthropic でなくても、Anthropic の子を使っていれば額を出す
    const codex = usageCtx("openai-codex");
    handlers.get("model_select")?.({}, codex.ctx);
    assert.equal(codex.statuses.at(-1), "Codex ! │ OpenCode ! │ Anthropic $0.35");

    const none = usageCtx(undefined);
    handlers.get("turn_end")?.({}, none.ctx);
    assert.equal(none.statuses.at(-1), "Codex ! │ OpenCode ! │ Anthropic $0.35");
  } finally {
    // setInterval を止める
    handlers.get("session_shutdown")?.({}, anthropic.ctx);
  }
});

test("registerUsage: 子の費用が details にだけある（usage エントリが無い）セッションでは、Anthropic の額に入れない", async () => {
  const { handlers } = setupUsage();
  // 過去のセッション（ハーネスが appendUsage を呼ぶ前）は、子の費用が details にしかない。
  // details からも足すと、usage エントリと二重になるので、Anthropic の額は親のメッセージだけを数える
  const s = usageCtx("anthropic", [...parentEntries, toolResult("subagent", childResults)]);
  try {
    handlers.get("session_start")?.({ reason: "startup" }, s.ctx);
    await tick();
    handlers.get("turn_end")?.({}, s.ctx);
    assert.equal(s.statuses.at(-1), "Codex ! │ OpenCode ! │ Anthropic $0.10");
  } finally {
    handlers.get("session_shutdown")?.({}, s.ctx);
  }
});

test("registerUsage: 2 回目の session_start のあとは、タイマーが新しい ctx で refresh・render する", async () => {
  const originalSetInterval = globalThis.setInterval;
  const originalDateNow = Date.now;
  let timerCallback: (() => void) | undefined;
  globalThis.setInterval = ((fn: () => void) => {
    timerCallback = fn;
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const { handlers } = setupUsage();
  const first = usageCtx("anthropic", [msg("anthropic", 5)]);
  const second = usageCtx("anthropic", [msg("opencode-go", 1)]);
  try {
    handlers.get("session_start")?.({ reason: "startup" }, first.ctx);
    await tick();
    await tick();
    handlers.get("session_start")?.({ reason: "clear" }, second.ctx);
    await tick();
    await tick();
    await tick();
    assert.ok(timerCallback, "setInterval が張られるはず");
    first.statuses.length = 0;
    second.statuses.length = 0;
    // 前回の取得から間隔を過ぎた時刻にして、タイマーのコールバックを呼ぶ
    Date.now = () => originalDateNow() + 120_000;
    timerCallback();
    await tick();
    await tick();
    // 古い ctx ではなく、今の ctx で描画される。古いセッションの Anthropic の額は出ない
    assert.deepEqual(first.statuses, []);
    assert.ok(second.statuses.length > 0);
    assert.ok(second.statuses.every((status) => status === "Codex ! │ OpenCode !"));
  } finally {
    Date.now = originalDateNow;
    globalThis.setInterval = originalSetInterval;
    handlers.get("session_shutdown")?.({}, second.ctx);
  }
});

test("registerUsage: セッションに Anthropic の使用が無ければ、フッターに Anthropic の行を出さない", async () => {
  const { handlers } = setupUsage();
  const go = usageCtx("opencode-go", [
    msg("opencode-go", 3),
    toolResult("subagent", [child("opencode-go/flash", 0.5)]),
  ]);
  try {
    handlers.get("session_start")?.({ reason: "startup" }, go.ctx);
    await tick();
    handlers.get("turn_end")?.({}, go.ctx);
    assert.equal(go.statuses.at(-1), "Codex ! │ OpenCode !");
  } finally {
    handlers.get("session_shutdown")?.({}, go.ctx);
  }
});

test("registerUsage: /usage の過去のセッション（usage エントリが無い）は、子の分を「うちサブエージェント」に出さない", async () => {
  const { commands } = setupUsage();
  // appendUsage の記録が無く、子の費用が details にだけあるセッション。全体の額は親のメッセージだけ
  const { ctx, notices } = usageCtx("openai-codex", [
    ...parentEntries,
    toolResult("subagent", childResults),
  ]);
  await commands.get("usage")?.("", ctx);
  const lines = notices[0]?.split("\n") ?? [];
  assert.ok(lines[3]?.startsWith("Anthropic API: このセッション $0.10"), String(lines[3]));
  assert.ok(!lines[3]?.includes("うちサブエージェント"), String(lines[3]));
  // サブエージェントの行は、details から出る
  assert.ok(lines[4]?.startsWith("サブエージェント: $0.75（2 件"), String(lines[4]));
});

test("registerUsage: Go の認証は rt.agentDir の auth.json を読む", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-usage-"));
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({ "opencode-go": { key: "from-agent-dir" } }),
  );
  const handlers = new Map<string, UsageHandler>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    on: (name: string, fn: UsageHandler) => handlers.set(name, fn),
    registerCommand: (
      name: string,
      cmd: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => commands.set(name, cmd.handler),
  };
  registerUsage(pi as never, runtime({ agentDir: dir }), {
    loadCodex: async () => ({ kind: "ready", data: [] }),
  });
  const { ctx, notices } = usageCtx("opencode-go");
  (ctx as { modelRegistry?: unknown }).modelRegistry = {
    getProviderAuth: async () => undefined,
  };
  const prevKey = process.env.OPENCODE_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  const prevFetch = globalThis.fetch;
  let authorization: string | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    authorization = headers?.Authorization;
    return new Response(
      JSON.stringify({
        usage: {
          rolling: { status: "ok", percent: 42, resetsAt: "2026-11-19T22:52:17.000Z" },
          weekly: { status: "ok", percent: 17, resetsAt: "2026-11-23T00:00:00.000Z" },
          monthly: { status: "ok", percent: 5, resetsAt: "2026-11-20T05:32:10.000Z" },
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    await commands.get("usage")?.("", ctx);
    assert.equal(authorization, "Bearer from-agent-dir");
    assert.ok(notices[0]?.includes("OpenCode: 5h 42% used"), notices[0]);
    assert.ok(notices[0]?.includes("7d 17% used"), notices[0]);
    assert.ok(notices[0]?.includes("30d 5% used"), notices[0]);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registerUsage: /usage は Anthropic の行（子の分の注記つき）とサブエージェントの行を出す", async () => {
  const { commands } = setupUsage();
  const { ctx, notices } = usageCtx("openai-codex");
  await commands.get("usage")?.("", ctx);
  assert.equal(notices.length, 1);
  const lines = notices[0]?.split("\n") ?? [];
  assert.deepEqual(lines.slice(0, 3), ["Usage", "Codex: no codex", "OpenCode: no go"]);
  assert.ok(
    lines[3]?.startsWith("Anthropic API: このセッション $0.35（うちサブエージェント $0.25。"),
    String(lines[3]),
  );
  assert.ok(
    lines[4]?.startsWith(
      "サブエージェント: $0.75（2 件、内訳: opencode-go $0.50 / anthropic $0.25。",
    ),
    String(lines[4]),
  );
});
