import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, UsageRecord } from "@earendil-works/pi-coding-agent";
import { parseVerdict } from "../agent/extensions/harness/flow/review.ts";
import {
  isReadOnlyAgent,
  loadAgents,
  parseAgentFile,
} from "../agent/extensions/harness/subagent/agents.ts";
import { agyModel, buildAgyArgs, runAgyChild } from "../agent/extensions/harness/subagent/agy.ts";
import {
  absorbEvent,
  buildChildArgs,
  buildChildEnv,
  type ChildResult,
  type ChildSpec,
  emptyUsage,
  hasSuccessfulWrite,
  isFailed,
  mapWithConcurrency,
  OUTPUT_CAP,
  runChild,
  runScheduled,
  subagentTotals,
  usageRecord,
} from "../agent/extensions/harness/subagent/child.ts";
import {
  doneLine,
  failLine,
  formatReport,
  startLine,
} from "../agent/extensions/harness/subagent/format.ts";
import { registerSubagent } from "../agent/extensions/harness/subagent/register.ts";
import { describeAgents } from "../agent/extensions/harness/subagent/run.ts";
import { runtime } from "./harness-helpers.ts";

const agent = { name: "worker", description: "実装", instructions: "指示" };
const spec = (over: Partial<ChildSpec> = {}): ChildSpec => ({
  agent,
  task: "x を実装する",
  title: "x の実装",
  model: "opencode-go/deepseek-v4.1-flash",
  extensionPath: "/ext/index.ts",
  roleFile: "/tmp/role.md",
  cwd: "/work",
  ...over,
});
const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-sub-test-"));

test("役割の定義(先頭部 + 本文)を読む", () => {
  const { meta, body } = parseAgentFile(
    "---\nname: scout\ndescription: 調査\ntools: read, grep\n---\n\n本文です\n",
  );
  assert.deepEqual(meta, { name: "scout", description: "調査", tools: "read, grep" });
  assert.equal(body, "本文です");
  assert.deepEqual(parseAgentFile("先頭部なし"), { meta: {}, body: "先頭部なし" });
});

test("役割のディレクトリを読む(name と description がないものは除く)", () => {
  const dir = path.join(tmp, "agents");
  const fs = dir;
  mkdirSync(fs, { recursive: true });
  writeFileSync(
    path.join(fs, "a.md"),
    "---\nname: a\ndescription: A\ntools: read, ls\n---\nA の指示",
  );
  writeFileSync(path.join(fs, "b.md"), "---\nname: b\n---\nB");
  writeFileSync(path.join(fs, "c.txt"), "無視");
  const agents = loadAgents(fs);
  assert.deepEqual(
    agents.map((x) => x.name),
    ["a"],
  );
  assert.deepEqual(agents[0]?.tools, ["read", "ls"]);
  assert.equal(agents[0]?.instructions, "A の指示");
  assert.deepEqual(loadAgents(path.join(tmp, "nope")), []);
});

test("役割の定義: backend は agy のときだけ採用し、agy_model を読む(model の扱いは変えない)", () => {
  const dir = path.join(tmp, "agents-backend");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "a.md"),
    "---\nname: a\ndescription: A\nbackend: agy\nagy_model: gemini-4-neon-high\nmodel: google/gemini\n---\nA",
  );
  writeFileSync(
    path.join(dir, "b.md"),
    "---\nname: b\ndescription: B\nbackend: pi\nagy_model: gemini-4-neon-low\n---\nB",
  );
  writeFileSync(path.join(dir, "c.md"), "---\nname: c\ndescription: C\n---\nC");
  const agents = Object.fromEntries(loadAgents(dir).map((a) => [a.name, a]));
  assert.equal(agents.a?.backend, "agy");
  assert.equal(agents.a?.agyModel, "gemini-4-neon-high");
  assert.equal(agents.a?.model, "google/gemini");
  assert.equal(agents.b?.backend, undefined); // 知らない backend は無視する
  assert.equal(agents.b?.agyModel, "gemini-4-neon-low");
  assert.equal(agents.c?.backend, undefined);
  assert.equal(agents.c?.agyModel, undefined);
});

test("子の起動引数: ハーネスの拡張だけを読み込み、会話は保存しない", () => {
  const args = buildChildArgs(spec());
  assert.deepEqual(args.slice(0, 8), [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "-e",
    "/ext/index.ts",
    "--no-mcp",
  ]);
  assert.ok(args.includes("--no-skills") && args.includes("--no-prompt-templates"));
  assert.equal(args[args.indexOf("--model") + 1], "opencode-go/deepseek-v4.1-flash");
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], "/tmp/role.md");
  assert.equal(args.at(-1), "Task: x を実装する");
  assert.ok(!args.includes("--tools"));
});

