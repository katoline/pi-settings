import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CutEntry,
  chooseCutIndex,
  extractFileOps,
  reachesThreshold,
  registerAutoCompaction,
} from "../agent/extensions/harness/compaction/auto.ts";
import {
  computeFileLists,
  formatFileLists,
  withPreviousFileLists,
} from "../agent/extensions/harness/compaction/files.ts";
import {
  buildStateBlock,
  buildSummaryPrompt,
  RETENTION_ITEMS,
  STATE_END_MARKER,
  STATE_HEADING,
  SUMMARY_SYSTEM_PROMPT,
  stripAppendedBlocks,
} from "../agent/extensions/harness/compaction/prompt.ts";
import { registerCompaction } from "../agent/extensions/harness/compaction/register.ts";
import {
  addDecision,
  proposePlan,
  recordPr,
  recordReview,
  recordVerification,
} from "../agent/extensions/harness/flow/plan.ts";
import type { Runtime } from "../agent/extensions/harness/lib/runtime.ts";
import { config, runtime } from "./harness-helpers.ts";

test("要約のプロンプト: 残す 5 項目を、この順に、日本語で指定する", () => {
  const prompt = buildSummaryPrompt("会話の本文", "前回の要約");
  let last = -1;
  for (const item of RETENTION_ITEMS) {
    const i = prompt.indexOf(item);
    assert.ok(i > last, item);
    last = i;
  }
  assert.equal(RETENTION_ITEMS.length, 5);
  assert.ok(
    prompt.includes("会話の本文") &&
      prompt.includes("前回の要約") &&
      prompt.includes("<conversation>"),
  );
  assert.ok(!buildSummaryPrompt("x").includes("前回までの要約"));
});

test("要約のプロンプト: 会話を先に、前回の要約、指示の順に置き、追加の指示は最後に入れる", () => {
  const prompt = buildSummaryPrompt("会話の本文", "前回の要約", "  テストの結果を重視  ");
  const order = [
    "<conversation>",
    "会話の本文",
    "</conversation>",
    "<previous-summary>",
    "前回の要約",
    "</previous-summary>",
    RETENTION_ITEMS[0],
    "追加の指示(特に重視すること): テストの結果を重視",
  ];
  let last = -1;
  for (const s of order) {
    const i = prompt.indexOf(s);
    assert.ok(i > last, s);
    last = i;
  }
  assert.ok(prompt.startsWith("<conversation>\n会話の本文\n</conversation>"));
  assert.ok(prompt.endsWith("追加の指示(特に重視すること): テストの結果を重視"));
  for (const none of [undefined, "", "   "]) {
    const p = buildSummaryPrompt("x", undefined, none);
    assert.ok(!p.includes("追加の指示") && !p.includes("<previous-summary>"));
  }
});

test("要約の役割: 会話を続けず、要約だけを書かせる", () => {
  assert.ok(SUMMARY_SYSTEM_PROMPT.includes("会話を続けないこと"));
  assert.ok(SUMMARY_SYSTEM_PROMPT.includes("要約だけを出力すること"));
});

test("前回の要約から、ハーネスの記録とファイルの一覧を切り取る", () => {
  const state = buildStateBlock({
    plan: undefined,
    subagentModel: "m",
    subagentSpawns: 1,
    childCost: 0,
  });
  const files = formatFileLists({ readFiles: ["a.ts"], modifiedFiles: ["b.ts"] });
  assert.equal(stripAppendedBlocks(`## 要約\n本文\n\n${state}${files}`), "## 要約\n本文");
  // pi の標準の要約(記録なし・一覧だけ)
  assert.equal(stripAppendedBlocks(`## Goal\nx${files}`), "## Goal\nx");
  // 見出しが行の途中にあるだけなら切らない。行頭の最後の出現から切る
  assert.equal(
    stripAppendedBlocks(`本文で ${STATE_HEADING} に触れた\n\n${state}`),
    `本文で ${STATE_HEADING} に触れた`,
  );
  assert.equal(stripAppendedBlocks(`${state}${files}`), "");
  assert.equal(stripAppendedBlocks("記録のない要約"), "記録のない要約");
  // 記録は終わりの目印で閉じる
  assert.ok(state.endsWith(`\n\n${STATE_END_MARKER}`));
  // 記録の後ろに別の節が続いても、見出しから目印までだけを切り取る
  assert.equal(
    stripAppendedBlocks(`## 要約\n本文\n\n${state}\n\n## 後ろの節\n残す${files}`),
    "## 要約\n本文\n\n## 後ろの節\n残す",
  );
  // 目印が無い(書き写し漏れ)ときは、行頭の見出しの最後の出現から末尾までを切り取る
  const noMarker = state.replace(STATE_END_MARKER, "").trimEnd();
  assert.equal(stripAppendedBlocks(`本文\n\n${noMarker}\n\n## 後ろ`), "本文");
  assert.equal(stripAppendedBlocks(undefined), undefined);
});

