import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  askUserAnswer,
  askUserOptions,
  OTHER_OPTION,
} from "../agent/extensions/harness/flow/ask-user.ts";
import {
  type ItemInput,
  type Plan,
  pausePlan,
  proposePlan,
} from "../agent/extensions/harness/flow/plan.ts";
import {
  type FlowDeps,
  registerFlow,
  reviewBaseCandidates,
} from "../agent/extensions/harness/flow/register.ts";
import {
  buildRereviewNote,
  buildReviewTask,
  DIFF_CAP,
  reviewFeedback,
  truncateUtf8,
} from "../agent/extensions/harness/flow/review.ts";
import type { Runtime } from "../agent/extensions/harness/lib/runtime.ts";
import { DONE_MARKER } from "../agent/extensions/harness/output/done-marker.ts";
import { registerOutput } from "../agent/extensions/harness/output/register.ts";
import type { ChildResult } from "../agent/extensions/harness/subagent/child.ts";
import type { RunOutcome } from "../agent/extensions/harness/subagent/run.ts";
import { config, runtime } from "./harness-helpers.ts";

// registerFlow のハンドラ・ツール・コマンドを、偽物の pi と ctx で直接呼ぶ。
// 完了の合図（registerOutput）も同じ偽物に登録して、計画の状態とのつながりを確かめる

type Handler = (event: object, ctx: object) => Promise<unknown>;
type ToolResult = { content: { type: string; text: string }[]; details?: unknown };
type ParametersSchema = { properties?: Record<string, { description?: string }> };
interface Tool {
  name: string;
  description?: string;
  parameters?: ParametersSchema;
  execute: (
    id: string,
    params: object,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: object,
  ) => Promise<ToolResult>;
}
type Command = { handler: (args: string, ctx: object) => Promise<void> };
type Settle = { continue?: boolean; entries?: { customType?: string; content?: string }[] };

const tmp = mkdtempSync(path.join(os.tmpdir(), "harness-flow-test-"));

const ITEMS: ItemInput[] = [
  { id: "a", title: "A", acceptance: "テストが通る" },
  { id: "b", title: "B", acceptance: "README に書く", kind: "task" },
];

function confirmed(items = ITEMS): Plan {
  const r = proposePlan("目的", items, Date.now());
  assert.ok(r.ok);
  return { ...r.value, confirmed: true };
}

/** すべての項目が済んだ（a は保留、b は完了）計画 */
function completed(): Plan {
  const p = confirmed();
  return {
    ...p,
    items: p.items.map((i) =>
      i.id === "a"
        ? { ...i, status: "deferred" as const, reason: "sudo が必要" }
        : { ...i, status: "done" as const, evidence: "README.md:1" },
    ),
  };
}

/** `harness_review` の既定の要件になる、進行中の change 項目を持つ計画 */
function reviewPlan(): Plan {
  const p = confirmed();
  return {
    ...p,
    items: p.items.map((i) => (i.id === "a" ? { ...i, status: "in_progress" } : i)),
  };
}

const child = (over: Partial<ChildResult> = {}): ChildResult => ({
  agent: "reviewer",
  title: "独立レビュー",
  model: "m",
  output: "",
  exitCode: 0,
  stderr: "",
  usage: { turns: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
  aborted: false,
  timedOut: false,
  writable: false,
  ...over,
});

interface SetupOptions {
  rt?: Partial<Runtime>;
  /** select の答え（plan_propose の確認） */
  answer?: string;
  /** ask_user の select の答え（あれば answer より優先する） */
  selectAnswer?: (title: string, options: string[]) => string | undefined;
  /** ask_user の input の答え（未指定ならキャンセル） */
  inputAnswer?: string;
  /** 検証のコマンドの結果（コマンドごと） */
  bash?: (command: string, signal?: AbortSignal) => { isError: boolean; text: string };
  /** 作業ディレクトリに置くファイル */
  files?: Record<string, string>;
  /** git のリポジトリとして振る舞う（harness_review の差分を作る） */
  repo?: boolean;
  /** 未追跡ファイルの一覧（`git ls-files --others` の出力。`repo` のときだけ） */
  untracked?: string[];
  /** 追跡済みの変更ファイルの一覧（`git diff --name-only` の出力。`repo` のときだけ） */
  changed?: string[];
  /** 作業ディレクトリ（省略すると一時ディレクトリを作る） */
  cwd?: string;
  /** git のルート（`repo` のとき。省略すると cwd） */
  repoRoot?: string;
  /** `git ls-files --error-unmatch flake.nix` が成功する（repo のときだけ） */
  flakeTracked?: boolean;
  /** 個別の git コマンドの応答（未定義なら偽の既定の応答） */
  git?: (args: string[]) => { code: number; stdout: string } | undefined;
  review?: (signal?: AbortSignal) => RunOutcome;
  nix?: boolean;
}

function setup(o: SetupOptions = {}) {
  const cwd = o.cwd ?? mkdtempSync(path.join(tmp, "cwd-"));
  const agentDir = mkdtempSync(path.join(tmp, "agent-"));
  for (const [f, body] of Object.entries(o.files ?? {})) writeFileSync(path.join(cwd, f), body);

  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const appended: { type: string; data: unknown }[] = [];
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  let active = ["read", "bash", "edit", "write", "ask_user"];
  const pi = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerTool: (t: Tool) => tools.set(t.name, t),
    registerCommand: (name: string, c: Command) => commands.set(name, c),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
    sendMessage: (message: { customType: string; content: string }, options: unknown) =>
      sent.push({ message, options }),
    exec: async (cmd: string, args: string[]) => {
      if (cmd !== "git" || !o.repo)
        return { code: 1, stdout: "", stderr: "fatal: not a git repository" };
      const custom = o.git?.(args);
      if (custom) return { ...custom, stderr: "" };
      const a = args.join(" ");
      if (a === "rev-parse --show-toplevel")
        return { code: 0, stdout: `${o.repoRoot ?? cwd}\n`, stderr: "" };
      if (a === "rev-parse --verify HEAD")
        return { code: 0, stdout: "0000000000000000000000000000000000000000\n", stderr: "" };
      if (a.startsWith("diff --name-only --no-renames -z "))
        return {
          code: 0,
          stdout: (o.changed ?? []).map((f) => `${f}\0`).join(""),
          stderr: "",
        };
      if (a.startsWith("diff --stat")) return { code: 0, stdout: " a.ts | 1 +\n", stderr: "" };
      if (a.startsWith("diff ")) return { code: 0, stdout: "+const x = 1;\n", stderr: "" };
      if (a === "ls-files --error-unmatch flake.nix")
        return { code: o.flakeTracked ? 0 : 1, stdout: "", stderr: "" };
      if (a === "ls-files --others --exclude-standard -z")
        return {
          code: 0,
          stdout: (o.untracked ?? []).map((f) => `${f}\0`).join(""),
          stderr: "",
        };
      if (a.startsWith("ls-files")) return { code: 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
  } as unknown as ExtensionAPI;

  const rt = runtime({ agentDir, ...o.rt });
  const reviewTasks: string[] = [];
  const deps: FlowDeps = {
    nixOnPath: () => o.nix ?? false,
    runTasks: async (_pi, _rt, tasks, _ctx, signal) => {
      reviewTasks.push(...tasks.map((t) => t.task));
      return o.review?.(signal) ?? { kind: "ran", text: "", results: [child()] };
    },
  };
  registerOutput(pi, rt);
  registerFlow(pi, rt, deps);

  const notes: { text: string; level: string }[] = [];
  const selects: string[] = [];
  /** select に渡された選択肢（呼び出しごと） */
  const selectOptions: string[][] = [];
  /** input に渡されたタイトル（呼び出しごと） */
  const inputs: string[] = [];
  const executed: string[] = [];
  /** セッションの枝: 保存したエントリ（appendEntry）を、そのまま並べる */
  const branch = () => appended.map((e) => ({ type: "custom", customType: e.type, data: e.data }));
  const ctx = {
    hasUI: true,
    cwd,
    ui: {
      select: async (title: string, options: string[]) => {
        selects.push(title);
        selectOptions.push(options);
        // selectAnswer を渡したときは、その戻り値（キャンセルの undefined を含む）をそのまま使う
        if (o.selectAnswer) return o.selectAnswer(title, options);
        return o.answer ?? "確定する";
      },
      input: async (title: string) => {
        inputs.push(title);
        return o.inputAnswer;
      },
      notify: (text: string, level: string) => notes.push({ text, level }),
      setStatus: () => {},
      setWidget: () => {},
    },
    sessionManager: { getBranch: branch, getSessionId: () => "s" },
    executeTool: async (
      _name: string,
      args: { command: string },
      opts?: { signal?: AbortSignal },
    ) => {
      executed.push(args.command);
      const r = o.bash?.(args.command, opts?.signal) ?? { isError: false, text: "ok" };
      return { isError: r.isError, result: { content: [{ type: "text", text: r.text }] } };
    },
  };

  const emit = async (name: string, event: object) => {
    let last: unknown;
    for (const h of handlers.get(name) ?? []) {
      const r = await h(event, ctx);
      if (r !== undefined) last = r;
    }
    return last;
  };
  const tool = (name: string, params: object = {}, signal?: AbortSignal) => {
    const t = tools.get(name);
    assert.ok(t, name);
    return t.execute("id", params, signal, undefined, ctx);
  };
  const toolText = async (name: string, params: object = {}, signal?: AbortSignal) =>
    (await tool(name, params, signal)).content.map((c) => c.text).join("\n");
  const command = (name: string, args: string) =>
    (commands.get(name) as Command).handler(args, ctx);
  /** ユーザーの依頼で実行が始まる */
  const start = () => emit("before_agent_start", { messageType: "user", prompt: "依頼" });
  const settle = (outcome = "completed") =>
    emit("agent_before_settle", { outcome, entries: [] }) as Promise<Settle | undefined>;
  /** 成果物を作る操作（write）の成功を、完了の合図の判定に流す */
  let seq = 0;
  const write = async () => {
    const toolCallId = `w${++seq}`;
    await emit("tool_execution_start", { toolCallId, toolName: "write", args: {} });
    await emit("tool_execution_end", { toolCallId, toolName: "write", isError: false });
  };
  /** 最終応答。完了の合図が付いたか */
  const finalLineAdded = async () => {
    const r = (await emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "報告" }], stopReason: "stop" },
    })) as { message: { content: { text: string }[] } } | undefined;
    return (r?.message.content.at(-1)?.text.trimStart().split("\n")[0] ?? "") === DONE_MARKER;
  };
  const lastSaved = () =>
    appended.filter((e) => e.type === "harness-plan").at(-1)?.data as Plan | null | undefined;
  return {
    rt,
    ctx,
    emit,
    tool,
    toolText,
    command,
    start,
    settle,
    write,
    finalLineAdded,
    lastSaved,
    appended,
    sent,
    notes,
    selects,
    selectOptions,
    inputs,
    executed,
    agentDir,
    reviewTasks,
    hasAskUser: () => active.includes("ask_user"),
    active: () => active,
    setActive: (names: string[]) => {
      active = names;
    },
    descriptionOf: (name: string) => tools.get(name)?.description ?? "",
    parameterDescription: (name: string, prop: string) =>
      tools.get(name)?.parameters?.properties?.[prop]?.description ?? "",
    /** 保存済みの計画として枝に置き、session_start で復元する（ツール一覧も決め直す） */
    restoreWith: async (plan: Plan) => {
      appended.push({ type: "harness-plan", data: plan });
      await emit("session_start", { reason: "resume" });
    },
  };
}

