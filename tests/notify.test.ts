import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DONE_MARKER } from "../agent/extensions/harness/output/done-marker.ts";
import notifyExtension, { type SendFn } from "../agent/extensions/notify/index.ts";
import {
  firstNonEmptyLine,
  lastAssistantText,
  type NotifyChildProcess,
  type NotifyPayload,
  type NotifySpawn,
  type NotifySpawnOptions,
  notificationMessage,
  notificationPayload,
  resolveHookPath,
  sendNotification,
  stopMessage,
  stopPayload,
  truncateLine,
} from "../agent/extensions/notify/logic.ts";

type Handler = (event: object, ctx: object) => unknown;

const text = (t: string) => ({ type: "text", text: t });
const thinking = () => ({ type: "thinking", thinking: "..." });
const assistantEntry = (content: unknown[]) => ({
  type: "message",
  id: "a",
  parentId: null,
  timestamp: "2026-01-01T00:00:00.000Z",
  message: { role: "assistant", content },
});

/** 偽の pi に登録し、イベントを直接呼べるようにする。送信は記録だけして実行しない */
function setup(over: { hasUI?: boolean; entries?: unknown[] } = {}) {
  const handlers = new Map<string, Handler>();
  const sent: NotifyPayload[] = [];
  const send: SendFn = (payload) => {
    sent.push(payload);
  };
  notifyExtension(
    {
      on: (name: string, handler: Handler) => {
        handlers.set(name, handler);
        return () => {};
      },
    } as unknown as ExtensionAPI,
    { send },
  );
  const ctx = {
    hasUI: over.hasUI ?? true,
    cwd: "/Users/u/Dev/hobby/pi-settings",
    sessionManager: { getBranch: () => over.entries ?? [] },
  };
  const call = (name: string, event: object = {}): unknown => {
    const handler = handlers.get(name);
    assert.ok(handler, `${name} が登録されているはず`);
    return handler(event, ctx);
  };
  return { sent, call };
}

test("本文の抽出: 先頭の空でない行を前後の空白を除いて取り出す", () => {
  const content = [text("\n \n  一行目  \n二行目\n"), text("補足")];
  const body = lastAssistantText([assistantEntry(content)]);
  assert.equal(body, "\n \n  一行目  \n二行目\n\n補足");
  assert.equal(stopMessage(body), "Pi: 一行目");
  assert.equal(firstNonEmptyLine("\r\n\t\r\n  x \r\ny"), "x");
});

test("本文の抽出: 100 文字を超えたら切って「…」を付ける", () => {
  const long = "あ".repeat(150);
  assert.equal(truncateLine(long), `${"あ".repeat(100)}…`);
  assert.equal(truncateLine("あ".repeat(100)), "あ".repeat(100));
  assert.equal(stopMessage(long), `Pi: ${"あ".repeat(100)}…`);
});

test("本文の抽出: コードポイント単位で切り、サロゲートペアを壊さない", () => {
  const boundary = `${"あ".repeat(99)}😀${"い".repeat(20)}`;
  const cut = truncateLine(boundary);
  assert.equal(cut, `${"あ".repeat(99)}😀…`);
  const loneSurrogate = /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
  assert.equal(loneSurrogate.test(cut), false);
  assert.equal(stopMessage(boundary), `Pi: ${"あ".repeat(99)}😀…`);
});

test("本文の抽出: テキストが無ければ既定文にする", () => {
  assert.equal(lastAssistantText([]), undefined);
  assert.equal(lastAssistantText([assistantEntry([thinking()])]), undefined);
  assert.equal(stopMessage(undefined), "Pi: タスクが完了しました");
  assert.equal(stopPayload("/repo", undefined).message, "Pi: タスクが完了しました");
});

test("完了通知の本文: 先頭が完了の合図なら読み飛ばし、次の空でない行を使う", () => {
  assert.equal(stopMessage(`${DONE_MARKER}\n\n報告の1行目`), "Pi: 報告の1行目");
  assert.equal(stopMessage(`\n${DONE_MARKER}\n\n  \n報告`), "Pi: 報告");
  assert.equal(stopMessage(DONE_MARKER), "Pi: タスクが完了しました");
  assert.equal(stopMessage(`${DONE_MARKER}\n\n`), "Pi: タスクが完了しました");
  // firstNonEmptyLine と notificationMessage は変えない
  assert.equal(firstNonEmptyLine(`${DONE_MARKER}\n\n報告`), DONE_MARKER);
  assert.equal(notificationMessage(`${DONE_MARKER}\n\n報告`), `Pi: 確認待ち（${DONE_MARKER}）`);
});

test("完了通知: 中断された settled では送らない", () => {
  const s = setup({ entries: [assistantEntry([text("完了")])] });
  s.call("agent_start");
  s.call("agent_settled", { aborted: true });
  assert.deepEqual(s.sent, []);
});

test("完了通知: 通常の settled では最後の応答の先頭行を Stop で送る", () => {
  const s = setup({
    entries: [
      assistantEntry([text("古い応答")]),
      {
        type: "message",
        id: "u",
        parentId: null,
        timestamp: "",
        message: { role: "user", content: "x" },
      },
      assistantEntry([text("\n最初の行\n二行目")]),
    ],
  });
  s.call("agent_start");
  s.call("agent_settled", { aborted: false });
  assert.deepEqual(s.sent, [
    {
      hook_event_name: "Stop",
      cwd: "/Users/u/Dev/hobby/pi-settings",
      message: "Pi: 最初の行",
    },
  ]);
});