test("ファイルの一覧: pi の標準の要約と同じく、変更したものは読んだ一覧から除き、昇順にする", () => {
  const lists = computeFileLists({
    read: new Set(["z.ts", "a.ts", "b.ts"]),
    written: new Set(["c.ts"]),
    edited: new Set(["b.ts"]),
  });
  assert.deepEqual(lists, { readFiles: ["a.ts", "z.ts"], modifiedFiles: ["b.ts", "c.ts"] });
  assert.equal(
    formatFileLists(lists),
    "\n\n<read-files>\na.ts\nz.ts\n</read-files>\n\n<modified-files>\nb.ts\nc.ts\n</modified-files>",
  );
  assert.equal(
    formatFileLists({ readFiles: [], modifiedFiles: ["x"] }),
    "\n\n<modified-files>\nx\n</modified-files>",
  );
  assert.equal(formatFileLists({ readFiles: [], modifiedFiles: [] }), "");
});

test("ファイルの一覧: 枝のすべての compaction エントリの details を足し合わせる", () => {
  const ops = { read: new Set(["new.ts"]), written: new Set<string>(), edited: new Set(["e.ts"]) };
  // 拡張の要約 → pi の標準の要約(拡張の一覧を持たない) → 拡張の要約、の順
  const entries = [
    {
      type: "compaction",
      fromHook: true,
      details: { readFiles: ["first.ts"], modifiedFiles: ["first-mod.ts"] },
    },
    { type: "message" },
    { type: "compaction", details: { readFiles: ["std.ts"], modifiedFiles: ["std-mod.ts"] } },
    { type: "message" },
    {
      type: "compaction",
      fromHook: true,
      details: { readFiles: ["r.ts", 1], modifiedFiles: ["m.ts"] },
    },
    { type: "message" },
  ];
  assert.deepEqual(computeFileLists(withPreviousFileLists(ops, entries)), {
    readFiles: ["first.ts", "new.ts", "r.ts", "std.ts"],
    modifiedFiles: ["e.ts", "first-mod.ts", "m.ts", "std-mod.ts"],
  });
  // details が無い・形が違う前回は何も足さない(元の fileOps は変えない)
  const none = withPreviousFileLists(ops, [{ type: "compaction" }, null]);
  assert.deepEqual(computeFileLists(none), { readFiles: ["new.ts"], modifiedFiles: ["e.ts"] });
  assert.deepEqual([...ops.read], ["new.ts"]);
});

test("確定した状態: 計画・検証・レビュー・PR・判断・サブエージェントをそのまま載せる", () => {
  const r = proposePlan("目的", [{ id: "a", title: "実装", acceptance: "テスト" }], 0);
  assert.ok(r.ok);
  let plan = { ...r.value, confirmed: true };
  plan = recordVerification(plan, {
    command: "npm test",
    ok: true,
    fingerprint: "f",
    summary: "成功",
  });
  plan = recordReview(plan, { approved: false, fingerprint: "f", summary: "src/a.ts:3 バグ" });
  plan = recordPr(plan, { number: 9, url: "https://x/9", title: "feat: a", merged: false });
  plan = addDecision(plan, "既定の branch 名にした");
  const block = buildStateBlock({
    plan,
    subagentModel: "opencode-go/deepseek-v4.1-flash",
    subagentSpawns: 3,
    childCost: 0.12,
  });
  for (const s of [
    "ハーネスの記録",
    "目的: 目的",
    "成功 — `npm test`",
    "却下 — src/a.ts:3 バグ",
    "#9 feat: a — 未マージ",
    "既定の branch 名にした",
    "deepseek-v4.1-flash / 起動した数: 3 / 費用: $0.1200",
  ]) {
    assert.ok(block.includes(s), s);
  }
});

test("確定した状態: 判定なし・中断のラベルと、完了した項目の根拠を載せる", () => {
  const r = proposePlan(
    "目的",
    [
      { id: "a", title: "実装", acceptance: "テスト" },
      { id: "b", title: "調査", acceptance: "メモ", kind: "task" },
    ],
    0,
  );
  assert.ok(r.ok);
  let plan = { ...r.value, confirmed: true };
  plan = recordVerification(plan, {
    command: "npm test",
    ok: false,
    aborted: true,
    fingerprint: "f",
    summary: "中断",
  });
  plan = recordReview(plan, {
    approved: false,
    undetermined: true,
    fingerprint: "f",
    summary: "マーカーなし",
  });
  plan = {
    ...plan,
    items: plan.items.map((i) =>
      i.id === "b" ? { ...i, status: "done" as const, evidence: "README.md:5" } : i,
    ),
  };
  const block = buildStateBlock({
    plan,
    subagentModel: "m",
    subagentSpawns: 0,
    childCost: 0,
  });
  assert.ok(block.includes("中断 — `npm test`"));
  assert.ok(block.includes("判定なし — マーカーなし"));
  assert.ok(block.includes("- 根拠(b): README.md:5"));
  assert.ok(!block.includes("根拠(a)"), "完了していない項目の根拠は出さない");
});

test("確定した計画がなければ、その旨を書く", () => {
  const block = buildStateBlock({
    plan: undefined,
    subagentModel: "m",
    subagentSpawns: 0,
    childCost: 0,
  });
  assert.ok(block.includes("確定した計画はありません"));
});

// ---- session_before_compact のハンドラ（偽の pi・ctx） ----

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

interface SetupOpts {
  /** pi.getSettings() が返す設定（keepRecentTokens など） */
  settings?: unknown;
}

function setup(over: Partial<Runtime> = {}, o: SetupOpts = {}) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    getSettings: () => o.settings ?? {},
  };
  const rt = runtime(over);
  registerCompaction(pi as never, rt);
  return { handlers, rt };
}