// ---- 1. 完了報告は 1 回だけ（報告済みを計画に保存する）----

test("完了報告: plan_report で報告済みを保存し、次の依頼・再開のあとも完了の促しを出さない", async () => {
  const h = setup({ rt: { plan: completed() } });
  await h.start();
  const report = await h.toolText("plan_report");
  assert.match(report, /# 完了報告: 目的/);
  assert.equal(h.lastSaved()?.reported, true);
  assert.equal(h.rt.plan?.reported, true);
  // 報告した依頼の最終応答には、合図が付く
  assert.equal(await h.finalLineAdded(), true);
  assert.equal(await h.settle(), undefined);

  // 次の依頼（「ありがとう」）: 促さない。合図も付かない
  await h.start();
  assert.equal(await h.settle(), undefined);
  assert.equal(await h.finalLineAdded(), false);

  // 再開（session_start）・ツリーの移動（session_tree）: 保存から戻し、促さない
  await h.emit("session_start", { reason: "resume" });
  assert.equal(h.rt.plan?.reported, true);
  await h.start();
  assert.equal(await h.settle(), undefined);
  await h.emit("session_tree", {});
  await h.start();
  assert.equal(await h.settle(), undefined);
});

test("完了報告: 完了していて未報告なら 1 回だけ促し、無視されても繰り返さない", async () => {
  const h = setup({ rt: { plan: completed() } });
  await h.start();
  const first = await h.settle();
  assert.equal(first?.continue, true);
  assert.equal(first?.entries?.at(-1)?.customType, "harness-complete");
  assert.equal(await h.settle(), undefined);
  await h.start();
  assert.equal(await h.settle(), undefined);
  // 報告していなければ、合図の「計画の完了」にはならない
  assert.equal(await h.finalLineAdded(), false);
});

test("完了報告: 完了の促しのあとに plan_add_item で項目を足し、完了したら改めて促す", async () => {
  const h = setup({ rt: { plan: completed() } });
  await h.start();
  const first = await h.settle();
  assert.equal(first?.entries?.at(-1)?.customType, "harness-complete");
  await h.toolText("plan_add_item", {
    id: "c",
    title: "追加作業",
    acceptance: "確認する",
    kind: "task",
  });
  await h.toolText("plan_update", { id: "c", status: "done", evidence: "x" });
  const again = await h.settle();
  assert.equal(again?.continue, true);
  assert.equal(again?.entries?.at(-1)?.customType, "harness-complete");
});

test("完了報告: plan_report のあとに plan_add_item で項目を足すと、完了の合図の条件を戻す", async () => {
  const h = setup({ rt: { plan: completed() } });
  await h.start();
  await h.toolText("plan_report");
  assert.equal(h.rt.planCompleted, true);
  await h.toolText("plan_add_item", {
    id: "c",
    title: "追加作業",
    acceptance: "確認する",
    kind: "task",
  });
  assert.equal(h.rt.planCompleted, false);
  await h.toolText("plan_update", { id: "c", status: "done", evidence: "x" });
  const again = await h.settle();
  assert.equal(again?.continue, true);
  assert.equal(again?.entries?.at(-1)?.customType, "harness-complete");
});

test("完了報告: 完了後に deferred の項目を in_progress に戻すと、完了の促しと完了の合図の条件を戻す", async () => {
  const h = setup({ rt: { plan: completed() } });
  await h.start();
  const first = await h.settle();
  assert.equal(first?.entries?.at(-1)?.customType, "harness-complete");
  await h.toolText("plan_update", { id: "a", status: "in_progress" });
  assert.equal(h.rt.planCompleted, false);
  const cont = await h.settle();
  assert.equal(cont?.continue, true);
  assert.equal(cont?.entries?.at(-1)?.customType, "harness-continue");
  await h.toolText("plan_update", { id: "a", status: "deferred", reason: "sudo が必要" });
  const again = await h.settle();
  assert.equal(again?.continue, true);
  assert.equal(again?.entries?.at(-1)?.customType, "harness-complete");

  // plan_report のあとでも同じ（rt.planCompleted を戻す）
  const h2 = setup({ rt: { plan: completed() } });
  await h2.start();
  await h2.toolText("plan_report");
  assert.equal(h2.rt.planCompleted, true);
  await h2.toolText("plan_update", { id: "a", status: "in_progress" });
  assert.equal(h2.rt.planCompleted, false);
  await h2.toolText("plan_update", { id: "a", status: "deferred", reason: "sudo が必要" });
  const s2 = await h2.settle();
  assert.equal(s2?.continue, true);
  assert.equal(s2?.entries?.at(-1)?.customType, "harness-complete");
});

test("完了報告: 項目が残っていれば断り、報告済みにしない", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  assert.match(await h.toolText("plan_report"), /未着手・進行中の項目が残っています/);
  assert.equal(h.rt.plan?.reported, undefined);
  assert.equal(h.rt.planCompleted, false);
});