test("子の起動引数: 役割のツール制限と、役割のモデル指定", () => {
  const args = buildChildArgs(
    spec({ agent: { ...agent, tools: ["read", "grep"], model: "anthropic/claude-haiku-5-5" } }),
  );
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep");
  assert.equal(args[args.indexOf("--model") + 1], "anthropic/claude-haiku-5-5");
});

test("子の環境変数: PI_SUBAGENT=1 と役割を渡す", () => {
  const env = buildChildEnv(spec({ parentSessionId: "s1" }), { PATH: "/bin", PI_SUBAGENT: "0" });
  assert.equal(env.PI_SUBAGENT, "1");
  assert.equal(env.PI_SUBAGENT_ROLE, "worker");
  assert.equal(env.PI_HARNESS_PARENT_SESSION, "s1");
  assert.equal(env.PATH, "/bin");
});

test("agy の起動引数: 役割の指示と依頼を 1 つのプロンプトにし、モデルは agy_model → model → 引数の順", () => {
  const role = { ...agent, instructions: "役割の指示" };
  assert.deepEqual(buildAgyArgs({ agent: role, task: "x を調べる", model: "session/model" }), [
    "-p",
    "役割の指示\n\n## 依頼\nx を調べる",
    "--model",
    "session/model",
    "--output-format",
    "text",
  ]);
  const byModel = buildAgyArgs({
    agent: { ...role, model: "google/gemini" },
    task: "t",
    model: "session/model",
  });
  assert.equal(byModel[byModel.indexOf("--model") + 1], "google/gemini");
  const byAgyModel = buildAgyArgs({
    agent: { ...role, model: "google/gemini", agyModel: "gemini-4-neon-high" },
    task: "t",
    model: "session/model",
  });
  assert.equal(byAgyModel[byAgyModel.indexOf("--model") + 1], "gemini-4-neon-high");
  assert.equal(
    agyModel({ agyModel: "gemini-4-neon-low", model: "google/gemini" }),
    "gemini-4-neon-low",
  );
  assert.equal(agyModel({ model: "google/gemini" }), "google/gemini");
  assert.equal(agyModel({}), undefined);
});

function blank(): ChildResult {
  return {
    agent: "a",
    title: "t",
    model: "m",
    output: "",
    exitCode: 0,
    stderr: "",
    usage: emptyUsage(),
    aborted: false,
    timedOut: false,
    writable: false,
  };
}

test("JSON イベントから、最後の報告と使用量を取り出す", () => {
  const r = blank();
  absorbEvent(r, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "途中" }],
      provider: "anthropic",
      model: "claude-haiku-5-5",
      usage: {
        input: 10,
        output: 2,
        cacheRead: 4,
        cacheWrite: 1,
        totalTokens: 17,
        cost: { total: 0.01 },
      },
    },
  });
  absorbEvent(r, {
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "無視" }] },
  });
  absorbEvent(r, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "最終報告" }],
      stopReason: "stop",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      usage: {
        input: 5,
        output: 3,
        cacheRead: 2,
        cacheWrite: 0,
        totalTokens: 10,
        cost: { total: 0.02 },
      },
    },
  });
  absorbEvent(r, { type: "message_update" });
  assert.equal(r.output, "最終報告");
  assert.deepEqual(r.usage, {
    turns: 2,
    input: 15,
    output: 5,
    cacheRead: 6,
    cacheWrite: 1,
    totalTokens: 27,
    cost: 0.03,
  });
  // 費用を pi の usage エントリに記録するための、プロバイダーとモデル（ID だけ）
  assert.equal(r.provider, "anthropic");
  assert.equal(r.usageModel, "claude-haiku-5-5");
  assert.equal(isFailed(r), false);
});

test("JSON イベント: プロバイダーとモデルを返さないメッセージは、前の値を残す", () => {
  const r = blank();
  absorbEvent(r, {
    type: "message_end",
    message: {
      role: "assistant",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      usage: { input: 1 },
    },
  });
  absorbEvent(r, {
    type: "message_end",
    message: { role: "assistant", usage: { input: 2 } },
  });
  assert.equal(r.provider, "opencode-go");
  assert.equal(r.usageModel, "deepseek-v4.1-flash");
});

test("テキストのない最後のメッセージ(ツール呼び出し)は、報告を上書きしない", () => {
  const r = blank();
  absorbEvent(r, {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "報告" }] },
  });
  absorbEvent(r, {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "toolCall" }] },
  });
  assert.equal(r.output, "報告");
});

const usageResult = (over: Partial<ChildResult> = {}): ChildResult => ({
  ...blank(),
  agent: "worker",
  title: "x の実装",
  model: "opencode-go/deepseek-v4.1-flash",
  provider: "opencode-go",
  usageModel: "deepseek-v4.1-flash",
  usage: {
    turns: 2,
    input: 100,
    output: 20,
    cacheRead: 30,
    cacheWrite: 10,
    totalTokens: 160,
    cost: 0.03,
  },
  ...over,
});