interface CtxOpts {
  model?: { provider: string; id: string; contextWindow?: number; maxTokens?: number } | undefined;
  found?: Record<string, { provider: string; id: string }>;
  authOk?: boolean;
  response?: unknown;
  throws?: Error;
  /** ctx.getContextUsage() の戻り値（既定は 60%。50% の閾値以上） */
  usage?: { tokens: number | null; contextWindow: number; percent: number | null };
  /** sessionManager.getEntry が返す（保存済みの）エントリの id。既定はすべて保存済み */
  persisted?: (id: string) => boolean;
  /** sessionManager.getBranch() の戻り値 */
  branch?: unknown[];
  /** streamSimple の応答を、signal が中断されるまで待つ（時間切れの再現） */
  waitForAbort?: boolean;
}

function fakeCtx(o: CtxOpts = {}) {
  const calls: {
    complete: Array<{
      model: unknown;
      prompt: string;
      systemPrompt?: string;
      options: Record<string, unknown>;
    }>;
    notices: string[];
    /** 出力の上限を文脈の窓に合わせて削らない modelRegistry.complete を呼んだ回数(0 であるべき) */
    unclamped: number;
  } = {
    complete: [],
    notices: [],
    unclamped: 0,
  };
  const ctx = {
    model:
      "model" in o
        ? o.model
        : { provider: "anthropic", id: "current", contextWindow: 200000, maxTokens: 32000 },
    modelRegistry: {
      find: (p: string, id: string) => o.found?.[`${p}/${id}`],
      getApiKeyAndHeaders: async () => (o.authOk === false ? { ok: false } : { ok: true }),
      complete: async () => {
        calls.unclamped += 1;
        throw new Error("complete は使わない");
      },
      // pi の streamSimple と同じく、結果は result() で受け取る
      streamSimple: (
        model: unknown,
        context: { systemPrompt?: string; messages: Array<{ content: Array<{ text: string }> }> },
        options: Record<string, unknown>,
      ) => {
        calls.complete.push({
          model,
          prompt: context.messages[0]?.content[0]?.text ?? "",
          systemPrompt: context.systemPrompt,
          options,
        });
        return {
          result: async () => {
            if (o.waitForAbort) {
              const signal = options.signal as AbortSignal | undefined;
              await new Promise<never>((_, reject) => {
                // AbortSignal.timeout のタイマーは unref されるので、待っている間は ref 付きで起こす
                const timer = setTimeout(
                  () => reject(new Error("signal が中断されませんでした")),
                  1000,
                );
                const abort = (reason: unknown) => {
                  clearTimeout(timer);
                  reject(reason);
                };
                if (signal?.aborted) abort(signal.reason);
                else signal?.addEventListener("abort", () => abort(signal.reason), { once: true });
              });
            }
            if (o.throws) throw o.throws;
            return (
              o.response ?? {
                stopReason: "stop",
                content: [{ type: "text", text: "日本語の要約" }],
                usage: { cost: { total: 0.01 } },
              }
            );
          },
        };
      },
    },
    ui: { notify: (m: string, _type?: string) => calls.notices.push(m) },
    getContextUsage: () => o.usage ?? { tokens: 120000, contextWindow: 200000, percent: 60 },
    sessionManager: {
      getEntry: (id: string) => ((o.persisted ?? (() => true))(id) ? { id } : undefined),
      getBranch: () => o.branch ?? [],
    },
  };
  return { ctx, calls };
}

const usedModelId = (calls: { complete: Array<{ model: unknown }> }): string | undefined =>
  (calls.complete[0]?.model as { id?: string } | undefined)?.id;

interface EventOpts {
  aborted?: boolean;
  previousSummary?: string;
  customInstructions?: string;
  fileOps?: { read: Set<string>; written: Set<string>; edited: Set<string> };
  branchEntries?: unknown[];
}

const event = (o: EventOpts | boolean = {}) => {
  const opts = typeof o === "boolean" ? { aborted: o } : o;
  return {
    preparation: {
      messagesToSummarize: [{ role: "user", content: "やって", timestamp: 1 }],
      turnPrefixMessages: [],
      previousSummary: opts.previousSummary,
      firstKeptEntryId: "e9",
      tokensBefore: 1234,
      fileOps: opts.fileOps ?? { read: new Set(), written: new Set(), edited: new Set() },
    },
    branchEntries: opts.branchEntries ?? [],
    customInstructions: opts.customInstructions,
    signal: opts.aborted ? AbortSignal.abort() : new AbortController().signal,
  };
};

test("ハンドラ: 今のモデルで要約し、末尾にハーネスの記録を付け、usage を返す", async () => {
  const { handlers } = setup({ subagentSpawns: 2, childCost: 0.5 });
  const { ctx, calls } = fakeCtx();
  const r = (await handlers.get("session_before_compact")?.(event(), ctx)) as {
    compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; usage: unknown };
  };
  assert.equal(usedModelId(calls), "current");
  assert.ok(calls.complete[0]?.prompt.includes("<conversation>"));
  assert.ok(r.compaction.summary.startsWith("日本語の要約"));
  assert.ok(r.compaction.summary.includes("ハーネスの記録"));
  assert.ok(r.compaction.summary.includes("起動した数: 2"));
  assert.equal(r.compaction.firstKeptEntryId, "e9");
  assert.equal(r.compaction.tokensBefore, 1234);
  assert.deepEqual(r.compaction.usage, { cost: { total: 0.01 } });
  assert.equal(calls.complete[0]?.systemPrompt, SUMMARY_SYSTEM_PROMPT);
  assert.equal(calls.unclamped, 0);
});

