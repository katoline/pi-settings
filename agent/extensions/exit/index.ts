import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** /exit: 組み込みの /quit と同じ終了処理を行う別名。 */
export default function exitExtension(pi: ExtensionAPI): void {
  pi.registerCommand("exit", {
    description: "pi を終了する（/quit と同じ）",
    handler: async (_args, ctx) => {
      // /quit と同じ終了処理。エージェントが実行中なら、pi はアイドルになるまで待つ
      ctx.shutdown();
    },
  });
}