test("usageRecord: 子の使用量を、pi.appendUsage の形（kind: subagent、モデルは ID だけ）にする", () => {
  assert.deepEqual(usageRecord(usageResult()), {
    kind: "subagent",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 30,
      cacheWrite: 10,
      totalTokens: 160,
      // 子は合計だけを返すので、内訳は 0 にして合計を残す
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    },
    note: "worker x の実装",
  });
});

test("usageRecord: 子がモデルを返さないときは、役割に指定したモデルの ID を使う", () => {
  assert.equal(usageRecord(usageResult({ usageModel: undefined }))?.model, "deepseek-v4.1-flash");
  assert.equal(
    usageRecord(usageResult({ usageModel: undefined, model: "deepseek-v4.1-flash" }))?.model,
    "deepseek-v4.1-flash",
  );
});

test("usageRecord: 記録しない子は undefined（agy 相当でプロバイダー無し、ターン 0、すべて 0）", () => {
  // agy の子は使用量を返さないので、プロバイダーが無い
  assert.equal(usageRecord(usageResult({ provider: undefined })), undefined);
  // 中断・起動の失敗（ターン 0）
  assert.equal(usageRecord(usageResult({ usage: emptyUsage() })), undefined);
  // ターンはあるが、キャッシュも含めてすべて 0
  assert.equal(usageRecord(usageResult({ usage: { ...emptyUsage(), turns: 1 } })), undefined);
  // キャッシュの分だけでも、使っていれば記録する。totalTokens が無ければトークンの合計で補う
  const cacheOnly = usageRecord(
    usageResult({ usage: { ...emptyUsage(), turns: 1, cacheRead: 5 } }),
  );
  assert.equal(cacheOnly?.usage.cacheRead, 5);
  assert.equal(cacheOnly?.usage.totalTokens, 5);
});

test("失敗の判定", () => {
  assert.equal(isFailed({ ...blank(), exitCode: 1 }), true);
  assert.equal(isFailed({ ...blank(), stopReason: "error" }), true);
  assert.equal(isFailed({ ...blank(), timedOut: true }), true);
  assert.equal(isFailed({ ...blank(), aborted: true }), true);
});

test("表示の文言", () => {
  assert.equal(
    startLine("opencode-go/deepseek-v4.1-flash", "認証の調査"),
    "⏳ サブエージェント（opencode-go/deepseek-v4.1-flash）で認証の調査を実行中",
  );
  assert.equal(doneLine("認証の調査"), "✅ 認証の調査が完了");
  assert.match(failLine("認証の調査", "時間切れ"), /^❌ 認証の調査が失敗/);
  const report = formatReport([
    { ...blank(), agent: "scout", title: "調査", output: "結果" },
    { ...blank(), title: "実装", exitCode: 1 },
  ]);
  assert.match(report, /1\/2 件が完了/);
  assert.match(report, /結果/);
});

test("同時実行数を制限し、順序を保つ", async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5 * (7 - n)));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.ok(peak <= 2);
});

