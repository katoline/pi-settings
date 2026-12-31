import { type SpawnOptions, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DONE_MARKER } from "../harness/output/done-marker.ts";

/** 通知フックのパスを差し替える環境変数（テスト用） */
export const HOOK_ENV = "PI_NOTIFY_HOOK";

/** 通知の本文に使う先頭行の最大文字数（超えたら切って「…」を付ける） */
export const MAX_LINE_LENGTH = 100;

/** 完了通知の既定の本文 */
export const STOP_FALLBACK = "Pi: タスクが完了しました";

/** ダイアログ通知でタイトルが取れないときの本文 */
export const NOTIFICATION_FALLBACK = "Pi: 確認待ちです";

/** Claude Code の hook 形式に合わせた通知の JSON */
export interface NotifyPayload {
  hook_event_name: "Stop" | "Notification";
  cwd: string;
  message: string;
}

/** spawn に渡すオプション（送信では常にこの形だけを使う） */
export type NotifySpawnOptions = Pick<SpawnOptions, "detached" | "stdio">;

/** 送信に必要な子プロセスの最小の形（テストで偽物に差し替えられるようにする） */
export interface NotifyChildProcess {
  stdin: {
    on(event: "error", listener: () => void): unknown;
    end(data: string): unknown;
  } | null;
  on(event: "error", listener: () => void): unknown;
  unref(): void;
}

/** 子プロセスを起動する関数。テストでは実際のプロセスを起動しない偽物を注入する */
export type NotifySpawn = (
  command: string,
  args: string[],
  options: NotifySpawnOptions,
) => NotifyChildProcess;

/** 通知フックのパスを決める。環境変数があればそれを使い、無ければ ~/.claude/hooks/notify.sh */
export function resolveHookPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env[HOOK_ENV];
  return override ? override : join(home, ".claude", "hooks", "notify.sh");
}

/** 本文の最初の空でない行を取り出す（前後の空白は除去する） */
export function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

/** 長すぎる行を切り詰め、切ったことが分かるように「…」を付ける（コードポイント単位で切る） */
export function truncateLine(line: string, max: number = MAX_LINE_LENGTH): string {
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : line;
}

/**
 * 完了通知の本文を組み立てる。先頭の空でない行が完了の合図（DONE_MARKER）なら読み飛ばし、
 * 次の空でない行を本文にする。本文が取れなければ既定文にする。
 */
export function stopMessage(text: string | undefined): string {
  if (text === undefined) return STOP_FALLBACK;
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") lines.push(trimmed);
  }
  const first = lines[0];
  if (first === undefined) return STOP_FALLBACK;
  const line = first === DONE_MARKER ? lines[1] : first;
  if (line === undefined) return STOP_FALLBACK;
  return `Pi: ${truncateLine(line)}`;
}

/**
 * ダイアログ通知の本文を組み立てる。タイトルが無ければ既定文にする。
 *
 * 見出しは、チェックリスト全体のように長いことがある（`plan_propose` の確定ダイアログなど）。
 * そのまま本文にすると push の上限（web-push は 4KB 前後）を超えて送信に失敗する（HTTP 413）ので、
 * 完了通知と同じく先頭の 1 行だけを使い、最大 100 文字に切る。
 */
export function notificationMessage(title: string | undefined): string {
  const line = title === undefined ? undefined : firstNonEmptyLine(title);
  if (line === undefined) return NOTIFICATION_FALLBACK;
  return `Pi: 確認待ち（${truncateLine(line)}）`;
}

/** 完了通知の JSON を組み立てる */
export function stopPayload(cwd: string, text: string | undefined): NotifyPayload {
  return { hook_event_name: "Stop", cwd, message: stopMessage(text) };
}

/** ダイアログ通知の JSON を組み立てる */
export function notificationPayload(cwd: string, title: string | undefined): NotifyPayload {
  return {
    hook_event_name: "Notification",
    cwd,
    message: notificationMessage(title),
  };
}

/** メッセージの content からテキストのブロックだけを集める */
function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === "text" && typeof text === "string") texts.push(text);
  }
  return texts;
}

/** セッションのエントリがアシスタントのメッセージなら、その本文を返す */
function assistantText(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { type, message } = entry as { type?: unknown; message?: unknown };
  if (type !== "message" || typeof message !== "object" || message === null) return undefined;
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "assistant") return undefined;
  return textBlocks(content).join("\n");
}

/**
 * セッションの分岐から、最後のアシスタントのメッセージの本文を取り出す。
 * 最後のアシスタントのメッセージにテキストが無ければ undefined（古いメッセージには戻らない）。
 */
export function lastAssistantText(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const text = assistantText(entries[i]);
    if (text === undefined) continue;
    return text.trim() === "" ? undefined : text;
  }
  return undefined;
}

/** 実際の子プロセスを起動する（型を送信に必要な最小の形に合わせる） */
function defaultSpawn(
  command: string,
  args: string[],
  options: NotifySpawnOptions,
): NotifyChildProcess {
  return spawn(command, args, options);
}

/** 通知の送信オプション。テストでは環境変数と spawn を差し替える */
export interface SendOptions {
  env?: NodeJS.ProcessEnv;
  hookPath?: string;
  spawn?: NotifySpawn;
}

/**
 * 通知フックを起動し、stdin に JSON を書いてすぐ手を離す。
 * フックが無い・起動に失敗するなどはすべて握りつぶし、Pi を止めない。
 */
export function sendNotification(payload: NotifyPayload, options: SendOptions = {}): void {
  const hookPath = options.hookPath ?? resolveHookPath(options.env);
  const spawnProcess = options.spawn ?? defaultSpawn;
  try {
    if (!existsSync(hookPath)) return;
    const child = spawnProcess("bash", [hookPath], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    // EPIPE や起動失敗は非同期に来るので、握りつぶすハンドラを先に付ける
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
    child.unref();
  } catch {
    // 通知の失敗で Pi の動作を妨げない
  }
}