// ---- 2・3. 差し戻しの数え方（harness_verify・harness_review から）----

const pkg = { "package.json": '{"scripts":{"check":"biome check ."}}' };

test("harness_verify: 失敗は差し戻しに数える。進行中の項目が無ければ、次に取り組む項目に数える", async () => {
  const h = setup({
    rt: { plan: confirmed() },
    files: pkg,
    bash: () => ({ isError: true, text: "落ちた" }),
  });
  const msg = await h.toolText("harness_verify");
  assert.match(msg, /検証に失敗しました/);
  assert.deepEqual(h.executed, ["npm run check"]);
  const p = h.lastSaved();
  assert.equal(p?.verifications.at(-1)?.ok, false);
  assert.deepEqual(
    p?.items.map((i) => i.cycles),
    [1, 0],
  );
  // 累計 3 回で未完了にして、次へ進む
  await h.toolText("harness_verify");
  const third = await h.toolText("harness_verify");
  assert.match(third, /項目 a は、3 周で収まらなかったため、未完了にしました/);
  assert.equal(h.rt.plan?.items[0]?.status, "unfinished");
});

test("harness_verify: 成功は差し戻しに数えない", async () => {
  const h = setup({ rt: { plan: confirmed() }, files: pkg });
  assert.match(await h.toolText("harness_verify"), /検証に成功しました/);
  assert.equal(h.rt.plan?.verifications.at(-1)?.ok, true);
  assert.deepEqual(
    h.rt.plan?.items.map((i) => i.cycles),
    [0, 0],
  );
});

test("harness_verify: 失敗時にモデルへ返す出力は末尾 4000 文字まで、計画に保存する summary は 300 文字のまま", async () => {
  const output = `${"x".repeat(1500)}MID_MARKER${"y".repeat(3000)}TAIL`;
  const h = setup({
    rt: { plan: confirmed() },
    files: pkg,
    bash: () => ({ isError: true, text: output }),
  });
  const msg = await h.toolText("harness_verify");
  assert.ok(msg.includes("MID_MARKER"), "600 文字では切られていた部分もモデルに返す");
  assert.ok(msg.includes("TAIL"));
  const saved = h.rt.plan?.verifications.at(-1)?.summary ?? "";
  assert.equal(saved.length, 301);
  assert.ok(saved.startsWith("…"));
  assert.ok(!saved.includes("MID_MARKER"));
  assert.ok(saved.endsWith("TAIL"));
});

test("harness_verify: 指紋は検証コマンドの実行後に取り、コマンドが作ったファイルがあってもそのあと done にできる", async () => {
  const cwd = mkdtempSync(path.join(tmp, "verify-gen-"));
  const h = setup({
    cwd,
    rt: { plan: confirmed([{ id: "a", title: "A", acceptance: "ビルドが通る" }]) },
    files: pkg,
    repo: true,
    git: (args) => {
      if (args.join(" ") === "ls-files --cached --others --exclude-standard -z")
        return { code: 0, stdout: "generated.txt\0" };
      return undefined;
    },
    bash: () => {
      writeFileSync(path.join(cwd, "generated.txt"), "生成物");
      return { isError: false, text: "ok" };
    },
  });
  assert.match(await h.toolText("harness_verify"), /検証に成功しました/);
  const msg = await h.toolText("plan_update", { id: "a", status: "done", evidence: "build" });
  assert.match(msg, /更新しました/);
  assert.equal(h.rt.plan?.items[0]?.status, "done");
});

test("harness_verify: 検証コマンドが無いとき、計画が無ければ記録せず、あれば未検証として記録する", async () => {
  const none = setup();
  const msg = await none.toolText("harness_verify");
  assert.match(msg, /計画がないため記録しませんでした/);
  assert.match(msg, /\.harness\/verify\.json/);
  assert.equal(none.appended.length, 0);

  const h = setup({ rt: { plan: confirmed() } });
  const recorded = await h.toolText("harness_verify");
  assert.match(recorded, /未検証\*\*として記録しました/);
  assert.equal(h.rt.plan?.verifications.at(-1)?.unverified, true);
});

test("harness_verify: 中断は記録するが、成功にも差し戻しにもしない", async () => {
  // 実行前に中断済み: コマンドを実行しない
  const before = setup({ rt: { plan: confirmed() }, files: pkg });
  const ac = new AbortController();
  ac.abort();
  assert.match(await before.toolText("harness_verify", {}, ac.signal), /中断されました/);
  assert.deepEqual(before.executed, []);
  const v = before.rt.plan?.verifications.at(-1);
  assert.equal(v?.ok, false);
  assert.equal(v?.aborted, true);
  assert.deepEqual(
    before.rt.plan?.items.map((i) => i.cycles),
    [0, 0],
  );

  // 実行中に中断（コマンドは中断のエラーで返る）
  const during = new AbortController();
  const h = setup({
    rt: { plan: confirmed() },
    files: pkg,
    bash: () => {
      during.abort();
      return { isError: true, text: "aborted" };
    },
  });
  await h.toolText("harness_verify", {}, during.signal);
  assert.equal(h.rt.plan?.verifications.at(-1)?.aborted, true);
  assert.equal(h.rt.plan?.items[0]?.cycles, 0);
});

test("harness_verify: verify.json が無く、追跡済みの flake.nix と nix があれば nix develop -c で実行する", async () => {
  const flake = { ...pkg, "flake.nix": "{}" };
  const h = setup({
    rt: { plan: confirmed() },
    files: flake,
    nix: true,
    repo: true,
    flakeTracked: true,
  });
  await h.toolText("harness_verify");
  assert.deepEqual(h.executed, ["nix develop -c npm run check"]);
  // 追跡されていない flake.nix・git の外では包まない
  const untracked = setup({ files: flake, nix: true, repo: true, flakeTracked: false });
  await untracked.toolText("harness_verify");
  assert.deepEqual(untracked.executed, ["npm run check"]);
  const outside = setup({ files: flake, nix: true });
  await outside.toolText("harness_verify");
  assert.deepEqual(outside.executed, ["npm run check"]);
  // verify.json に書かれたコマンドは、そのまま実行する
  const explicit = setup({ files: flake, nix: true, repo: true, flakeTracked: true });
  mkdirSync(path.join(explicit.ctx.cwd, ".harness"));
  writeFileSync(
    path.join(explicit.ctx.cwd, ".harness", "verify.json"),
    '{"commands":["make check"]}',
  );
  await explicit.toolText("harness_verify");
  assert.deepEqual(explicit.executed, ["make check"]);
});

test("harness_verify: cwd が git ルートと違うときは cd してから実行し、記録は元のコマンドのまま", async () => {
  const root = mkdtempSync(path.join(tmp, "root-"));
  const sub = path.join(root, "sub");
  mkdirSync(sub);
  writeFileSync(path.join(root, "package.json"), pkg["package.json"]);
  const h = setup({ rt: { plan: confirmed() }, cwd: sub, repo: true, repoRoot: root });
  await h.toolText("harness_verify");
  assert.deepEqual(h.executed, [`cd '${root}' && npm run check`]);
  assert.equal(h.rt.plan?.verifications.at(-1)?.command, "npm run check");
});

const ran = (...results: ChildResult[]): RunOutcome => ({ kind: "ran", text: "結果", results });