test("ハンドラ: /compact の追加の指示をプロンプトに入れる", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx();
  await handlers.get("session_before_compact")?.(
    event({ customInstructions: "PR の状態を重視" }),
    ctx,
  );
  assert.ok(calls.complete[0]?.prompt.endsWith("追加の指示(特に重視すること): PR の状態を重視"));
});

test("ハンドラ: ファイルの一覧を末尾に付け、details に返す。前回の拡張の要約の一覧も引き継ぐ", async () => {
  const { handlers } = setup();
  const { ctx } = fakeCtx();
  const r = (await handlers.get("session_before_compact")?.(
    event({
      fileOps: {
        read: new Set(["a.ts", "b.ts"]),
        written: new Set(["c.ts"]),
        edited: new Set(["b.ts"]),
      },
      branchEntries: [
        {
          type: "compaction",
          fromHook: true,
          details: { readFiles: ["old.ts"], modifiedFiles: ["d.ts"] },
        },
      ],
    }),
    ctx,
  )) as { compaction: { summary: string; details: unknown } };
  assert.deepEqual(r.compaction.details, {
    readFiles: ["a.ts", "old.ts"],
    modifiedFiles: ["b.ts", "c.ts", "d.ts"],
  });
  assert.ok(
    r.compaction.summary.endsWith(
      "起動した数: 0 / 費用: $0.0000\n\n<!-- /harness-state -->\n\n<read-files>\na.ts\nold.ts\n</read-files>\n\n<modified-files>\nb.ts\nc.ts\nd.ts\n</modified-files>",
    ),
  );
});

test("ハンドラ: 前回の要約から、古い記録とファイルの一覧を切り取ってモデルに渡す", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx();
  const oldState = buildStateBlock({
    plan: undefined,
    subagentModel: "old-model",
    subagentSpawns: 9,
    childCost: 1,
  });
  await handlers.get("session_before_compact")?.(
    event({
      previousSummary: `前回の本文\n\n${oldState}\n\n<read-files>\nold.ts\n</read-files>`,
    }),
    ctx,
  );
  const prompt = calls.complete[0]?.prompt ?? "";
  assert.ok(prompt.includes("<previous-summary>\n前回の本文\n</previous-summary>"));
  assert.ok(!prompt.includes(STATE_HEADING) && !prompt.includes("old-model"));
  assert.ok(!prompt.includes("<read-files>"));
});

test("ハンドラ: 窓と出力の上限が同じモデルでも、上限を渡さず、文脈の窓に合わせて削る経路(streamSimple)で呼ぶ", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx({
    model: { provider: "opencode-go", id: "small", contextWindow: 262144, maxTokens: 262144 },
  });
  await handlers.get("session_before_compact")?.(event(), ctx);
  assert.equal(calls.complete.length, 1);
  assert.equal(calls.unclamped, 0);
  const options = calls.complete[0]?.options ?? {};
  assert.ok(!("maxTokens" in options), "maxTokens を渡すと pi-ai の既定(モデルの上限)を上書きする");
  assert.equal(options.cacheRetention, "none");
});

test("ハンドラ: 出力の上限で切れた要約は失敗として通知し、標準の要約に任せる", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx({
    response: { stopReason: "length", content: [{ type: "text", text: "途中まで" }] },
  });
  assert.equal(await handlers.get("session_before_compact")?.(event(), ctx), undefined);
  assert.equal(calls.notices.length, 1);
  assert.ok(calls.notices[0]?.includes("出力の上限で途中で切れました"));
});

test("ハンドラ: 設定の compactionModel があればそのモデルを使う", async () => {
  const { handlers } = setup({
    config: { ...config, compactionModel: "opencode-go/summarizer" },
  });
  const { ctx, calls } = fakeCtx({
    found: { "opencode-go/summarizer": { provider: "opencode-go", id: "summarizer" } },
  });
  await handlers.get("session_before_compact")?.(event(), ctx);
  assert.equal(usedModelId(calls), "summarizer");
});

test("ハンドラ: 設定のモデルが見つからなければ今のモデルにする", async () => {
  const { handlers } = setup({ config: { ...config, compactionModel: "x/none" } });
  const { ctx, calls } = fakeCtx();
  await handlers.get("session_before_compact")?.(event(), ctx);
  assert.equal(usedModelId(calls), "current");
});

test("ハンドラ: 使えるモデルが無い・認証が無いときは標準の要約に任せる（通知なし）", async () => {
  const { handlers } = setup();
  const none = fakeCtx({ model: undefined });
  assert.equal(await handlers.get("session_before_compact")?.(event(), none.ctx), undefined);
  assert.equal(none.calls.complete.length, 0);
  const noAuth = fakeCtx({ authOk: false });
  assert.equal(await handlers.get("session_before_compact")?.(event(), noAuth.ctx), undefined);
  assert.equal(noAuth.calls.complete.length, 0);
});

test("ハンドラ: 失敗したら標準の要約に任せ、警告を通知する", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx({ throws: new Error("boom") });
  assert.equal(await handlers.get("session_before_compact")?.(event(), ctx), undefined);
  assert.equal(calls.notices.length, 1);
  assert.ok(calls.notices[0]?.includes("boom"));
});

