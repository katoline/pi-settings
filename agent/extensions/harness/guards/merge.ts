/**
 * ユーザーの入力がマージを依頼しているか。
 * 日本語は「マージ」の直後が「ン」でないもの（「マージン」は除く）、英語は単語境界の `merge`
 */
export function mentionsMerge(text: string): boolean {
  return /マージ(?!ン)|\bmerge\b/i.test(text);
}

/**
 * ユーザー入力を受けたときの「マージを依頼された」状態を返す。
 * 待機中の入力は新しい依頼なので置き換え、実行中の追加入力（steer / followUp）は今の状態に足す
 */
export function nextMergeRequested(prev: boolean, text: string, duringRun: boolean): boolean {
  return duringRun ? prev || mentionsMerge(text) : mentionsMerge(text);
}
