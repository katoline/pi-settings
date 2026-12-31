/**
 * UTF-8 のバイト数が上限を超えないよう、先頭から残して切る。
 * コードポイントの境界（サロゲートペアの途中）では切らない。
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const parts: string[] = [];
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    parts.push(ch);
    bytes += size;
  }
  return parts.join("");
}

/** 上限を超えるときだけ、末尾に切り詰めた旨を付ける（上限はメッセージを含む） */
export function capWithNotice(text: string, maxBytes: number, notice: string): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = `\n\n[${notice}]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes > maxBytes) return truncateUtf8(suffix, maxBytes);
  const room = maxBytes - suffixBytes;
  return `${truncateUtf8(text, room)}${suffix}`;
}

/**
 * 子の出力の上限。先頭を切り詰めて notice を付け、元の末尾の空でない行（判定マーカーなど）を
 * notice の後ろの最終行として残す。ただし 2 行以上あり、末尾行が短い場合だけ残す
 * （1 行の長い出力や巨大な末尾行では、先頭の本文が失われないよう notice だけを付ける）。
 * notice も含めて maxBytes 以内に収め、コードポイントは壊さない。
 */
export function capOutput(text: string, maxBytes: number, notice: string): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines.at(-1) ?? "";
  const tailLimit = Math.min(1024, Math.floor(maxBytes / 4));
  if (lines.length < 2 || Buffer.byteLength(lastLine, "utf8") > tailLimit) {
    return capWithNotice(text, maxBytes, notice);
  }
  const tail = `\n\n[${notice}]\n${lastLine}`;
  const room = maxBytes - Buffer.byteLength(tail, "utf8");
  if (room <= 0) return capWithNotice(text, maxBytes, notice);
  return `${truncateUtf8(text, room)}${tail}`;
}