test("ダイアログ通知: 実行中の ui_prompt_start だけ Notification を送る", () => {
  const s = setup();
  // アイドル時にユーザーが開いたダイアログ（/models など）は送らない
  s.call("ui_prompt_start", { kind: "select", title: "モデルを選ぶ" });
  s.call("agent_start");
  s.call("ui_prompt_start", { kind: "confirm", title: "実行してよい？" });
  s.call("ui_prompt_start", { kind: "input" });
  s.call("agent_settled", { aborted: false });
  // settled の後は、実行中フラグが下りているので送らない
  s.call("ui_prompt_start", { kind: "confirm", title: "後片付け" });

  assert.deepEqual(s.sent, [
    {
      hook_event_name: "Notification",
      cwd: "/Users/u/Dev/hobby/pi-settings",
      message: "Pi: 確認待ち（実行してよい？）",
    },
    {
      hook_event_name: "Notification",
      cwd: "/Users/u/Dev/hobby/pi-settings",
      message: "Pi: 確認待ちです",
    },
    {
      hook_event_name: "Stop",
      cwd: "/Users/u/Dev/hobby/pi-settings",
      message: "Pi: タスクが完了しました",
    },
  ]);
});

test("ダイアログ通知の本文: タイトルが空なら既定文にする", () => {
  assert.equal(notificationMessage(undefined), "Pi: 確認待ちです");
  assert.equal(notificationMessage("  "), "Pi: 確認待ちです");
  assert.equal(notificationMessage("\n\n"), "Pi: 確認待ちです");
  assert.equal(notificationMessage("タイトル"), "Pi: 確認待ち（タイトル）");
  assert.deepEqual(notificationPayload("/repo", undefined), {
    hook_event_name: "Notification",
    cwd: "/repo",
    message: "Pi: 確認待ちです",
  });
});

test("ダイアログ通知の本文: 見出しの 1 行目だけを使い、100 文字を超えたら切る", () => {
  // plan_propose の確定ダイアログのように、見出しが長い（複数行）とき
  const title =
    "計画の確認\n\n- [ ] body: 通知の本文を直す (完了条件: テストが通る)\n- [ ] docs: 記録";
  assert.equal(notificationMessage(title), "Pi: 確認待ち（計画の確認）");

  const long = `計画の確認${"い".repeat(150)}`;
  assert.equal(notificationMessage(long), `Pi: 確認待ち（${long.slice(0, 100)}…）`);

  // 長い見出しでも、本文が push の上限（4KB 前後）に近づかない長さに収まる
  const items = Array.from(
    { length: 20 },
    (_, i) => `- [ ] ${i}: 項目の説明 ${"あ".repeat(80)}`,
  ).join("\n");
  const body = notificationMessage(`計画の確認\n\n${items}`);
  assert.equal(body, "Pi: 確認待ち（計画の確認）");
  assert.ok(Buffer.byteLength(notificationMessage(long), "utf8") <= 500);
});

test("UI が無い（print モードなど）ときは何もしない", () => {
  const s = setup({ hasUI: false, entries: [assistantEntry([text("完了")])] });
  s.call("agent_start");
  s.call("ui_prompt_start", { kind: "confirm", title: "確認" });
  s.call("agent_settled", { aborted: false });
  assert.deepEqual(s.sent, []);
});

test("送信: フックが無ければ何もせず、例外も出さない", () => {
  let spawned = false;
  const spawn: NotifySpawn = () => {
    spawned = true;
    throw new Error("起動しないはず");
  };
  const payload: NotifyPayload = {
    hook_event_name: "Stop",
    cwd: "/repo",
    message: "Pi: タスクが完了しました",
  };
  assert.doesNotThrow(() => {
    sendNotification(payload, {
      env: { PI_NOTIFY_HOOK: "/nonexistent/notify.sh" },
      spawn,
    });
  });
  assert.equal(spawned, false);
});

test("送信: フックがあれば bash を切り離して起動し、stdin に JSON を書いて閉じる", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-"));
  const hookPath = join(dir, "notify.sh");
  writeFileSync(hookPath, "#!/usr/bin/env bash\nexit 0\n");
  try {
    const calls: { command: string; args: string[]; options: NotifySpawnOptions }[] = [];
    let written = "";
    const child: NotifyChildProcess = {
      stdin: {
        on: () => {},
        end: (data: string) => {
          written = data;
        },
      },
      on: () => {},
      unref: () => {},
    };
    const spawn: NotifySpawn = (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    };
    const payload = stopPayload("/repo", "完了\n補足");
    sendNotification(payload, { hookPath, spawn });

    assert.deepEqual(calls, [
      {
        command: "bash",
        args: [hookPath],
        options: { detached: true, stdio: ["pipe", "ignore", "ignore"] },
      },
    ]);
    assert.deepEqual(JSON.parse(written), payload);
    assert.equal(written, JSON.stringify(payload));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("送信: フックのパスは環境変数で差し替えられる", () => {
  assert.equal(resolveHookPath({ PI_NOTIFY_HOOK: "/tmp/x.sh" }, "/home/u"), "/tmp/x.sh");
  assert.equal(resolveHookPath({}, "/home/u"), "/home/u/.claude/hooks/notify.sh");
});
