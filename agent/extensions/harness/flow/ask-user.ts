/** `ask_user` の選択肢と回答の文言（UI に依存しない純粋なロジック） */

/** 選択肢の末尾に必ず足す項目。これを選ぶと、自由な入力になる */
export const OTHER_OPTION = "その他（自由入力）";

/**
 * ユーザーに出す選択肢を決める。
 *
 * - 選択肢が無い（undefined・空）なら `undefined`（自由な入力だけ）
 * - それ以外は元の配列を変えずにコピーし、末尾に `OTHER_OPTION` を足す（既にあれば重複させない）
 *
 * 元の配列を書き換えないのは、ツールの引数（呼び出し側が持つ値）をそのまま残すため。
 */
export function askUserOptions(options: readonly string[] | undefined): string[] | undefined {
  if (!options?.length) return undefined;
  const list = [...options];
  if (!list.includes(OTHER_OPTION)) list.push(OTHER_OPTION);
  return list;
}

/** ツールの結果にする文言。回答が無い（キャンセル）ときは、既存と同じ文言 */
export function askUserAnswer(answer: string | undefined): string {
  return answer ? `ユーザーの回答: ${answer}` : "ユーザーは回答しませんでした(キャンセル)。";
}