test("harness_review: 却下だけを差し戻しに数え、判定なし（マーカーなし・失敗・時間切れ）は数えない", async () => {
  const cases: {
    name: string;
    result: ChildResult;
    approved: boolean;
    cycles: number;
    undetermined: boolean;
  }[] = [
    {
      name: "却下",
      result: child({ output: "指摘\n<disapproved/>" }),
      approved: false,
      cycles: 1,
      undetermined: false,
    },
    {
      name: "承認",
      result: child({ output: "なし\n<approved/>" }),
      approved: true,
      cycles: 0,
      undetermined: false,
    },
    {
      name: "マーカーなし",
      result: child({ output: "見ました" }),
      approved: false,
      cycles: 0,
      undetermined: true,
    },
    {
      name: "子の失敗",
      result: child({ output: "<disapproved/>", exitCode: 1 }),
      approved: false,
      cycles: 0,
      undetermined: true,
    },
    {
      name: "時間切れ",
      result: child({ timedOut: true }),
      approved: false,
      cycles: 0,
      undetermined: true,
    },
    {
      name: "子の中断",
      result: child({ aborted: true }),
      approved: false,
      cycles: 0,
      undetermined: true,
    },
  ];
  for (const c of cases) {
    const h = setup({ rt: { plan: reviewPlan() }, repo: true, review: () => ran(c.result) });
    const r = await h.tool("harness_review");
    const rec = h.rt.plan?.reviews.at(-1);
    assert.equal(rec?.approved, c.approved, c.name);
    assert.equal(rec?.undetermined === true, c.undetermined, c.name);
    assert.equal(h.rt.plan?.items[0]?.cycles, c.cycles, c.name);
    assert.ok(r.details, c.name); // 子の結果は details に残す（件数・費用の数え直し）
  }
});

test("harness_review: 呼び出しの中断（signal.aborted）は、出力に却下があっても数えない", async () => {
  const ac = new AbortController();
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    review: () => {
      ac.abort();
      return ran(child({ output: "<disapproved/>" }));
    },
  });
  const msg = await h.toolText("harness_review", {}, ac.signal);
  assert.match(msg, /判定を得られませんでした/);
  assert.equal(h.rt.plan?.reviews.at(-1)?.undetermined, true);
  assert.equal(h.rt.plan?.items[0]?.cycles, 0);
});

test("harness_review: git のリポジトリの外では、deferred の案内を返す", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  const msg = await h.toolText("harness_review");
  assert.match(msg, /git のリポジトリの外では、差分を作れません/);
  assert.match(msg, /deferred（理由: cwd が git リポジトリの外で独立レビューできない）/);
  assert.equal(h.rt.plan?.reviews.length, 0);
});

test("harness_review: 既定の要件は、in_progress・done の kind: change だけ（未着手・task は渡さない）", async () => {
  const r = proposePlan(
    "目的",
    [
      { id: "done", title: "完了した変更", acceptance: "完了の条件" },
      { id: "wip", title: "進行中の変更", acceptance: "進行中の条件" },
      { id: "todo", title: "未着手の変更", acceptance: "未着手の条件" },
      { id: "pr", title: "PR を作る", acceptance: "PR がある", kind: "task" },
      { id: "research", title: "調査", acceptance: "調べた", kind: "task" },
    ],
    Date.now(),
  );
  assert.ok(r.ok);
  const statuses: Record<string, Plan["items"][number]["status"]> = {
    done: "done",
    wip: "in_progress",
    todo: "pending",
    pr: "in_progress",
    research: "done",
  };
  const plan: Plan = {
    ...r.value,
    confirmed: true,
    items: r.value.items.map((i) => ({ ...i, status: statuses[i.id] ?? i.status })),
  };
  const h = setup({ rt: { plan }, repo: true });
  await h.toolText("harness_review");
  const task = h.reviewTasks[0] ?? "";
  assert.match(task, /- done: 完了した変更\n {2}完了条件: 完了の条件/);
  assert.match(task, /- wip: 進行中の変更\n {2}完了条件: 進行中の条件/);
  assert.doesNotMatch(task, /未着手の変更/);
  assert.doesNotMatch(task, /PR を作る/);
  assert.doesNotMatch(task, /調査/);
});

test("harness_review: 既定の要件に該当が無いときは、in_progress にするか requirements を渡すよう返す", async () => {
  const plan = confirmed([
    { id: "todo", title: "未着手", acceptance: "未着手の条件" },
    { id: "pr", title: "PR を作る", acceptance: "PR がある", kind: "task" },
  ]);
  const h = setup({ rt: { plan }, repo: true });
  const msg = await h.toolText("harness_review");
  assert.match(msg, /レビュー対象の要件がありません/);
  assert.match(msg, /in_progress/);
  assert.match(msg, /requirements/);
  assert.equal(h.reviewTasks.length, 0);
});

test("harness_review: 計画が無く requirements も無いときは、in_progress の案内を出さない", async () => {
  const h = setup({ repo: true });
  const msg = await h.toolText("harness_review");
  assert.match(msg, /レビュー対象の要件がありません。requirements を渡してください。/);
  assert.doesNotMatch(msg, /in_progress/);
  assert.equal(h.reviewTasks.length, 0);
});

test("harness_review: 起動を断られたら、記録も差し戻しもしない", async () => {
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    review: () => ({ kind: "refused", text: "上限" }),
  });
  assert.match(await h.toolText("harness_review"), /レビューを実行できません/);
  assert.equal(h.rt.plan?.reviews.length, 0);
  assert.equal(h.rt.plan?.items[0]?.cycles, 0);
});

test("harness_review: 未追跡のバイナリと秘密ファイルは、本文を載せずパスの案内だけを差分に含める", async () => {
  const h = setup({ rt: { plan: reviewPlan() }, repo: true, untracked: ["img.png", ".env"] });
  writeFileSync(path.join(h.ctx.cwd, "img.png"), Buffer.from([0x89, 0x50, 0x0a, 0x00, 0x01]));
  writeFileSync(path.join(h.ctx.cwd, ".env"), "API_KEY=secret-value\n");
  const r = await h.tool("harness_review");
  assert.ok(r.content.length > 0);
  const task = h.reviewTasks[0] ?? "";
  assert.match(task, /\+\+\+ 新規ファイル（バイナリ）: img\.png/);
  assert.match(task, /\+\+\+ 新規ファイル（秘密情報のため本文は省略）: \.env/);
  assert.ok(!task.includes("secret-value"));
  assert.ok(!task.includes("API_KEY"));
  assert.ok(!task.includes("\0"));
});

test("harness_review: 未追跡ファイルは先頭 20KB バイトだけを読んで差分に含める", async () => {
  const h = setup({ rt: { plan: reviewPlan() }, repo: true, untracked: ["big.txt"] });
  const head = "a".repeat(20000);
  writeFileSync(path.join(h.ctx.cwd, "big.txt"), `${head}TAIL_MARKER_AFTER_20KB`);
  await h.tool("harness_review");
  const task = h.reviewTasks[0] ?? "";
  assert.ok(task.includes(head));
  assert.ok(!task.includes("TAIL_MARKER_AFTER_20KB"));
});

test("harness_review: 未追跡のシンボリックリンクはリンク先を読まず本文を省略する", async () => {
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    untracked: ["config-link", "normal.txt"],
  });
  writeFileSync(path.join(h.ctx.cwd, ".env"), "SECRET_LINK_MARKER=secret-value\n");
  symlinkSync(".env", path.join(h.ctx.cwd, "config-link"));
  writeFileSync(path.join(h.ctx.cwd, "normal.txt"), "NORMAL_UNTRACKED_BODY\n");
  await h.tool("harness_review");
  const task = h.reviewTasks[0] ?? "";
  assert.ok(!task.includes("SECRET_LINK_MARKER"));
  assert.ok(!task.includes("secret-value"));
  assert.match(task, /\+\+\+ 新規ファイル（シンボリックリンク）: config-link/);
  assert.match(task, /## 本文を省略したファイル/);
  assert.match(task, /- config-link: シンボリックリンクのため本文は省略/);
  assert.ok(task.includes("+NORMAL_UNTRACKED_BODY"));
});

