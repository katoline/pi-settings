import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../lib/runtime.ts";
import { registerAutoCompaction } from "./auto.ts";
import { computeFileLists, formatFileLists, withPreviousFileLists } from "./files.ts";
import { buildStateBlock, stripAppendedBlocks } from "./prompt.ts";
import { summarizeText } from "./summarize.ts";

/**
 * 要約(compact)のときに、必ず残す項目を指定する。
 * 要約は、日本語で、5 項目(変更ファイルと検証、検証の結果、PR、サブエージェントの状態、決定事項)を
 * 明示して作らせ、そのうえで、ハーネスが持つ確定した状態(計画・検証・レビュー・PR)と、
 * 読んだファイル・変更したファイルの一覧を、そのまま付け足す。`/compact <指示>` の指示もプロンプトに入れる。
 * 要約のモデルや認証が使えないとき・失敗したとき・出力の上限で切れたときは、Pi の標準の要約に任せる。
 * 要約の本文を作る処理(`summarizeText`)は、ハーネスの自動の要約(`auto.ts`)とも共通。
 */
export function registerCompaction(pi: ExtensionAPI, rt: Runtime): void {
  if (rt.isSubagent) return;
  pi.on("session_before_compact", async (event, ctx) => {
    const { preparation, signal, branchEntries, customInstructions } = event;
    const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
    try {
      // 前回付けた記録とファイルの一覧は付け直すので、古いものをモデルに渡さない
      const result = await summarizeText(
        ctx,
        rt,
        serializeConversation(convertToLlm(messages)),
        stripAppendedBlocks(preparation.previousSummary),
        customInstructions,
        signal,
      );
      if (!result) return undefined;
      const state = buildStateBlock({
        plan: rt.plan,
        subagentModel: rt.subagentModel,
        subagentSpawns: rt.subagentSpawns,
        childCost: rt.childCost,
      });
      // pi の標準の要約と同じ一覧と書式。拡張の要約の details は pi が引き継がないので、枝から読む
      const files = computeFileLists(withPreviousFileLists(preparation.fileOps, branchEntries));
      return {
        compaction: {
          summary: `${result.text}\n\n${state}${formatFileLists(files)}`,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          usage: result.usage,
          details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
        },
      };
    } catch (error) {
      if (!signal.aborted) {
        ctx.ui.notify(
          `要約に失敗したため、標準の要約を使います: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
      return undefined;
    }
  });
  registerAutoCompaction(pi, rt);
}
