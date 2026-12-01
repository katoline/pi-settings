import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  lastAssistantText,
  type NotifyPayload,
  notificationPayload,
  resolveHookPath,
  sendNotification,
  stopPayload,
} from "./logic.ts";

/** 通知の送信関数（テストでは実際のプロセスを起動しない偽物を注入する） */
export type SendFn = (payload: NotifyPayload) => void;

export interface NotifyDeps {
  send?: SendFn;
}

/** 送信関数の既定値。~/.claude/hooks/notify.sh（PI_NOTIFY_HOOK で差し替え可）を呼ぶ */
function defaultSend(payload: NotifyPayload): void {
  sendNotification(payload, { hookPath: resolveHookPath() });
}

/**
 * iPhone への通知。完了時と、実行中に確認ダイアログが出たときに、Claude Code の
 * 通知フック（notify.sh）へ JSON を渡す。サブエージェントではこの拡張は読み込まれない。
 */
export default function notifyExtension(pi: ExtensionAPI, deps: NotifyDeps = {}): void {
  const send = deps.send ?? defaultSend;
  // エージェントの実行中だけ、確認ダイアログの通知を送る（アイドル時の /models などは送らない）
  let running = false;

  pi.on("agent_start", () => {
    running = true;
  });

  pi.on("agent_settled", (event, ctx) => {
    running = false;
    if (!ctx.hasUI || event.aborted) return;
    // 通知の失敗で Pi を止めない（本文の取得も含めて例外を外に出さない）
    try {
      send(stopPayload(ctx.cwd, lastAssistantText(ctx.sessionManager.getBranch())));
    } catch {
      // 何もしない
    }
  });

  pi.on("ui_prompt_start", (event, ctx) => {
    if (!running || !ctx.hasUI) return;
    try {
      send(notificationPayload(ctx.cwd, event.title));
    } catch {
      // 何もしない
    }
  });
}