test("ハンドラ: モデルがエラーを返したときも通知し、空の要約は標準に任せる", async () => {
  const { handlers } = setup();
  const err = fakeCtx({ response: { stopReason: "error", errorMessage: "rate", content: [] } });
  assert.equal(await handlers.get("session_before_compact")?.(event(), err.ctx), undefined);
  assert.ok(err.calls.notices[0]?.includes("rate"));
  const empty = fakeCtx({ response: { stopReason: "stop", content: [] } });
  assert.equal(await handlers.get("session_before_compact")?.(event(), empty.ctx), undefined);
});

test("ハンドラ: 中断されたときは通知しない", async () => {
  const { handlers } = setup();
  const { ctx, calls } = fakeCtx({ throws: new Error("aborted") });
  assert.equal(await handlers.get("session_before_compact")?.(event(true), ctx), undefined);
  assert.equal(calls.notices.length, 0);
  const stopped = fakeCtx({ response: { stopReason: "aborted", content: [] } });
  assert.equal(await handlers.get("session_before_compact")?.(event(), stopped.ctx), undefined);
  assert.equal(stopped.calls.notices.length, 0);
});

test("サブエージェントでは登録しない", () => {
  const { handlers } = setup({ isSubagent: true });
  assert.equal(handlers.size, 0);
});

// ---- agent_before_settle の自動の要約（純粋な関数） ----

test("自動の要約: 使用率が閾値以上か（percent が null なら判定しない）", () => {
  assert.equal(reachesThreshold(49.9, 50), false);
  assert.equal(reachesThreshold(50, 50), true);
  assert.equal(reachesThreshold(80, 50), true);
  assert.equal(reachesThreshold(null, 50), false);
  assert.equal(reachesThreshold(0, 1), false);
});

const cutEntry = (tokens: number, over: Partial<CutEntry> = {}): CutEntry => ({
  tokens,
  turnStart: true,
  persisted: true,
  compaction: false,
  ...over,
});

test("自動の要約: 切り取り位置は、start より後ろで、新しいターンを優先して keepRecentTokens 以上を残す", () => {
  // start より前（前回の要約より前）は数えない。start = 2
  const before = [cutEntry(50000), cutEntry(0, { turnStart: false, compaction: true })];
  // 関値を超える位置がそのままターンの先頭なら、そこで切る（残す量 13000）
  const aligned = [
    ...before,
    cutEntry(1000),
    cutEntry(4000),
    cutEntry(9000), // ここで 5000 を超える
    cutEntry(4000, { turnStart: false }),
  ];
  assert.equal(chooseCutIndex(aligned, 5000, 2), 4);
  // 関値を超える位置がターンの途中なら、下に向かって最初のターンの先頭(index 3)で切る
  const midTurn = [
    ...before,
    cutEntry(1000),
    cutEntry(4000),
    cutEntry(9000, { turnStart: false }),
    cutEntry(4000, { turnStart: false }),
  ];
  assert.equal(chooseCutIndex(midTurn, 5000, 2), 3);
  // keepRecentTokens が 0 でも、ターンの先頭で切る
  assert.equal(chooseCutIndex(midTurn, 0, 2), 3);
  // 積み上げが届かない（start より前は数えない）ので切らない
  assert.equal(chooseCutIndex(midTurn, 100000, 2), undefined);
  // start より前のターンでしか予算に届かないなら切らない（start を渡さない場合との違い）
  const prefixOnly = [cutEntry(1000), cutEntry(50000), cutEntry(1), cutEntry(1000), cutEntry(1000)];
  assert.equal(chooseCutIndex(prefixOnly, 10000, 0), 1);
  assert.equal(chooseCutIndex(prefixOnly, 10000, 3), undefined);
  // 要約するものが無い（切り取り位置が start 以下）なら切らない
  assert.equal(chooseCutIndex(midTurn, 18000, 2), undefined);
  assert.equal(chooseCutIndex([cutEntry(10)], 0), undefined);
  assert.equal(chooseCutIndex([cutEntry(40000), cutEntry(40000)], 10000), 1);
  assert.equal(chooseCutIndex([], 0), undefined);
});

test("自動の要約: ターンの先頭でない位置・保存されていない位置・compaction エントリは切らない", () => {
  // 保存されていない（ドラフトの）エントリは切らない。候補が無ければ undefined
  assert.equal(
    chooseCutIndex([cutEntry(40000), cutEntry(40000, { persisted: false })], 0),
    undefined,
  );
  // compaction エントリ自体は切らない
  assert.equal(
    chooseCutIndex([cutEntry(40000), cutEntry(0, { turnStart: true, compaction: true })], 0),
    undefined,
  );
});

test("自動の要約: メッセージの toolCall から read/write/edit の path を集める", () => {
  const fileOps = extractFileOps([
    { role: "user", content: "やって", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "読む" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "c2", name: "write", arguments: { path: "b.ts" } },
        { type: "toolCall", id: "c3", name: "edit", arguments: { path: "c.ts", oldText: "x" } },
        // 対象のツールでない・path が無い・path が文字列でないものは無視する
        { type: "toolCall", id: "c4", name: "bash", arguments: { command: "ls" } },
        { type: "toolCall", id: "c5", name: "read", arguments: { path: 1 } },
        { type: "toolCall", id: "c6", name: "read", arguments: {} },
      ],
      timestamp: 2,
    },
    {
      role: "toolResult",
      content: [],
      timestamp: 3,
      // codemode のスクリプトから呼んだツールは、結果の nestedCalls に記録される
      nestedCalls: {
        calls: [
          { name: "read", arguments: { path: "d.ts" } },
          { name: "edit", arguments: { path: "e.ts" } },
          { name: "read", arguments: {} },
        ],
      },
    },
    null,
  ]);
  assert.deepEqual(computeFileLists(fileOps), {
    readFiles: ["a.ts", "d.ts"],
    modifiedFiles: ["b.ts", "c.ts", "e.ts"],
  });
  assert.deepEqual(computeFileLists(extractFileOps([])), { readFiles: [], modifiedFiles: [] });
});