test("harness_review: 未追跡ファイルは名前を差分の切り詰めと独立に渡し、秘密・バイナリ・51 件目以降は省略理由つきで渡す", async () => {
  const normal = Array.from({ length: 49 }, (_, i) => `f${i}.txt`);
  // 先頭 50 件に秘密とバイナリを入れ、51 件目以降に通常ファイルを置く
  const untracked = [...normal.slice(0, 47), ".env", "img.png", ...normal.slice(47), "last.txt"];
  const h = setup({ rt: { plan: reviewPlan() }, repo: true, untracked });
  for (const file of [...normal, "last.txt"])
    writeFileSync(path.join(h.ctx.cwd, file), `BODY_${file}\n`);
  writeFileSync(path.join(h.ctx.cwd, ".env"), "API_KEY=secret-value\n");
  writeFileSync(path.join(h.ctx.cwd, "img.png"), Buffer.from([0x89, 0x50, 0x0a, 0x00, 0x01]));
  await h.tool("harness_review");
  const task = h.reviewTasks[0] ?? "";
  assert.match(task, /## 新規ファイル（未追跡・ステージ済み）/);
  assert.match(task, /- last\.txt/);
  assert.match(task, /## 本文を省略したファイル/);
  assert.match(task, /- \.env: 秘密情報のため本文は省略/);
  assert.match(task, /- img\.png: バイナリのため本文は省略/);
  assert.match(task, /- last\.txt: .*50 件/);
  assert.ok(task.includes("+BODY_f0.txt"));
  assert.ok(!task.includes("BODY_last.txt"));
  assert.ok(!task.includes("secret-value"));
  assert.ok(!task.includes("API_KEY"));
});

test("harness_review: 追跡済み・ステージ済みの秘密ファイルは本文を送らず、名前と省略理由だけを渡す", async () => {
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    git: (args) => {
      const a = args.join(" ");
      if (a === "diff --name-only --no-renames -z HEAD")
        return { code: 0, stdout: ".env\0app.ts\0" };
      if (a === "diff --stat HEAD -- . :(exclude,literal).env")
        return { code: 0, stdout: " app.ts | 1 +\n" };
      if (a === "diff HEAD -- . :(exclude,literal).env")
        return { code: 0, stdout: "+const x = 1;\n" };
      if (a.startsWith("diff --stat")) return { code: 0, stdout: " .env | 1 +\n app.ts | 1 +\n" };
      if (a.startsWith("diff ")) return { code: 0, stdout: "+API_KEY=secret-value\n" };
      return undefined;
    },
  });
  await h.tool("harness_review");
  const task = h.reviewTasks[0] ?? "";
  assert.ok(!task.includes("secret-value"));
  assert.ok(!task.includes("API_KEY"));
  assert.match(task, /## 本文を省略したファイル/);
  assert.match(task, /- \.env: 秘密ファイルのため本文は省略/);
  assert.ok(task.includes("app.ts"));
});

test("ループ: 検証の記録が増えるだけでは進捗にならず、上限で止めて保存する", async () => {
  // 中断した検証を繰り返す（差し戻しにも数えない）→ 項目の状態が変わらないので、無進捗で止まる
  const h = setup({ rt: { plan: confirmed() }, files: pkg });
  const ac = new AbortController();
  ac.abort();
  const stops: (Settle | undefined)[] = [];
  for (let i = 0; i < config.flow.maxNoProgress + 1; i++) {
    await h.toolText("harness_verify", {}, ac.signal);
    stops.push(await h.settle());
  }
  assert.equal(stops.at(-1), undefined);
  assert.ok(stops.slice(0, -1).every((s) => s?.continue === true));
  assert.equal(h.lastSaved()?.paused, true);
  assert.match(h.lastSaved()?.pausedReason ?? "", /進捗のないまま/);
  assert.equal(h.notes.at(-1)?.level, "warning");
  assert.ok(h.hasAskUser()); // 止めた計画では、ask_user が戻る
});

test("ループ: 継続の回数の上限で止めたら、一時停止を保存して通知する", async () => {
  const plan = { ...confirmed(), continuations: config.flow.maxContinuations };
  const h = setup({ rt: { plan } });
  assert.equal(await h.settle(), undefined);
  assert.equal(h.lastSaved()?.paused, true);
  assert.match(h.lastSaved()?.pausedReason ?? "", /継続の上限/);
  assert.match(h.notes.at(-1)?.text ?? "", /\/plan resume/);
});

test("ループ: 未完了の間は継続を要求し、メッセージに「着手時に in_progress」を書く", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  const r = await h.settle();
  assert.equal(r?.continue, true);
  assert.equal(r?.entries?.at(-1)?.customType, "harness-continue");
  const content = r?.entries?.at(-1)?.content ?? "";
  assert.match(content, /着手するときは、先に plan_update で in_progress/);
  assert.match(
    content,
    /検証\(harness_verify\)と必要な独立レビュー\(harness_review\)を済ませてから commit し\(1 コミット = 1 つの目的\)、harness_pr_create で PR を作る/,
  );
  assert.doesNotMatch(content, /先に commit を済ませ/);
  assert.match(content, /作業ブランチへの通常の git push は許可されている/);
  assert.match(content, /bash の gh pr は使わない/);
  assert.doesNotMatch(content, /gh pr \/ git push/);
  assert.equal(h.lastSaved()?.continuations, 1);
});

// ---- 7. エラーで終わった実行 ----

test("agent_before_settle: outcome が error なら継続せず、計画を一時停止にして通知する", async () => {
  const h = setup();
  await h.restoreWith(confirmed());
  assert.ok(!h.hasAskUser());
  assert.equal(await h.settle("error"), undefined);
  assert.equal(h.lastSaved()?.paused, true);
  assert.equal(h.lastSaved()?.pausedReason, "エラーで終了");
  assert.equal(h.notes.at(-1)?.level, "warning");
  assert.ok(h.hasAskUser());
  // 完了済みの計画では、完了の促しも出さない（保存もしない）
  const done = setup({ rt: { plan: completed() } });
  assert.equal(await done.settle("error"), undefined);
  assert.equal(done.appended.length, 0);
});

// ---- Esc・/plan ----

test("session_start・session_tree の復元で mergeRequested / mergeDeclined を戻し、harness_pr_merge を外す", async () => {
  for (const event of ["session_start", "session_tree"]) {
    const h = setup();
    h.setActive(["read", "bash", "ask_user", "harness_pr_merge"]);
    h.rt.mergeRequested = true;
    h.rt.mergeDeclined = true;
    await h.emit(event, {});
    assert.equal(h.rt.mergeRequested, false, event);
    assert.equal(h.rt.mergeDeclined, false, event);
    assert.ok(!h.active().includes("harness_pr_merge"), event);
  }
});

test("ask_user の説明は、確定して自律で進めている間は使えず、一時停止中は使えると書く", () => {
  const h = setup();
  assert.match(
    h.descriptionOf("ask_user"),
    /計画が確定して自律で進めている間はこのツールは使えない（一時停止中は使える）。確定後は質問せずに進める。$/,
  );
});

test("ask_user の options の説明は、その他を自動で足すので含めないことと、省略すると自由入力を書く", () => {
  const h = setup();
  assert.equal(
    h.parameterDescription("ask_user", "options"),
    "選択肢。「その他（自由入力）」はハーネスが自動で足すので、選択肢に含めない。省略すると自由入力",
  );
});

test("agent_settled: Esc で中断したら一時停止にし、ask_user を戻す", async () => {
  const h = setup();
  await h.restoreWith(confirmed());
  assert.ok(!h.hasAskUser());
  await h.emit("agent_settled", { aborted: false });
  assert.equal(h.appended.length, 1);
  await h.emit("agent_settled", { aborted: true });
  assert.equal(h.lastSaved()?.paused, true);
  assert.equal(h.lastSaved()?.pausedReason, "中断(Esc)");
  assert.ok(h.hasAskUser());
  // 一時停止中は継続しない
  assert.equal(await h.settle(), undefined);
});

test("一時停止中の計画でも、全項目が済んだら完了報告を促す", async () => {
  const h = setup({
    rt: { plan: { ...completed(), paused: true, pausedReason: "ユーザーが止めました" } },
  });
  const r = await h.settle();
  assert.equal(r?.continue, true);
  assert.equal(r?.entries?.at(-1)?.customType, "harness-complete");
});

