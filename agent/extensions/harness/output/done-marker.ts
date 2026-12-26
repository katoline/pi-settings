export const DONE_MARKER = "## ✅ 作業完了";

interface TextBlock {
  type: "text";
  text: string;
}
interface MessageLike {
  role?: string;
  stopReason?: string;
  content?: unknown;
}

/**
 * 最終応答の先頭行を、完了の合図にする。
 * 変更が必要なときだけ、置き換え後のメッセージを返す（不要なら null）。
 * ツール呼び出しを含むメッセージ（まだ続く）や、エラー・中断・出力上限で切れたメッセージには付けない。
 */
export function withDoneMarker<T extends MessageLike>(message: T): T | null {
  if (message.role !== "assistant") return null;
  if (
    message.stopReason === "error" ||
    message.stopReason === "aborted" ||
    message.stopReason === "toolUse" ||
    message.stopReason === "length"
  ) {
    return null;
  }
  const content = Array.isArray(message.content) ? (message.content as { type?: string }[]) : [];
  if (content.some((b) => b.type === "toolCall")) return null;

  const blocks = [...content];
  let firstText = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i]?.type === "text") {
      firstText = i;
      break;
    }
  }
  if (firstText >= 0) {
    const block = blocks[firstText] as unknown as TextBlock;
    // 本文の先頭・末尾の空白行は残さない（本文の先頭の字下げは残す）
    const body = block.text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
    // 先頭行が既に合図なら何もしない（末尾の空白や CRLF でも同じとみなす）
    if ((body.split("\n")[0] ?? "").trim() === DONE_MARKER) return null;
    blocks[firstText] = {
      ...block,
      text: body ? `${DONE_MARKER}\n\n${body}` : DONE_MARKER,
    } as unknown as (typeof blocks)[number];
  } else {
    blocks.unshift({ type: "text", text: DONE_MARKER } as unknown as (typeof blocks)[number]);
  }
  return { ...message, content: blocks };
}