// ---- agent_before_settle の自動の要約（偽の pi・ctx） ----

interface Projected {
  sourceEntry: { id: string; type?: string; summary?: string };
  messages: unknown[];
}

interface SettleOpts {
  outcome?: "completed" | "aborted" | "error";
  /** 先に提案されているエントリ（flow の継続メッセージなど） */
  entries?: unknown[];
  contextEntries?: Projected[];
}

const userMessage = (chars: number) => ({ role: "user", content: "x".repeat(chars), timestamp: 1 });
const assistantMessage = () => ({
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  timestamp: 2,
});
const readMessage = (path: string) => ({
  role: "assistant",
  content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path } }],
  timestamp: 2,
});
const projected = (
  id: string,
  messages: unknown[],
  over: Partial<Projected["sourceEntry"]> = {},
) => ({
  sourceEntry: { id, ...over },
  messages,
});

/** 既定は 2 ターンの会話（1 ターン目に read がある）。keepRecentTokens を小さくすると 2 ターン目から残る */
const settleEvent = (o: SettleOpts = {}) => ({
  type: "agent_before_settle",
  outcome: o.outcome ?? "completed",
  entries: o.entries ?? [],
  continue: false,
  context: {
    contextEntries: o.contextEntries ?? [
      projected("e0", [userMessage(4000)]),
      projected("e1", [readMessage("src/a.ts")]),
      projected("e2", [userMessage(4000)]),
      projected("e3", [assistantMessage()]),
    ],
    contextMessages: [],
    llmMessages: [],
    pendingMessages: [],
    canContinue: true,
  },
});

interface CompactionDraft {
  type: string;
  summary: string;
  firstKeptEntryId: string | null;
  details: unknown;
  usage: unknown;
}

/** keepRecentTokens を 1 にして、2 ターン目から残す（1 ターン目を要約する） */
const smallKeepRecent = { settings: { compaction: { keepRecentTokens: 1 } } };

/** 返ってきた提案から、足された compaction エントリを取り出す */
const firstDraft = (r: unknown): CompactionDraft | undefined =>
  (r as { entries?: unknown[] } | undefined)?.entries?.find(
    (e) => (e as { type?: string }).type === "compaction",
  ) as CompactionDraft | undefined;

test("自動の要約: 50% 以上なら、既存の提案を残したまま compaction エントリを足す", async () => {
  const { handlers } = setup({ subagentSpawns: 2, childCost: 0.5 }, smallKeepRecent);
  const { ctx, calls } = fakeCtx();
  const proposed = {
    type: "custom_message",
    customType: "harness-continue",
    content: "続きをどうぞ",
    display: false,
  };
  const r = (await handlers.get("agent_before_settle")?.(
    settleEvent({ entries: [proposed] }),
    ctx,
  )) as { entries: unknown[]; continue?: boolean };
  // flow の継続の判断（continue）は変えない
  assert.deepEqual(Object.keys(r), ["entries"]);
  assert.equal(r.continue, undefined);
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0], proposed);
  const draft = r.entries[1] as CompactionDraft;
  assert.equal(draft.type, "compaction");
  assert.equal(draft.firstKeptEntryId, "e2");
  assert.ok(draft.summary.startsWith("日本語の要約"));
  assert.ok(draft.summary.includes("ハーネスの記録"));
  assert.ok(draft.summary.includes("起動した数: 2"));
  assert.ok(draft.summary.includes("<read-files>\nsrc/a.ts\n</read-files>"));
  assert.deepEqual(draft.details, { readFiles: ["src/a.ts"], modifiedFiles: [] });
  assert.deepEqual(draft.usage, { cost: { total: 0.01 } });
  // 要約は、session_before_compact と同じモデル・システムプロンプトで、要約する範囲だけを渡す
  assert.equal(usedModelId(calls), "current");
  // 時間切れ用の signal を渡す（最初は中断されていない）
  const signal = calls.complete[0]?.options.signal as AbortSignal | undefined;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  assert.equal(calls.complete[0]?.systemPrompt, SUMMARY_SYSTEM_PROMPT);
  assert.ok(calls.complete[0]?.prompt.includes("<conversation>"));
  assert.ok(calls.complete[0]?.prompt.includes('read(path="src/a.ts")'));
  // 使った割合を知らせる
  assert.equal(calls.notices.length, 1);
  assert.ok(calls.notices[0]?.includes("文脈の使用率が 60% になったため"));
});