test("/plan stop・resume: 止めると ask_user が戻り、再開すると外して続きを促す", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  await h.emit("session_start", { reason: "startup" }); // 保存が無い枝 → 計画なし
  assert.equal(h.rt.plan, undefined);
  h.rt.plan = confirmed();

  await h.command("plan", "stop");
  assert.equal(h.lastSaved()?.paused, true);
  assert.ok(h.hasAskUser());

  await h.command("plan", "resume");
  assert.equal(h.lastSaved()?.paused, false);
  assert.ok(!h.hasAskUser());
  assert.equal(h.sent.at(-1)?.message.customType, "harness-continue");
  assert.deepEqual(h.sent.at(-1)?.options, { triggerTurn: true });

  // 済んだ計画は再開しない
  const done = setup({ rt: { plan: completed() } });
  await done.command("plan", "resume");
  assert.equal(done.sent.length, 0);
  assert.match(done.notes.at(-1)?.text ?? "", /すべて済んでいます/);

  // 済んだ計画は停止もしない
  const doneStop = setup({ rt: { plan: completed() } });
  await doneStop.command("plan", "stop");
  assert.equal(doneStop.appended.length, 0);
  assert.match(doneStop.notes.at(-1)?.text ?? "", /すべて済んでいます/);
});

test("/plan clear: 計画を破棄して保存し、ask_user を戻し、状態の差し込みをやめる（復元しても戻らない）", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  await h.emit("session_start", { reason: "startup" });
  h.rt.plan = confirmed();
  await h.command("plan", "stop");
  await h.command("plan", "clear");
  assert.equal(h.rt.plan, undefined);
  assert.equal(h.lastSaved(), null);
  assert.ok(h.hasAskUser());
  assert.equal(await h.start(), undefined);
  assert.equal(await h.settle(), undefined);
  await h.emit("session_start", { reason: "resume" });
  assert.equal(h.rt.plan, undefined);
  // 計画が無ければ、何もしない
  await h.command("plan", "clear");
  assert.match(h.notes.at(-1)?.text ?? "", /計画はありません/);
});

// ---- 4. 止めた計画と、完了の合図・置き換えの確認 ----

test("完了の合図: 一時停止中・計画なし・報告済みの完了計画なら write の成功で付く。自律中と未報告の完了計画では付かない", async () => {
  const cases: [string, Plan | undefined, boolean][] = [
    ["自律で進行中", confirmed(), false],
    ["一時停止中", pausePlan(confirmed(), "ユーザーが止めました"), true],
    ["計画なし", undefined, true],
    ["完了済み（報告済み）", { ...completed(), reported: true }, true],
    ["完了済み（未報告）", completed(), false],
  ];
  for (const [name, plan, expected] of cases) {
    const h = setup({ rt: { plan } });
    await h.start();
    await h.write();
    assert.equal(await h.finalLineAdded(), expected, name);
  }
});

test("plan_update: 並列に呼んでも、待ちの間に保存された更新を古い計画で上書きしない", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  await Promise.all([
    h.toolText("plan_update", { id: "a", status: "in_progress" }),
    h.toolText("plan_update", { id: "b", status: "in_progress" }),
  ]);
  assert.deepEqual(
    h.rt.plan?.items.map((i) => i.status),
    ["in_progress", "in_progress"],
  );
  assert.deepEqual(
    h.lastSaved()?.items.map((i) => i.status),
    ["in_progress", "in_progress"],
  );
});

test("plan_add_item: 確定した計画に項目を足し、チェックリストを返す。重複・未確定を拒否する", async () => {
  const h = setup({ rt: { plan: { ...confirmed(), reported: true } } });
  const msg = await h.toolText("plan_add_item", {
    id: "c",
    title: "追加作業",
    acceptance: "確認する",
    kind: "task",
    review: true,
  });
  assert.match(msg, /項目を追加しました/);
  assert.match(msg, /\[ \] c: 追加作業/);
  const added = h.lastSaved();
  assert.equal(added?.items.at(-1)?.id, "c");
  assert.equal(added?.items.at(-1)?.kind, "task");
  assert.equal(added?.items.at(-1)?.review, true);
  assert.equal(added?.reported, false);

  const dup = await h.toolText("plan_add_item", { id: "a", title: "重複", acceptance: "x" });
  assert.match(dup, /重複/);
  assert.equal(h.lastSaved()?.items.length, 3);

  const unconfirmed = proposePlan("g", ITEMS, Date.now());
  assert.ok(unconfirmed.ok);
  const h2 = setup({ rt: { plan: unconfirmed.value } });
  assert.match(
    await h2.toolText("plan_add_item", { id: "c", title: "C", acceptance: "x" }),
    /確定/,
  );
});

test("plan_add_item: merge: true で既存項目の末尾にマージ項目を足し、既存のマージ項目があれば拒否する", async () => {
  const h = setup({ rt: { plan: confirmed() } });
  const msg = await h.toolText("plan_add_item", {
    id: "merge",
    title: "マージする",
    acceptance: "マージ済み",
    kind: "task",
    merge: true,
  });
  assert.match(msg, /項目を追加しました/);
  assert.match(msg, /\[マージ\]/);
  const added = h.lastSaved();
  assert.equal(added?.items.at(-1)?.id, "merge");
  assert.equal(added?.items.at(-1)?.merge, true);
  const length = added?.items.length;

  const reject = await h.toolText("plan_add_item", {
    id: "merge2",
    title: "もう一度マージ",
    acceptance: "マージ済み",
    kind: "task",
    merge: true,
  });
  assert.match(reject, /既存のマージの項目があります/);
  assert.equal(h.lastSaved()?.items.length, length);
});

test("plan_add_item: 完了済みの計画に項目を足すと、開始時刻・継続回数・無進捗を戻す", async () => {
  const now = Date.now();
  const old = {
    ...completed(),
    startedAt: now - 24 * 60 * 60 * 1000,
    continuations: config.flow.maxContinuations,
    noProgress: config.flow.maxNoProgress,
    progressKey: "old",
  };
  const h = setup({ rt: { plan: old } });
  await h.toolText("plan_add_item", {
    id: "c",
    title: "追加作業",
    acceptance: "確認する",
    kind: "task",
  });
  const added = h.lastSaved();
  assert.ok((added?.startedAt ?? 0) >= now, "開始時刻が更新される");
  assert.equal(added?.continuations, 0);
  assert.equal(added?.noProgress, 0);
  assert.equal(added?.progressKey, "");
  // 最初の agent_before_settle で、経過時間・継続回数の上限にならない
  const r = await h.settle();
  assert.equal(r?.continue, true);
  assert.match(r?.entries?.at(-1)?.content ?? "", /追加作業/);
  assert.equal(h.lastSaved()?.paused, false);
});

test("plan_propose: 確定済みで未完了の計画があれば、置き換えることを確認の本文に書く", async () => {
  const fresh = setup();
  await fresh.tool("plan_propose", { goal: "新しい目的", items: ITEMS });
  assert.doesNotMatch(fresh.selects[0] ?? "", /置き換え/);
  assert.equal(fresh.rt.plan?.goal, "新しい目的");
  assert.ok(!fresh.hasAskUser());

  const h = setup({ rt: { plan: pausePlan(confirmed(), "x") } });
  await h.tool("plan_propose", { goal: "新しい目的", items: ITEMS });
  assert.match(h.selects[0] ?? "", /未完了の計画「目的」.*を置き換えます/);
  assert.match(h.selects[0] ?? "", /一時停止中/);
  assert.equal(h.rt.plan?.goal, "新しい目的");
  assert.equal(h.rt.plan?.paused, false);

  // 完了済みの計画は「未完了」ではないので、書かない
  const done = setup({ rt: { plan: completed() } });
  await done.tool("plan_propose", { goal: "次", items: ITEMS });
  assert.doesNotMatch(done.selects[0] ?? "", /置き換え/);
});

test("キルスイッチがある間は継続せず、自律中の計画を一時停止にして ask_user と完了の合図を戻す", async () => {
  const h = setup();
  await h.restoreWith(confirmed());
  assert.ok(!h.hasAskUser());
  writeFileSync(path.join(h.agentDir, "harness-off"), "");
  assert.equal(await h.settle(), undefined);
  assert.equal(h.lastSaved()?.paused, true);
  assert.equal(h.lastSaved()?.pausedReason, "キルスイッチ");
  assert.equal(h.notes.at(-1)?.level, "warning");
  assert.ok(h.hasAskUser());
  await h.start();
  await h.write();
  assert.equal(await h.finalLineAdded(), true);
  // 一時停止中・完了済みの計画では、保存し直さない（完了の促しも出さない）
  const saved = h.appended.length;
  assert.equal(await h.settle(), undefined);
  assert.equal(h.appended.length, saved);
  const done = setup({ rt: { plan: completed() } });
  writeFileSync(path.join(done.agentDir, "harness-off"), "");
  assert.equal(await done.settle(), undefined);
  assert.equal(done.appended.length, 0);
});

