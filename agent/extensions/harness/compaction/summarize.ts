import type { Usage } from "@earendil-works/pi-ai";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../lib/runtime.ts";
import { parseRef } from "../models/catalog.ts";
import { buildSummaryPrompt, SUMMARY_SYSTEM_PROMPT } from "./prompt.ts";

/**
 * 会話の文字列(`serializeConversation` の出力)から、要約の本文を作る。
 * 標準の `session_before_compact`(pi の閾値で走る要約)と、ハーネスの自動の要約
 * (`agent_before_settle`)の両方が使う。
 *
 * - モデルは、設定の `compactionModel`(見つかれば)、無ければ今のモデル
 * - モデルも認証も無い・要約が空・中断(`aborted`)は `undefined` を返す(呼び出し側は通知しない)
 * - 例外・エラー応答・出力の上限での打ち切り(`length`)は throw する(呼び出し側が警告して、標準の要約に任せる)
 */
export async function summarizeText(
  ctx: ExtensionContext,
  rt: Runtime,
  text: string,
  previousSummary: string | undefined,
  customInstructions: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ text: string; usage: Usage } | undefined> {
  const configured = rt.config.compactionModel ? parseRef(rt.config.compactionModel) : null;
  const model =
    (configured && ctx.modelRegistry.find(configured.provider, configured.id)) || ctx.model;
  if (!model) return undefined;
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) return undefined;

  const prompt = buildSummaryPrompt(text, previousSummary, customInstructions);
  // pi の標準の要約と同じく streamSimple で呼ぶ。出力の上限は渡さず、pi-ai がモデルの上限を
  // 文脈の窓に合わせて削る(clampMaxTokensToContext)。complete は削らないので使わない
  const response = await ctx.modelRegistry
    .streamSimple(
      model,
      {
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: prompt }],
            timestamp: Date.now(),
          },
        ],
      },
      { signal, cacheRetention: "none", sessionId: uuidv7() },
    )
    .result();
  if (response.stopReason === "aborted") return undefined;
  if (response.stopReason === "error") {
    throw new Error(response.errorMessage || "要約モデルがエラーを返しました");
  }
  // 出力の上限で切れた要約は不完全なので、保存しない(pi の標準の要約と同じ扱い)
  if (response.stopReason === "length") {
    throw new Error("要約が出力の上限で途中で切れました");
  }
  const summary = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  if (!summary) return undefined;
  return { text: summary, usage: response.usage };
}