test("自動の要約: 50% 未満・使用量が不明・完了していない実行では何もしない", async () => {
  const { handlers } = setup({}, smallKeepRecent);
  const cases: Array<{ ctx: ReturnType<typeof fakeCtx>; o: SettleOpts }> = [
    {
      ctx: fakeCtx({ usage: { tokens: 99800, contextWindow: 200000, percent: 49.9 } }),
      o: {},
    },
    { ctx: fakeCtx({ usage: { tokens: 100000, contextWindow: 200000, percent: null } }), o: {} },
    { ctx: fakeCtx({ usage: { tokens: null, contextWindow: 200000, percent: null } }), o: {} },
    { ctx: fakeCtx(), o: { outcome: "error" } },
    { ctx: fakeCtx(), o: { outcome: "aborted" } },
  ];
  for (const c of cases) {
    assert.equal(
      await handlers.get("agent_before_settle")?.(settleEvent(c.o), c.ctx.ctx),
      undefined,
    );
    assert.equal(c.ctx.calls.complete.length, 0);
    assert.equal(c.ctx.calls.notices.length, 0);
  }
});

test("自動の要約: pi の設定の keepRecentTokens が切り取り位置に効く（モデルごとの上書きが優先）", async () => {
  const entries = [
    projected("e0", [userMessage(4000)]),
    projected("e1", [assistantMessage()]),
    projected("e2", [userMessage(4000)]),
    projected("e3", [assistantMessage()]),
    projected("e4", [userMessage(4000)]),
    projected("e5", [assistantMessage()]),
  ];
  const firstKept = async (settings: unknown): Promise<string | null> => {
    const { handlers } = setup({}, { settings });
    const draft = firstDraft(
      await handlers.get("agent_before_settle")?.(
        settleEvent({ contextEntries: entries }),
        fakeCtx().ctx,
      ),
    );
    return draft?.firstKeptEntryId ?? null;
  };
  // 1000 トークンずつ残す → 最後のターンだけを残す
  assert.equal(await firstKept({ compaction: { keepRecentTokens: 1000 } }), "e4");
  // 2000 トークン残す → 2 ターン残す
  assert.equal(await firstKept({ compaction: { keepRecentTokens: 2000 } }), "e2");
  // モデルごとの上書き（`provider/id`）が共通の設定より優先する
  assert.equal(
    await firstKept({
      compaction: {
        keepRecentTokens: 1000,
        modelOverrides: { "anthropic/current": { keepRecentTokens: 2000 } },
      },
    }),
    "e2",
  );
  // 設定が無ければ pi の既定（20000）なので、短い会話は要約しない
  assert.equal(await firstKept({}), null);
});

test("自動の要約: 前回の要約より前は要約せず、前回の本文を前回の要約として渡す", async () => {
  const oldState = buildStateBlock({
    plan: undefined,
    subagentModel: "old-model",
    subagentSpawns: 9,
    childCost: 1,
  });
  const previousSummary = `前回の本文\n\n${oldState}\n\n<read-files>\nold.ts\n</read-files>`;
  const { handlers } = setup({}, smallKeepRecent);
  // 前回の要約のあとに 1 ターンしかないので、要約するものが無い
  const oneTurn = [
    // pi の投影では、最新の compaction エントリは要約のメッセージを持つ
    projected("c0", [assistantMessage()], { type: "compaction", summary: previousSummary }),
    projected("e1", [userMessage(4000)]),
    projected("e2", [assistantMessage()]),
  ];
  assert.equal(
    await handlers.get("agent_before_settle")?.(
      settleEvent({ contextEntries: oneTurn }),
      fakeCtx().ctx,
    ),
    undefined,
  );
  // 前回の要約のあとに 2 ターンあれば、前回の本文だけを前回の要約として渡す
  const { ctx, calls } = fakeCtx();
  const twoTurns = [
    ...oneTurn,
    projected("e3", [userMessage(4000)]),
    projected("e4", [assistantMessage()]),
  ];
  const draft = firstDraft(
    await handlers.get("agent_before_settle")?.(settleEvent({ contextEntries: twoTurns }), ctx),
  );
  assert.equal(draft?.firstKeptEntryId, "e3");
  const prompt = calls.complete[0]?.prompt ?? "";
  assert.ok(prompt.includes("<previous-summary>\n前回の本文\n</previous-summary>"));
  // 古い記録とファイルの一覧は、付け直すのでモデルに渡さない
  assert.ok(!prompt.includes("old-model"));
  assert.ok(!prompt.includes("<read-files>"));
});

test("自動の要約: 失敗したら警告を通知して何も足さない（会話は壊さない）", async () => {
  const { handlers } = setup({}, smallKeepRecent);
  const { ctx, calls } = fakeCtx({ throws: new Error("boom") });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), ctx), undefined);
  assert.equal(calls.notices.length, 1);
  assert.ok(calls.notices[0]?.includes("標準の自動コンパクションに任せます"));
  assert.ok(calls.notices[0]?.includes("boom"));

  // モデルがエラーを返したとき・要約が空のときも、警告して何も足さない
  const err = fakeCtx({ response: { stopReason: "error", errorMessage: "rate", content: [] } });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), err.ctx), undefined);
  assert.ok(err.calls.notices[0]?.includes("rate"));
  const empty = fakeCtx({ response: { stopReason: "stop", content: [] } });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), empty.ctx), undefined);
  assert.ok(empty.calls.notices[0]?.includes("要約が空"));
});