test("harness_review: 前回の指摘は、判定なしを飛ばした直近の「判定あり」のレビューで渡すか決める", async () => {
  const outputs = ["指摘 X\n<disapproved/>", "マーカーなし", "<approved/>", "マーカーなし", "見た"];
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    review: () => ran(child({ output: outputs.shift() ?? "" })),
  });
  await h.tool("harness_review"); // 却下
  await h.tool("harness_review"); // 判定なし（直前の判定ありは却下 → 指摘を渡す）
  await h.tool("harness_review"); // 承認（直前の判定ありは、判定なしを飛ばして却下 → 指摘を渡す）
  await h.tool("harness_review"); // 判定なし（直前の判定ありは承認 → 渡さない）
  await h.tool("harness_review"); // 判定なしを飛ばして承認 → 渡さない
  const tasks = h.reviewTasks; // runTasks に渡った依頼の本文
  assert.equal(tasks.length, 5);
  assert.doesNotMatch(tasks[0] ?? "", /## 前回の指摘/);
  assert.match(tasks[1] ?? "", /## 前回の指摘\n指摘 X/);
  assert.match(tasks[2] ?? "", /## 前回の指摘\n指摘 X/);
  assert.doesNotMatch(tasks[3] ?? "", /## 前回の指摘/);
  assert.doesNotMatch(tasks[4] ?? "", /## 前回の指摘/);
});

test("harness_review: 長い却下のあとの再レビューは、先頭の指摘と notes を渡し、feedback を記録する", async () => {
  const firstPoint = "src/a.ts:1 先頭の重大な指摘";
  const longOutput = `${firstPoint}\n${"あ".repeat(700)}\n<disapproved/>`;
  const outputs = [longOutput, "問題なし\n<approved/>"];
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    review: () => ran(child({ output: outputs.shift() ?? "" })),
  });
  await h.toolText("harness_review");
  const rec = h.rt.plan?.reviews.at(-1);
  assert.equal(rec?.feedback, longOutput); // 8000 文字以下はそのまま
  assert.ok(
    !rec?.summary.includes(firstPoint),
    "summary は末尾 500 文字なので先頭の指摘は入らない",
  );

  const msg = await h.toolText("harness_review", {
    notes: "先頭の指摘は直した。ほかは対象外とした",
  });
  assert.match(msg, /レビューは承認されました/);
  const task = h.reviewTasks[1] ?? "";
  assert.ok(task.includes(`## 前回の指摘\n${firstPoint}`), task.slice(-2000));
  assert.ok(task.includes("## 前回の指摘への対応（メインの判断）\n先頭の指摘は直した"), task);
  assert.ok(task.includes("現在の差分全体"), task);
  assert.ok(!task.includes("直した差分だけ"), task);
});

test("harness_review: 却下・判定なしの結果に、次の行動の案内を書く", async () => {
  const outputs = ["指摘\n<disapproved/>", "マーカーなし"];
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    review: () => ran(child({ output: outputs.shift() ?? "" })),
  });
  const disapproved = await h.toolText("harness_review");
  assert.match(disapproved, /notes に対象外の理由を書いて/);
  const none = await h.toolText("harness_review");
  assert.match(none, /判定なしが 2 回続く場合は/);
  assert.match(none, /deferred\(理由: レビューを判定できない\)/);
});

test("レビュー基準の候補: origin/HEAD を先頭に、defaultBranches を origin → ローカルの順に重複なく並べる", () => {
  assert.deepEqual(reviewBaseCandidates("origin/trunk", ["main", "master"]), [
    "origin/trunk",
    "origin/main",
    "main",
    "origin/master",
    "master",
  ]);
  assert.deepEqual(reviewBaseCandidates("origin/main", ["main", "master"]), [
    "origin/main",
    "main",
    "origin/master",
    "master",
  ]);
  assert.deepEqual(reviewBaseCandidates("  ", ["main", "master"]), [
    "origin/main",
    "main",
    "origin/master",
    "master",
  ]);
});

test("harness_review: origin/HEAD も origin/main も無ければ defaultBranches を順に試し、origin/master を基準にする", async () => {
  const mb = "0123456789abcdef0123456789abcdef01234567";
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    git: (args) => {
      const a = args.join(" ");
      if (a === "symbolic-ref --short refs/remotes/origin/HEAD") return { code: 1, stdout: "" };
      if (a === "merge-base HEAD origin/main") return { code: 1, stdout: "" };
      if (a === "merge-base HEAD main") return { code: 1, stdout: "" };
      if (a === "merge-base HEAD origin/master") return { code: 0, stdout: `${mb}\n` };
      if (a === `diff --stat ${mb}`) return { code: 0, stdout: " a.ts | 1 +\n" };
      if (a === `diff ${mb}`) return { code: 0, stdout: "+const x = 1;\n" };
      return undefined;
    },
  });
  await h.tool("harness_review");
  assert.match(h.reviewTasks[0] ?? "", /## 比較の基準: origin\/master\(merge-base 01234567\)/);
});

test("harness_review: origin/HEAD が壊れていても defaultBranches にフォールバックする", async () => {
  const mb = "0123456789abcdef0123456789abcdef01234567";
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    git: (args) => {
      const a = args.join(" ");
      if (a === "symbolic-ref --short refs/remotes/origin/HEAD")
        return { code: 0, stdout: "origin/trunk\n" };
      if (a === "merge-base HEAD origin/trunk") return { code: 1, stdout: "" };
      if (a === "merge-base HEAD origin/main") return { code: 0, stdout: `${mb}\n` };
      if (a === `diff --stat ${mb}`) return { code: 0, stdout: " a.ts | 1 +\n" };
      if (a === `diff ${mb}`) return { code: 0, stdout: "+const x = 1;\n" };
      return undefined;
    },
  });
  await h.tool("harness_review");
  assert.match(h.reviewTasks[0] ?? "", /## 比較の基準: origin\/main\(merge-base 01234567\)/);
});

