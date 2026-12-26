import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** /clear: 会話を空にして新しいセッションを始める（/new と同じ）。 */
export default function clearExtension(pi: ExtensionAPI): void {
  pi.registerCommand("clear", {
    description: "会話を空にして、新しいセッションを始める（/new と同じ）",
    handler: async (_args, ctx) => {
      // 実行中のターンが終わってからセッションを切り替える
      await ctx.waitForIdle();
      const result = await ctx.newSession();
      if (result.cancelled) ctx.ui.notify("/clear は拡張によって取り消されました。", "warning");
    },
  });
}