test("自動の要約: 時間切れになったら、時間切れ用の警告を通知して何も足さない", async () => {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    getSettings: () => smallKeepRecent.settings,
  };
  registerAutoCompaction(pi as never, runtime(), { timeoutMs: 20 });
  const { ctx, calls } = fakeCtx({ waitForAbort: true });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), ctx), undefined);
  assert.equal(calls.complete.length, 1);
  const signal = calls.complete[0]?.options.signal as AbortSignal;
  assert.equal(signal.aborted, true);
  assert.equal(calls.notices.length, 1);
  assert.ok(calls.notices[0]?.includes("時間切れまたは中断されたため"));
  assert.ok(calls.notices[0]?.includes("標準の自動コンパクションに任せます"));
  assert.ok(!calls.notices[0]?.includes("モデルか認証が無い"));
});

test("自動の要約: 使えるモデルか認証が無いときは、警告を通知して何も足さない", async () => {
  const { handlers } = setup({}, smallKeepRecent);
  const none = fakeCtx({ model: undefined });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), none.ctx), undefined);
  assert.equal(none.calls.complete.length, 0);
  assert.ok(none.calls.notices[0]?.includes("標準の自動コンパクションに任せます"));
  const noAuth = fakeCtx({ authOk: false });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), noAuth.ctx), undefined);
  assert.equal(noAuth.calls.complete.length, 0);
  assert.ok(noAuth.calls.notices[0]?.includes("標準の自動コンパクションに任せます"));
});

test("自動の要約: 保存されていない（ドラフトの）エントリでは切らない", async () => {
  const { handlers } = setup({}, smallKeepRecent);
  // 2 ターン目がドラフトなので、切り取り位置の候補が無い
  const { ctx, calls } = fakeCtx({ persisted: (id) => id !== "e2" });
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), ctx), undefined);
  assert.equal(calls.complete.length, 0);
});

test("自動の要約: pi の設定で自動コンパクションが無効なら何もしない", async () => {
  const { handlers } = setup(
    {},
    { settings: { compaction: { enabled: false, keepRecentTokens: 1 } } },
  );
  const { ctx, calls } = fakeCtx();
  assert.equal(await handlers.get("agent_before_settle")?.(settleEvent(), ctx), undefined);
  assert.equal(calls.complete.length, 0);
  assert.equal(calls.notices.length, 0);
});

test("自動の要約: 要約する本文が無い（状態のエントリだけ）ときは何もしない", async () => {
  const { handlers } = setup({}, { settings: { compaction: { keepRecentTokens: 0 } } });
  // 切り取り位置（e1）の手前が、メッセージを持たない状態のエントリだけ
  const entries = [
    projected("s0", []),
    projected("e1", [userMessage(4000)]),
    projected("e2", [assistantMessage()]),
  ];
  const { ctx, calls } = fakeCtx();
  assert.equal(
    await handlers.get("agent_before_settle")?.(settleEvent({ contextEntries: entries }), ctx),
    undefined,
  );
  assert.equal(calls.complete.length, 0);
  assert.equal(calls.notices.length, 0);
});

test("自動の要約: 前回の要約は、メッセージを持つ最初の compaction（投影の先頭）から取る", async () => {
  const { handlers } = setup({}, { settings: { compaction: { keepRecentTokens: 1 } } });
  // 新しい要約(c2)の保持範囲に、古い要約(c1)がメッセージ無しで残っている投影
  const entries = [
    projected("c2", [assistantMessage()], { type: "compaction", summary: "新しい要約の本文" }),
    projected("u1", [userMessage(4000)]),
    projected("a1", [assistantMessage()]),
    projected("c1", [], { type: "compaction", summary: "古い要約の本文" }),
    projected("u2", [userMessage(4000)]),
    projected("a2", [assistantMessage()]),
  ];
  const { ctx, calls } = fakeCtx();
  const draft = firstDraft(
    await handlers.get("agent_before_settle")?.(settleEvent({ contextEntries: entries }), ctx),
  );
  assert.equal(draft?.firstKeptEntryId, "u2");
  const prompt = calls.complete[0]?.prompt ?? "";
  assert.ok(prompt.includes("<previous-summary>\n新しい要約の本文\n</previous-summary>"));
  assert.ok(!prompt.includes("古い要約の本文"));
});

test("自動の要約: custom メッセージ（harness-continue）もターンの先頭として切り取り位置に選べる", async () => {
  const { handlers } = setup({}, smallKeepRecent);
  const entries = [
    projected("e0", [userMessage(4000)]),
    projected("e1", [assistantMessage()]),
    projected("e2", [{ role: "custom", content: "続きをどうぞ", timestamp: 1 }]),
    projected("e3", [assistantMessage()]),
  ];
  const { ctx } = fakeCtx();
  const draft = firstDraft(
    await handlers.get("agent_before_settle")?.(settleEvent({ contextEntries: entries }), ctx),
  );
  assert.equal(draft?.firstKeptEntryId, "e2");
});

test("自動の要約: システムメッセージだけの範囲は要約しない", async () => {
  const { handlers } = setup({}, { settings: { compaction: { keepRecentTokens: 0 } } });
  const entries = [
    projected("s0", [{ role: "system", content: [{ type: "text", text: "指示" }], timestamp: 1 }]),
    projected("u1", [userMessage(4000)]),
    projected("a1", [assistantMessage()]),
  ];
  const { ctx, calls } = fakeCtx();
  assert.equal(
    await handlers.get("agent_before_settle")?.(settleEvent({ contextEntries: entries }), ctx),
    undefined,
  );
  assert.equal(calls.complete.length, 0);
  assert.equal(calls.notices.length, 0);
});