test("レビューの依頼: 日本語の差分でも UTF-8 のバイト数で上限に収め、再レビューの追記を含めても 128KiB を超えない", () => {
  const bigDiff = "あ".repeat(50000); // 150000 バイト > DIFF_CAP
  assert.ok(Buffer.byteLength(bigDiff, "utf8") > DIFF_CAP);
  const task = buildReviewTask({
    requirements: "要件".repeat(10000),
    baseRef: "origin/main",
    diffStat: "x".repeat(10000),
    diff: bigDiff,
  });
  assert.ok(Buffer.byteLength(task, "utf8") <= 128 * 1024, String(Buffer.byteLength(task, "utf8")));
  assert.match(task, /途中で切りました/);
  assert.match(task, /実装側の説明は渡していません/);
  assert.match(task, /再レビューでは、前回の指摘への対応メモだけを渡します/);
  const full = task + buildRereviewNote("い".repeat(10000), "直した".repeat(10000));
  assert.ok(Buffer.byteLength(full, "utf8") <= 128 * 1024, String(Buffer.byteLength(full, "utf8")));
  // 未追跡ファイルの一覧と、本文を省略したファイルの一覧は 4KB 以内に収め、切り詰めた旨を付ける
  const taskSections = buildReviewTask({
    requirements: "要件",
    baseRef: "origin/main",
    diffStat: "",
    diff: "あ".repeat(50000),
    untrackedFiles: Array.from({ length: 500 }, (_, i) => `very/long/directory/name/file-${i}.txt`),
    omittedFiles: Array.from({ length: 500 }, (_, i) => ({
      path: `very/long/directory/name/omitted-${i}.txt`,
      reason: "秘密ファイルのため本文は省略",
    })),
  });
  const untrackedSection =
    taskSections.split("## 新規ファイル（未追跡・ステージ済み）\n")[1]?.split("\n\n## ")[0] ?? "";
  const omittedSection =
    taskSections.split("## 本文を省略したファイル\n")[1]?.split("\n\n## ")[0] ?? "";
  assert.ok(untrackedSection.length > 0);
  assert.ok(omittedSection.length > 0);
  assert.ok(Buffer.byteLength(untrackedSection, "utf8") <= 4 * 1024);
  assert.ok(Buffer.byteLength(omittedSection, "utf8") <= 4 * 1024);
  assert.match(untrackedSection, /切りました/);
  assert.match(omittedSection, /切りました/);
  assert.ok(taskSections.includes("- very/long/directory/name/file-0.txt"));
  // 差分が切り詰められても、未追跡ファイルの一覧は独立して入る
  assert.match(taskSections, /## 新規ファイル（未追跡・ステージ済み）/);
  // サロゲートペアの途中では切らない
  const emoji = "😀".repeat(3000); // 12000 バイト
  const cut = truncateUtf8(emoji, 1024);
  assert.equal(cut, "😀".repeat(256));
  assert.equal(Buffer.byteLength(cut, "utf8"), 1024);
  // 日本語は文字数よりバイト数が大きい
  assert.equal(truncateUtf8("あいう", 6), "あい");
});

test("reviewFeedback: 先頭を最大 8000 文字残し、超えたら切り詰めた旨を付ける", () => {
  const short = "指摘\n<disapproved/>";
  assert.equal(reviewFeedback(short), short);
  const long = `先頭の指摘\n${"あ".repeat(9000)}`;
  const fb = reviewFeedback(long);
  assert.ok(fb.startsWith("先頭の指摘"));
  assert.ok(fb.length < long.length + 100);
  assert.match(fb, /切り詰めました/);
  assert.equal(Array.from(fb.split("\n\n[")[0] ?? "").length, 8000);
});

// ---- 8. ask_user: 選択肢の末尾の「その他（自由入力）」----

test("askUserOptions: 選択肢が無ければ自由入力だけ、あれば「その他（自由入力）」を末尾に足す", () => {
  assert.equal(askUserOptions(undefined), undefined);
  assert.equal(askUserOptions([]), undefined);
  const original = ["A", "B"];
  assert.deepEqual(askUserOptions(original), ["A", "B", OTHER_OPTION]);
  assert.deepEqual(original, ["A", "B"]); // 元の配列は変えない
  assert.deepEqual(askUserOptions(["A", OTHER_OPTION]), ["A", OTHER_OPTION]); // 重複しない
});

test("askUserAnswer: 回答があれば「ユーザーの回答:」を付け、無ければキャンセルの文言", () => {
  assert.equal(askUserAnswer("X"), "ユーザーの回答: X");
  assert.equal(askUserAnswer(undefined), "ユーザーは回答しませんでした(キャンセル)。");
});

test("ask_user: 選択肢の末尾に「その他（自由入力）」を足し、選んだ選択肢を回答にする", async () => {
  const h = setup({ selectAnswer: (_title, options) => options[0] });
  assert.equal(
    await h.toolText("ask_user", { question: "どれ?", options: ["A", "B"] }),
    "ユーザーの回答: A",
  );
  assert.deepEqual(h.selectOptions[0], ["A", "B", OTHER_OPTION]);
});

test("ask_user: 「その他（自由入力）」を選ぶと、入力した文章を回答にする", async () => {
  const h = setup({ selectAnswer: () => OTHER_OPTION, inputAnswer: "C で" });
  assert.equal(
    await h.toolText("ask_user", { question: "どれ?", options: ["A", "B"] }),
    "ユーザーの回答: C で",
  );
  assert.match(h.inputs[0] ?? "", /どれ\?/); // 元の質問を、入力のタイトルに含める
});

test("ask_user: 「その他（自由入力）」で入力をキャンセルしたら、キャンセルの文言を返す", async () => {
  const h = setup({ selectAnswer: () => OTHER_OPTION });
  assert.equal(
    await h.toolText("ask_user", { question: "どれ?", options: ["A"] }),
    "ユーザーは回答しませんでした(キャンセル)。",
  );
  assert.equal(h.inputs.length, 1);
});

test("ask_user: 選択をキャンセルしたら、入力を呼ばずにキャンセルの文言を返す", async () => {
  const h = setup({ selectAnswer: () => undefined, inputAnswer: "使わない" });
  assert.equal(
    await h.toolText("ask_user", { question: "どれ?", options: ["A"] }),
    "ユーザーは回答しませんでした(キャンセル)。",
  );
  assert.equal(h.inputs.length, 0);
});

test("ask_user: 選択肢が無ければ input だけを使い、select は呼ばない", async () => {
  const h = setup({ inputAnswer: "自由回答" });
  assert.equal(await h.toolText("ask_user", { question: "どうする?" }), "ユーザーの回答: 自由回答");
  assert.equal(h.selects.length, 0);
  assert.equal(h.inputs[0], "どうする?");
});

test("harness_review: 計画が無くても、却下のあとの再レビューに前回の指摘と notes を渡す", async () => {
  const outputs = ["指摘 X\n<disapproved/>", "問題なし\n<approved/>"];
  const h = setup({
    rt: {},
    repo: true,
    review: () => ran(child({ output: outputs.shift() ?? "" })),
  });
  await h.toolText("harness_review", { requirements: "要件 A" });
  const msg = await h.toolText("harness_review", { requirements: "要件 A", notes: "X は対象外" });
  assert.match(msg, /レビューは承認されました/);
  const task = h.reviewTasks[1] ?? "";
  assert.ok(task.includes("## 前回の指摘\n指摘 X"), task.slice(-1000));
  assert.ok(task.includes("## 前回の指摘への対応（メインの判断）\nX は対象外"), task);
});

test("harness_verify: git ls-files が失敗したとき指紋を一致させず、完了にできない", async () => {
  const h = setup({
    rt: { plan: confirmed([{ id: "a", title: "A", acceptance: "ビルドが通る" }]) },
    files: pkg,
    repo: true,
    git: (args) => {
      if (args.join(" ") === "ls-files --cached --others --exclude-standard -z")
        return { code: 128, stdout: "" };
      return undefined;
    },
  });
  assert.match(await h.toolText("harness_verify"), /検証に成功しました/);
  const msg = await h.toolText("plan_update", { id: "a", status: "done", evidence: "pkg" });
  assert.match(msg, /変更がありました/);
  assert.notEqual(h.rt.plan?.items[0]?.status, "done");
});

test("harness_review: 差分の取得に失敗したら、差分なしと区別してエラーにし、記録しない", async () => {
  for (const failing of [
    "diff --name-only --no-renames -z HEAD",
    "diff --stat HEAD",
    "diff HEAD",
    "ls-files --others --exclude-standard -z",
    "rev-parse --verify HEAD",
  ]) {
    const h = setup({
      rt: { plan: reviewPlan() },
      repo: true,
      git: (args) => {
        if (args.join(" ") === failing) return { code: 1, stdout: "" };
        return undefined;
      },
    });
    const msg = await h.toolText("harness_review");
    assert.match(msg, /差分を取得できませんでした/, failing);
    assert.match(msg, /git の状態を確認して/, failing);
    assert.doesNotMatch(msg, /差分がありません/, failing);
    assert.doesNotMatch(msg, /git のリポジトリの外/);
    assert.equal(h.rt.plan?.reviews.length, 0, failing);
    assert.equal(h.reviewTasks.length, 0, failing);
  }
});

test("harness_review: git rev-parse --show-toplevel がリポジトリ外以外の理由で失敗したら、外扱いにしない", async () => {
  const h = setup({
    rt: { plan: reviewPlan() },
    repo: true,
    git: (args) => {
      if (args.join(" ") === "rev-parse --show-toplevel") return { code: 1, stdout: "" };
      return undefined;
    },
  });
  const msg = await h.toolText("harness_review");
  assert.match(msg, /差分を取得できませんでした/);
  assert.doesNotMatch(msg, /git のリポジトリの外/);
  assert.equal(h.rt.plan?.reviews.length, 0);
});