function fakeChild(body: string) {
  const file = path.join(tmp, `fake-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, body);
  return { command: process.execPath, prefix: [file] };
}

test("子プロセスを実行して、報告・使用量・環境変数を受け取る", async () => {
  const invocation = fakeChild(`
    const ev = (m) => console.log(JSON.stringify({ type: "message_end", message: m }));
    ev({ role: "assistant", content: [{ type: "text", text: "ENV=" + process.env.PI_SUBAGENT + ":" + process.env.PI_SUBAGENT_ROLE }],
         usage: { input: 10, output: 5, cost: { total: 0.01 } }, stopReason: "stop" });
  `);
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(r.output, "ENV=1:worker");
  assert.equal(r.exitCode, 0);
  assert.equal(r.usage.cost, 0.01);
  assert.equal(isFailed(r), false);
});

test("子プロセス: UTF-8 の出力がマルチバイト文字の途中で分割されても欠けない", async () => {
  const json = `${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "日本語の報告テスト" }],
      usage: { input: 1, output: 1, cost: { total: 0.01 } },
      stopReason: "stop",
    },
  })}\n`;
  const stderr = "エラー: 失敗\n";
  const invocation = fakeChild(`
    const out = Buffer.from(${JSON.stringify(json)}, "utf8");
    const err = Buffer.from(${JSON.stringify(stderr)}, "utf8");
    const oi = out.indexOf(Buffer.from("日"));
    const ei = err.indexOf(Buffer.from("失"));
    process.stdout.write(out.subarray(0, oi + 1));
    process.stderr.write(err.subarray(0, ei + 1));
    setTimeout(() => {
      process.stdout.write(out.subarray(oi + 1));
      process.stderr.write(err.subarray(ei + 1));
    }, 30);
  `);
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(r.output, "日本語の報告テスト");
  assert.equal(r.stderr, "エラー: 失敗\n");
});

test("子プロセス: 出力の上限は UTF-8 の 50KB で、絵文字や日本語の途中で切らない", async () => {
  const invocation = fakeChild(`
    const text = "😀あ".repeat(12000);
    console.log(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 1 }, stopReason: "stop" },
    }));
  `);
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.ok(Buffer.byteLength(r.output, "utf8") <= OUTPUT_CAP);
  assert.ok(!r.output.includes("\uFFFD"));
  assert.ok(r.output.startsWith("😀あ")); // 1 行の長い出力でも先頭の本文を捨てない
  assert.match(r.output, /出力が上限\(50KB=51200 バイト\)を超えたため、途中で切りました/);
});

test("子プロセス: 末尾の行が長大でも、先頭の本文を残して上限に収める", async () => {
  const invocation = fakeChild(`
    const text = ${JSON.stringify("先頭の報告\n")} + "x".repeat(60000);
    console.log(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 1 }, stopReason: "stop" },
    }));
  `);
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.ok(Buffer.byteLength(r.output, "utf8") <= OUTPUT_CAP);
  assert.ok(r.output.startsWith("先頭の報告"));
  assert.match(r.output, /出力が上限\(50KB=51200 バイト\)を超えたため、途中で切りました/);
});

test("子プロセス: 出力が上限を超えても末尾の判定マーカーを残す", async () => {
  for (const [marker, verdict] of [
    ["<approved/>", "approved"],
    ["<disapproved/>", "disapproved"],
  ] as const) {
    const text = `${"あ".repeat(20000)}\n${marker}`;
    const invocation = fakeChild(`
      console.log(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: ${JSON.stringify(text)} }], usage: { input: 1, output: 1 }, stopReason: "stop" },
      }));
    `);
    const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
    assert.ok(Buffer.byteLength(r.output, "utf8") <= OUTPUT_CAP, marker);
    assert.ok(!r.output.includes("\uFFFD"), marker);
    assert.equal(
      r.output
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .at(-1),
      marker,
    );
    assert.equal(parseVerdict(r.output), verdict, marker);
  }
});

test("子プロセスが失敗したら、失敗として返す", async () => {
  const invocation = fakeChild("console.error('boom'); process.exit(3);");
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(r.exitCode, 3);
  assert.match(r.stderr, /boom/);
  assert.equal(isFailed(r), true);
});

test("子プロセスがシグナルで終わったら、失敗として返す", async () => {
  const invocation = fakeChild('process.kill(process.pid, "SIGTERM");');
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.notEqual(r.exitCode, 0);
  assert.equal(isFailed(r), true);
});

test("時間切れで止める", async () => {
  const invocation = fakeChild("setTimeout(() => {}, 60000);");
  const r = await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(isFailed(r), true);
});

test("中断(abort)で止める", async () => {
  const invocation = fakeChild("setTimeout(() => {}, 60000);");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const r = await runChild(spec({ cwd: tmp }), {
    invocation,
    timeoutMs: 30_000,
    signal: controller.signal,
  });
  assert.equal(r.aborted, true);
});

test("agy の子: stdout 全体を報告にし、モデルは agy/<id>、使用量は 0", async () => {
  const invocation = fakeChild("process.stdout.write('  調査の結果です  \\n\\n');");
  const r = await runAgyChild(
    spec({ cwd: tmp, agent: { ...agent, agyModel: "gemini-4-neon-high" } }),
    { invocation, timeoutMs: 10_000 },
  );
  assert.equal(r.output, "調査の結果です");
  assert.equal(r.model, "agy/gemini-4-neon-high");
  assert.deepEqual(r.usage, emptyUsage());
  assert.equal(r.exitCode, 0);
  assert.equal(r.writable, true);
  assert.equal(isFailed(r), false);
});

test("agy の子: モデルは agy_model → model → 依頼のモデルの順。読み取り専用の役割は書き込み可にしない", async () => {
  const invocation = fakeChild("process.stdout.write('ok');");
  const byModel = await runAgyChild(
    spec({ cwd: tmp, agent: { ...agent, model: "google/gemini", tools: ["read", "ls"] } }),
    { invocation, timeoutMs: 10_000 },
  );
  assert.equal(byModel.model, "agy/google/gemini");
  assert.equal(byModel.writable, false);
  const bySpec = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(bySpec.model, "agy/opencode-go/deepseek-v4.1-flash");
});

test("agy の子: UTF-8 の出力がマルチバイト文字の途中で分割されても欠けない", async () => {
  const text = "調査の結果です。日本語。\n";
  const invocation = fakeChild(`
    const out = Buffer.from(${JSON.stringify(text)}, "utf8");
    const idx = out.indexOf(Buffer.from("調"));
    const split = idx + 1;
    process.stdout.write(out.subarray(0, split));
    setTimeout(() => process.stdout.write(out.subarray(split)), 30);
  `);
  const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(r.output, "調査の結果です。日本語。");
});

test("agy の子: 出力の上限は UTF-8 の 50KB で、絵文字や日本語の途中で切らない", async () => {
  const invocation = fakeChild('process.stdout.write("😀あ".repeat(12000));');
  const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.ok(Buffer.byteLength(r.output, "utf8") <= OUTPUT_CAP);
  assert.ok(!r.output.includes("\uFFFD"));
  assert.match(r.output, /出力が上限\(50KB=51200 バイト\)を超えたため、途中で切りました/);
});

test("agy の子: 出力が上限を超えても末尾の判定マーカーを残す", async () => {
  for (const [marker, verdict] of [
    ["<approved/>", "approved"],
    ["<disapproved/>", "disapproved"],
  ] as const) {
    const text = `${"あ".repeat(20000)}\n${marker}`;
    const invocation = fakeChild(`process.stdout.write(${JSON.stringify(text)});`);
    const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
    assert.ok(Buffer.byteLength(r.output, "utf8") <= OUTPUT_CAP, marker);
    assert.ok(!r.output.includes("\uFFFD"), marker);
    assert.equal(
      r.output
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .at(-1),
      marker,
    );
    assert.equal(parseVerdict(r.output), verdict, marker);
  }
});

test("agy の子: 失敗したら、終了コードと stderr を返す", async () => {
  const invocation = fakeChild("console.error('agy boom'); process.exit(2);");
  const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /agy boom/);
  assert.equal(isFailed(r), true);
});

test("agy の子: シグナルで終わったら、失敗として返す", async () => {
  const invocation = fakeChild('process.kill(process.pid, "SIGTERM");');
  const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 });
  assert.notEqual(r.exitCode, 0);
  assert.equal(isFailed(r), true);
});

test("agy の子: 時間切れで止める", async () => {
  const invocation = fakeChild("setTimeout(() => {}, 60000);");
  const r = await runAgyChild(spec({ cwd: tmp }), { invocation, timeoutMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.aborted, false);
  assert.equal(isFailed(r), true);
});

test("agy の子: 中断(abort)で止める", async () => {
  const invocation = fakeChild("setTimeout(() => {}, 60000);");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const r = await runAgyChild(spec({ cwd: tmp }), {
    invocation,
    timeoutMs: 30_000,
    signal: controller.signal,
  });
  assert.equal(r.aborted, true);
});

test("読み取り専用の役割の判定: tools が指定され、全部が read・grep・find・ls の中にあるときだけ", () => {
  assert.equal(isReadOnlyAgent({ tools: ["read", "grep", "find", "ls"] }), true);
  assert.equal(isReadOnlyAgent({ tools: ["read"] }), true);
  assert.equal(isReadOnlyAgent({}), false); // 未指定 = 既定のツール(書き込みを含む)
  assert.equal(isReadOnlyAgent({ tools: [] }), false);
  assert.equal(isReadOnlyAgent({ tools: ["read", "bash"] }), false);
  assert.equal(isReadOnlyAgent({ tools: ["write"] }), false);
  assert.equal(isReadOnlyAgent({ tools: ["read", "edit"] }), false);
});

test("同梱の役割: scout・planner・reviewer は読み取り専用、worker は書き込み可", () => {
  const agents = loadAgents(path.join(import.meta.dirname, "..", "agent", "agents"));
  const ro = Object.fromEntries(agents.map((a) => [a.name, isReadOnlyAgent(a)]));
  assert.deepEqual(ro, { planner: true, reviewer: true, scout: true, worker: false });
});

test("書き込み可は 1 件ずつ、読み取り専用は上限まで並列、両者は並行し、結果は元の順序", async () => {
  type Item = { id: number; ro: boolean };
  const items: Item[] = [
    { id: 0, ro: false },
    { id: 1, ro: true },
    { id: 2, ro: false },
    { id: 3, ro: true },
    { id: 4, ro: true },
    { id: 5, ro: true },
    { id: 6, ro: false },
  ];
  let activeRo = 0;
  let activeW = 0;
  let peakRo = 0;
  let peakW = 0;
  let both = false;
  const wOrder: number[] = [];
  const out = await runScheduled(
    items,
    2,
    (i) => i.ro,
    async (i) => {
      if (i.ro) peakRo = Math.max(peakRo, ++activeRo);
      else {
        peakW = Math.max(peakW, ++activeW);
        wOrder.push(i.id);
      }
      if (activeRo > 0 && activeW > 0) both = true;
      await new Promise((r) => setTimeout(r, 15));
      if (i.ro) activeRo--;
      else activeW--;
      return i.id * 10;
    },
  );
  assert.deepEqual(out, [0, 10, 20, 30, 40, 50, 60]);
  assert.equal(peakW, 1);
  assert.equal(peakRo, 2);
  assert.ok(both, "読み取り専用と書き込み可は並行してよい");
  assert.deepEqual(wOrder, [0, 2, 6]); // 書き込み可は、渡した順に 1 件ずつ
});

test("書き込み可の成功の判定", () => {
  const w = { ...blank(), writable: true };
  assert.equal(hasSuccessfulWrite([w]), true);
  assert.equal(hasSuccessfulWrite([{ ...blank() }, w]), true);
  assert.equal(hasSuccessfulWrite([{ ...w, exitCode: 1 }]), false);
  assert.equal(hasSuccessfulWrite([{ ...w, timedOut: true }]), false);
  assert.equal(hasSuccessfulWrite([{ ...w, stopReason: "error" }]), false);
  assert.equal(hasSuccessfulWrite([blank()]), false); // 読み取り専用だけ
  assert.equal(hasSuccessfulWrite(undefined), false);
  assert.equal(hasSuccessfulWrite("x"), false);
  assert.equal(hasSuccessfulWrite([null]), false);
});

test("子のプロセスの結果に、書き込み可かどうかが入る", async () => {
  const invocation = fakeChild("process.exit(0);");
  const ro = { ...agent, tools: ["read", "ls"] };
  assert.equal(
    (await runChild(spec({ cwd: tmp }), { invocation, timeoutMs: 10_000 })).writable,
    true,
  );
  assert.equal(
    (await runChild(spec({ cwd: tmp, agent: ro }), { invocation, timeoutMs: 10_000 })).writable,
    false,
  );
});

interface RegisteredTool {
  name: string;
  description: string;
  parameters: { properties: { tasks: { items: { properties: Record<string, unknown> } } } };
  execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }>;
}

function register(
  over: Parameters<typeof runtime>[0] = {},
  opts: { appendUsageFails?: boolean } = {},
) {
  const agentDir = path.join(tmp, `agentdir-${Math.random().toString(36).slice(2)}`);
  mkdirSync(path.join(agentDir, "agents"), { recursive: true });
  writeFileSync(
    path.join(agentDir, "agents", "scout.md"),
    "---\nname: scout\ndescription: 調査\ntools: read, grep, find, ls\n---\n調査",
  );
  writeFileSync(
    path.join(agentDir, "agents", "worker.md"),
    "---\nname: worker\ndescription: 実装\n---\n実装",
  );
  const tools: RegisteredTool[] = [];
  const handlers = new Map<string, Handler>();
  // `pi.appendUsage()` に渡された記録
  const usages: UsageRecord[] = [];
  const pi = {
    registerTool: (t: RegisteredTool) => tools.push(t),
    on: (name: string, h: Handler) => handlers.set(name, h),
    appendUsage: (record: UsageRecord) => {
      if (opts.appendUsageFails) throw new Error("appendUsage に失敗した");
      usages.push(record);
    },
  } as unknown as ExtensionAPI;
  const rt = runtime({ agentDir, ...over });
  registerSubagent(pi, rt);
  const notified: string[] = [];
  const ctx = {
    cwd: tmp,
    ui: { setWidget: () => {}, notify: (text: string) => notified.push(text) },
    sessionManager: { getSessionId: () => "s" },
  };
  const run = (tasks: unknown[], signal?: AbortSignal) =>
    tools[0]?.execute("id", { tasks }, signal, undefined, ctx) as Promise<{
      content: { text: string }[];
      details: unknown;
    }>;
  /** セッションのイベントを、枝 `branch` で呼ぶ */
  const emit = (name: string, branch: unknown[]) =>
    (handlers.get(name) as Handler)({}, { sessionManager: { getBranch: () => branch } });
  return { tools, rt, run, emit, notified, agentDir, usages };
}

type Handler = (event: object, ctx: object) => Promise<unknown>;

const task = (agent: string) => ({ agent, title: "t", task: "x" });

test("subagent ツール: 子では登録しない。cwd の引数は無く、説明に直列化と役割の種別を書く", () => {
  assert.equal(register({ isSubagent: true }).tools.length, 0);
  const { tools } = register();
  const tool = tools[0];
  assert.equal(tool?.name, "subagent");
  assert.deepEqual(Object.keys(tool?.parameters.properties.tasks.items.properties ?? {}).sort(), [
    "agent",
    "task",
    "title",
  ]);
  assert.match(tool?.description ?? "", /1 件ずつ順番/);
  assert.match(tool?.description ?? "", /同じファイルを編集させる複数の依頼を渡さない/);
  assert.match(tool?.description ?? "", /worker\(実装。書き込み可\)/);
  assert.match(tool?.description ?? "", /scout\(調査\)/);
  assert.match(
    tool?.description ?? "",
    /報告は役割ごとの形で返る（worker は変更ファイル \/ 検証と結果 \/ 未解決点）/,
  );
});

test("describeAgents: description に「書き込み可」があれば重ねて付けない", () => {
  assert.equal(
    describeAgents([
      { name: "worker", description: "実装。1 つの変更を行う(書き込み可)", instructions: "" },
    ]),
    "worker(実装。1 つの変更を行う(書き込み可))",
  );
  assert.equal(
    describeAgents([{ name: "worker", description: "実装", instructions: "" }]),
    "worker(実装。書き込み可)",
  );
  assert.equal(
    describeAgents([
      { name: "scout", description: "調査", tools: ["read", "grep"], instructions: "" },
    ]),
    "scout(調査)",
  );
  // 同梱の worker.md の説明の重複が無い
  const bundled = describeAgents(
    loadAgents(path.join(import.meta.dirname, "..", "agent", "agents")),
  );
  assert.match(bundled, /worker\([^)]*書き込み可[^)]*\)/);
  assert.doesNotMatch(bundled, /書き込み可。書き込み可/);
});

test("subagent ツール: backend: agy の役割は agy を起動し、モデルを agy/<id> で表示する", async () => {
  const s = register();
  writeFileSync(
    path.join(s.agentDir, "agents", "agy-reviewer.md"),
    "---\nname: agy-reviewer\ndescription: レビュー\nbackend: agy\nagy_model: gemini-4-neon-high\ntools: read, grep, find, ls\n---\nレビューする",
  );
  // PATH の先頭に、agy の代わりに引数を並べて出す偽のコマンドを置く
  const bin = path.join(tmp, `bin-${Math.random().toString(36).slice(2)}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "agy"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const basePath = process.env.PATH;
  process.env.PATH = `${bin}:${basePath ?? ""}`;
  try {
    const r = await s.run([{ agent: "agy-reviewer", title: "レビュー", task: "差分を確認する" }]);
    const d = (r.details as ChildResult[])[0];
    assert.equal(d?.model, "agy/gemini-4-neon-high");
    assert.match(d?.output ?? "", /レビューする/);
    assert.match(d?.output ?? "", /## 依頼\n差分を確認する/);
    assert.equal(d?.writable, false);
    assert.equal(isFailed(d as ChildResult), false);
    assert.match(s.notified[0] ?? "", /agy\/gemini-4-neon-high/);
    // agy の子は使用量を返さないので、pi の usage エントリには記録しない
    assert.deepEqual(s.usages, []);
  } finally {
    process.env.PATH = basePath;
  }
});

