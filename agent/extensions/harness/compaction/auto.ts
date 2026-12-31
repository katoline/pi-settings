import type {
  CompactionEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  convertToLlm,
  estimateTokens,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../lib/runtime.ts";
import { computeFileLists, type FileOps, formatFileLists, withPreviousFileLists } from "./files.ts";
import { buildStateBlock, stripAppendedBlocks } from "./prompt.ts";
import { summarizeText } from "./summarize.ts";

/** pi の既定の `compaction.keepRecentTokens`(設定にも上書きにも無いとき) */
const DEFAULT_KEEP_RECENT_TOKENS = 20000;

/** 自動の要約の時間切れ(ミリ秒)。応答が返らないときは標準の自動コンパクションに任せる */
export const AUTO_SUMMARY_TIMEOUT_MS = 180_000;

/** 自動の要約のオプション(テストで時間切れを短くするため) */
export interface AutoCompactionOptions {
  timeoutMs?: number;
}

/**
 * 文脈の使用率が設定の `autoCompactPercent`(既定 50%)以上になったら、実行の区切り
 * (`agent_before_settle`)で、日本語の要約を compaction エントリとして会話に差し込む。
 *
 * pi 自身の自動コンパクションはモデルの文脈の窓と `reserveTokens` から閾値を決めるので、
 * 窓の大きさが違うモデルでは、走る割合が変わる。ここで使用率(percent)を見て、どのモデルでも
 * 同じ割合で要約する。`ctx.compact()` は実行中の処理を中断するので使わず、境界でエントリを足すだけにする。
 * 要約の本文は `session_before_compact` と同じ `summarizeText` で作り、ハーネスの記録とファイルの一覧も
 * 同じように付ける。失敗したら何も足さずに警告だけ出す(会話は壊さず、pi の標準の自動コンパクションに任せる)。
 */
export function registerAutoCompaction(
  pi: ExtensionAPI,
  rt: Runtime,
  options: AutoCompactionOptions = {},
): void {
  // registerCompaction がサブエージェントでは登録しないが、直接呼ばれても二重に弾く
  if (rt.isSubagent) return;
  const timeoutMs = options.timeoutMs ?? AUTO_SUMMARY_TIMEOUT_MS;
  const timeoutMessage = "要約が時間切れまたは中断されたため、標準の自動コンパクションに任せます";
  pi.on("agent_before_settle", async (event, ctx) => {
    // エラー・中断で終わった実行は、会話が途中なので要約しない
    if (event.outcome !== "completed") return undefined;
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null || usage.percent === null) return undefined;
    const percent = usage.percent;
    if (!reachesThreshold(percent, rt.config.autoCompactPercent)) return undefined;
    // pi の設定で自動コンパクションを止めているときは、こちらも止める
    const settings = pi.getSettings();
    if (settings.compaction?.enabled === false) return undefined;

    const projected = event.context.contextEntries;
    // 前回の要約(最後の有効な compaction エントリ)より前は要約しない。古い記録と一覧は付け直す
    const previous = previousCompaction(projected);
    const cut = chooseCutIndex(
      projected.map((entry) => cutEntryOf(entry, ctx)),
      keepRecentTokens(settings, ctx.model),
      previous.start,
    );
    if (cut === undefined) return undefined;
    const firstKept = projected[cut];
    if (!firstKept) return undefined;
    // システムプロンプトのメッセージは要約の対象にしない(pi の prepareCompaction と同じ)
    const messages = projected
      .slice(previous.start, cut)
      .flatMap((entry) => entry.messages)
      .filter((message) => message.role !== "system");
    // 要約する本文が無い(状態を残すだけのエントリしかない)ときは、要約しない
    if (messages.length === 0) return undefined;
    const conversation = serializeConversation(convertToLlm(messages));
    if (!conversation.trim()) return undefined;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const result = await summarizeText(
        ctx,
        rt,
        conversation,
        previous.summary,
        undefined,
        signal,
      );
      if (!result) {
        ctx.ui.notify(
          signal.aborted
            ? timeoutMessage
            : "要約に失敗したため、標準の自動コンパクションに任せます: 使えるモデルか認証が無い、または要約が空でした",
          "warning",
        );
        return undefined;
      }
      const state = buildStateBlock({
        plan: rt.plan,
        subagentModel: rt.subagentModel,
        subagentSpawns: rt.subagentSpawns,
        childCost: rt.childCost,
      });
      // session_before_compact と同じ一覧と書式。拡張の要約の details は pi が引き継がないので、枝から読む
      const files = computeFileLists(
        withPreviousFileLists(extractFileOps(messages), ctx.sessionManager.getBranch()),
      );
      const draft: CompactionEntryDraft = {
        type: "compaction",
        summary: `${result.text}\n\n${state}${formatFileLists(files)}`,
        firstKeptEntryId: firstKept.sourceEntry.id,
        details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
        usage: result.usage,
      };
      ctx.ui.notify(
        `文脈の使用率が ${Math.round(percent)}% になったため、会話を要約しました`,
        "info",
      );
      // 既存の提案(flow の継続メッセージなど)は残したまま、要約を後ろに足す。`continue` は返さない
      return { entries: [...event.entries, draft] };
    } catch (error) {
      ctx.ui.notify(
        signal.aborted
          ? timeoutMessage
          : `要約に失敗したため、標準の自動コンパクションに任せます: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
      return undefined;
    }
  });
}

/** 切り取り位置を決めるための、エントリ 1 件の目安 */
export interface CutEntry {
  /** そのエントリがモデルに見せるメッセージのトークン数の見積もり */
  tokens: number;
  /** 最初のメッセージが user（ターンの先頭）か */
  turnStart: boolean;
  /** すでにセッションに保存済みか（ドラフトのエントリは false） */
  persisted: boolean;
  /** compaction エントリ（前回の要約）か */
  compaction: boolean;
}

/** 使用率が閾値以上か（percent は 0〜100、null は判定しない） */
export function reachesThreshold(percent: number | null, threshold: number): boolean {
  return percent !== null && percent >= threshold;
}

/**
 * 要約する範囲の終わり（残す最初のエントリ）の index。決められなければ undefined。
 *
 * - `start`（前回の要約の次）より前は要約しない
 * - 末尾から `start` までトークンを積み上げ、`keepRecentTokens` 以上になった位置から下に向かって
 *   最初の「ターンの先頭の、保存済みの、通常のメッセージ」を切り取り位置にする
 *   （新しいターンほど優先して残し、残す量が `keepRecentTokens` 以上になる）
 * - 見つからない、または切り取り位置が `start` 以下（要約するものが無い）なら undefined
 */
export function chooseCutIndex(
  entries: readonly CutEntry[],
  keepRecentTokens: number,
  start = 0,
): number | undefined {
  let accumulated = 0;
  for (let i = entries.length - 1; i >= start; i--) {
    accumulated += entries[i]?.tokens ?? 0;
    if (accumulated < keepRecentTokens) continue;
    for (let j = i; j > start; j--) {
      const candidate = entries[j];
      if (candidate?.turnStart && candidate.persisted && !candidate.compaction) return j;
    }
    return undefined;
  }
  return undefined;
}

/** メッセージの toolCall から read/write/edit の path を集める（pi の `extractFileOpsFromMessage` と同じ形） */
export function extractFileOps(messages: readonly unknown[]): FileOps {
  const fileOps: MutableFileOps = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const m = message as { role?: unknown; content?: unknown; nestedCalls?: unknown };
    // codemode のスクリプトから呼んだツールは、結果の nestedCalls に記録される
    if (m.role === "toolResult") {
      const calls = (m.nestedCalls as { calls?: unknown } | null | undefined)?.calls;
      for (const call of Array.isArray(calls) ? calls : []) {
        const c = call as { name?: unknown; arguments?: unknown } | null | undefined;
        addFileOp(fileOps, c?.name, c?.arguments);
      }
      continue;
    }
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      const b = block as { type?: unknown; name?: unknown; arguments?: unknown } | null | undefined;
      if (b?.type !== "toolCall") continue;
      addFileOp(fileOps, b.name, b.arguments);
    }
  }
  return fileOps;
}

/** 集める途中の fileOps。`FileOps` の集合は読み取り専用なので、書き込める形で持つ */
interface MutableFileOps {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

/** pi と同じく、read は読んだだけ・write と edit は変更したファイルに分ける */
function addFileOp(fileOps: MutableFileOps, name: unknown, args: unknown): void {
  const p = (args as { path?: unknown } | null | undefined)?.path;
  if (typeof p !== "string" || !p) return;
  if (name === "read") fileOps.read.add(p);
  else if (name === "write") fileOps.written.add(p);
  else if (name === "edit") fileOps.edited.add(p);
}

/** pi の isTurnStartMessage と同じ、ターンの先頭とみなすメッセージの role */
function isTurnStartRole(role: string | undefined): boolean {
  return (
    role === "user" ||
    role === "bashExecution" ||
    role === "custom" ||
    role === "branchSummary" ||
    role === "compactionSummary"
  );
}

/** 投影されたエントリを、切り取り位置の判定に使う目安にする */
function cutEntryOf(entry: ProjectedSessionEntry, ctx: ExtensionContext): CutEntry {
  return {
    tokens: entry.messages.reduce((sum, message) => sum + estimateTokens(message), 0),
    turnStart: isTurnStartRole(entry.messages[0]?.role),
    persisted: ctx.sessionManager.getEntry(entry.sourceEntry.id) !== undefined,
    compaction: entry.sourceEntry.type === "compaction",
  };
}

/**
 * 直前の要約と、その次（要約する範囲の始まり）を返す。
 * pi の `prepareCompaction` と同じく、投影の先頭から探して、**メッセージを持つ最初の** compaction を
 * 「前回の要約」とする。新しい compaction の保持範囲に古い compaction が残っていると、投影では
 * 古いほうが後ろに、メッセージ無しで現れるため、単純に最後の compaction を選ぶと新しい要約を失う。
 * 前回付けたハーネスの記録とファイルの一覧は付け直すので、古いものは切り取る。
 */
function previousCompaction(entries: readonly ProjectedSessionEntry[]): {
  start: number;
  summary: string | undefined;
} {
  const index = entries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );
  const source = index >= 0 ? entries[index]?.sourceEntry : undefined;
  if (index < 0 || source?.type !== "compaction") return { start: 0, summary: undefined };
  return { start: index + 1, summary: stripAppendedBlocks(source.summary) };
}

/**
 * 残す最近のトークン数。pi の設定(`settings.json`)の `compaction` に合わせる
 * (`modelOverrides` の `provider/id` ごとの値が優先、次に共通の値、無ければ pi の既定の 20000)
 */
function keepRecentTokens(
  settings: ReturnType<ExtensionAPI["getSettings"]>,
  model: ExtensionContext["model"],
): number {
  const override = model
    ? settings.compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.keepRecentTokens
    : undefined;
  return override ?? settings.compaction?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
}