/** 起動する `pi` を差し替える（`child.ts` の `piInvocation` は `process.argv[1]` を見る） */
async function withFakePi<T>(body: string, fn: () => Promise<T>): Promise<T> {
  const file = path.join(tmp, `fake-pi-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, body);
  const original = process.argv[1];
  process.argv[1] = file;
  try {
    return await fn();
  } finally {
    if (original !== undefined) process.argv[1] = original;
  }
}

test("subagent ツール: 子の使用量を、pi.appendUsage でセッションに記録する", async () => {
  const s = register();
  const body = `
    const ev = (m) => console.log(JSON.stringify({ type: "message_end", message: m }));
    ev({
      role: "assistant",
      content: [{ type: "text", text: "調査の結果" }],
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { total: 0.01 } },
      stopReason: "stop",
    });
  `;
  const r = await withFakePi(body, () => s.run([{ agent: "scout", title: "調査", task: "x" }]));
  assert.match(r.content[0]?.text ?? "", /1\/1 件が完了/);
  assert.deepEqual(s.usages, [
    {
      kind: "subagent",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 0,
        totalTokens: 17,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
      note: "scout 調査",
    },
  ]);
  // 費用の合計（Runtime）も、今までどおり積む
  assert.equal(s.rt.childCost, 0.01);
});

test("subagent ツール: pi.appendUsage が失敗しても、子の結果は返す", async () => {
  const s = register({}, { appendUsageFails: true });
  const body = `
    console.log(JSON.stringify({ type: "message_end", message: {
      role: "assistant",
      content: [{ type: "text", text: "完了" }],
      provider: "opencode-go",
      model: "m",
      usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.01 } },
      stopReason: "stop",
    } }));
  `;
  const r = await withFakePi(body, () => s.run([{ agent: "scout", title: "調査", task: "x" }]));
  assert.match(r.content[0]?.text ?? "", /1\/1 件が完了/);
  assert.match(r.content[0]?.text ?? "", /完了/);
  assert.deepEqual(s.usages, []);
  // 記録に失敗しても、費用の合計は積む
  assert.equal(s.rt.childCost, 0.01);
});

test("subagent ツール: 未知の役割・件数の上限・セッションの合計の上限は、子を起動せずに断る", async () => {
  const a = register();
  assert.match((await a.run([task("nobody")]))?.content[0]?.text ?? "", /未知の役割: nobody/);
  assert.equal(a.rt.subagentSpawns, 0);

  const b = register();
  const nine = Array.from({ length: 9 }, () => task("scout"));
  assert.match((await b.run(nine))?.content[0]?.text ?? "", /一度に任せられるのは 8 件まで/);

  const c = register({ subagentSpawns: 63 });
  assert.match((await c.run([task("scout"), task("scout")]))?.content[0]?.text ?? "", /上限\(64\)/);
  assert.equal(c.rt.subagentSpawns, 63);
});

test("subagent ツール: 件数の上限(maxItems)は、登録時の設定 maxTasks から作る", () => {
  const schema = (t: RegisteredTool | undefined) =>
    (t?.parameters.properties.tasks as { maxItems?: number } | undefined)?.maxItems;
  assert.equal(schema(register().tools[0]), 8);
  const { config } = runtime();
  const three = register({ config: { ...config, subagent: { ...config.subagent, maxTasks: 3 } } });
  assert.equal(schema(three.tools[0]), 3);
});

test("subagent ツール: 中断済みなら、子を起動せず、通知もせずに、中断の結果を返す", async () => {
  const s = register();
  const controller = new AbortController();
  controller.abort();
  const r = await s.run([task("scout"), task("worker")], controller.signal);
  const details = r.details as ChildResult[];
  assert.equal(details.length, 2);
  assert.ok(details.every((d) => d.aborted && d.usage.turns === 0 && d.output === ""));
  assert.deepEqual(
    details.map((d) => d.agent),
    ["scout", "worker"],
  );
  assert.deepEqual(s.notified, []);
  assert.match(r.content[0]?.text ?? "", /0\/2 件が完了/);
  assert.match(r.content[0]?.text ?? "", /中断/);
});

const toolResult = (toolName: string, details: unknown) => ({
  type: "message",
  message: { role: "toolResult", toolName, content: [], details, isError: false },
});
const withCost = (cost: number): ChildResult => ({ ...blank(), usage: { ...emptyUsage(), cost } });

test("セッションの枝から、サブエージェントの件数と費用を数え直す", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "x" } },
    toolResult("subagent", [withCost(0.01), withCost(0.02)]),
    toolResult("subagent", undefined), // 断られた呼び出し(details が無い)は数えない
    toolResult("bash", [withCost(9)]), // ほかのツールは数えない
    { type: "custom", customType: "subagent", data: [withCost(9)] },
    toolResult("subagent", [withCost(0.03), { ...blank(), usage: undefined }, null]),
  ];
  const t = subagentTotals(entries);
  assert.equal(t.spawns, 5);
  assert.ok(Math.abs(t.cost - 0.06) < 1e-9);
  assert.deepEqual(subagentTotals([]), { spawns: 0, cost: 0 });
});

test("harness_review の結果（details.children）も、件数と費用に数え直す", () => {
  const entries = [
    toolResult("subagent", [withCost(0.01)]),
    toolResult("harness_review", { verdict: "approved", children: [withCost(0.02)] }),
    toolResult("harness_review", { verdict: "none", children: [withCost(0.03), withCost(0.04)] }),
    toolResult("harness_review", undefined), // 断られた・差分なし（details が無い）は数えない
    toolResult("harness_review", { verdict: "none" }), // children が無い
    toolResult("harness_review", [withCost(9)]), // 配列の details は subagent の形式。数えない
  ];
  const t = subagentTotals(entries);
  assert.equal(t.spawns, 4);
  assert.ok(Math.abs(t.cost - 0.1) < 1e-9);
});

test("subagent ツール: 件数と費用は、session_start・session_tree で枝から戻す", async () => {
  const s = register({ subagentSpawns: 40, childCost: 5 });
  await s.emit("session_start", [toolResult("subagent", [withCost(0.5), withCost(0.25)])]);
  assert.equal(s.rt.subagentSpawns, 2);
  assert.equal(s.rt.childCost, 0.75);
  await s.emit("session_tree", []);
  assert.equal(s.rt.subagentSpawns, 0);
  assert.equal(s.rt.childCost, 0);
});
