/** 独立レビュー: 新しいコンテキストの読み取り専用のサブエージェントに、差分と要件だけを渡す */

import { capWithNotice, truncateUtf8 } from "../lib/utf8.ts";

export { truncateUtf8 };

export type Verdict = "approved" | "disapproved" | "none";

/**
 * 最終行のマーカー(`<approved/>` / `<disapproved/>`)で判定する。
 * **最終行にマーカーだけの行がない・エラー・中断は、承認ではない**(fail-closed)。
 * 本文の途中や、マーカー以外の文字を含む行のマーカー(指摘の引用など)は見ない。
 */
export function parseVerdict(text: string): Verdict {
  const last = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!last) return "none";
  if (/^<disapproved\s*\/>$/i.test(last)) return "disapproved";
  if (/^<approved\s*\/>$/i.test(last)) return "approved";
  return "none";
}

/** 差分の上限（UTF-8 のバイト数）。Linux の 1 引数 128KiB の上限に、要件や役割指示を足しても収まる値 */
export const DIFF_CAP = 80 * 1024;
/** 要件の上限（UTF-8 のバイト数）。極端に長い要件でも 1 引数が上限を超えないように切る */
export const REQUIREMENTS_CAP = 12 * 1024;
/** 再レビューで渡す、前回の指摘とメインの対応メモの上限（UTF-8 のバイト数） */
const REREVIEW_PREVIOUS_CAP = 8 * 1024;
const REREVIEW_NOTES_CAP = 4 * 1024;
/** 変更の概要（diff --stat）の上限（UTF-8 のバイト数） */
const DIFF_STAT_CAP = 2 * 1024;
/** 未追跡ファイルの名前の一覧、本文を省略したファイルの一覧の上限（UTF-8 のバイト数） */
const UNTRACKED_FILES_CAP = 4 * 1024;
const OMITTED_FILES_CAP = 4 * 1024;
/** 却下の指摘として記録する文字数の上限 */
export const FEEDBACK_CAP = 8000;

export interface ReviewMaterial {
  requirements: string;
  baseRef: string;
  diffStat: string;
  diff: string;
  /** 未追跡の新規ファイルの名前（差分の切り詰めと独立に一覧で渡す） */
  untrackedFiles?: string[];
  /** 本文を差分に載せなかったファイルと、その理由 */
  omittedFiles?: { path: string; reason: string }[];
}

/** レビュー担当に渡す依頼。**差分と要件だけ**を渡し、実装側の説明は渡さない */
export function buildReviewTask(m: ReviewMaterial): string {
  const requirements = capWithNotice(
    m.requirements.trim(),
    REQUIREMENTS_CAP,
    "要件が長いため、途中で切りました",
  );
  const diffStat = capWithNotice(
    m.diffStat.trim(),
    DIFF_STAT_CAP,
    "変更の概要が長いため、途中で切りました",
  );
  const diff = capWithNotice(
    m.diff,
    DIFF_CAP,
    "差分が大きいため、途中で切りました。残りは、ファイルを直接読んで確認してください",
  );
  const untracked = m.untrackedFiles?.length
    ? capWithNotice(
        m.untrackedFiles.map((file) => `- ${file}`).join("\n"),
        UNTRACKED_FILES_CAP,
        "未追跡ファイルの一覧が長いため、途中で切りました",
      )
    : "";
  const omitted = m.omittedFiles?.length
    ? capWithNotice(
        m.omittedFiles.map((file) => `- ${file.path}: ${file.reason}`).join("\n"),
        OMITTED_FILES_CAP,
        "本文を省略したファイルの一覧が長いため、途中で切りました",
      )
    : "";
  const sections = [
    "次の変更を、要件に照らしてレビューしてください。実装側の説明は渡していません。再レビューでは、前回の指摘への対応メモだけを渡します。差分と、実際のコードだけを根拠にしてください。",
    "",
    "## 要件",
    requirements,
    "",
    `## 比較の基準: ${m.baseRef}`,
    "",
    "## 変更の概要",
    diffStat || "(変更なし)",
    "",
    "## 差分",
    "```diff",
    diff,
    "```",
  ];
  if (untracked) sections.push("", "## 新規ファイル（未追跡・ステージ済み）", untracked);
  if (omitted) sections.push("", "## 本文を省略したファイル", omitted);
  sections.push(
    "",
    "## 出力の形式",
    "- 指摘ごとに、`file:line`、再現経路を 1 文で書く。書けないものは出さない。",
    "- 最後の行に、**必ず** `<approved/>`(指摘なし、または、直すべき指摘がない)か、`<disapproved/>`(直すべき指摘がある。根拠や差分を確認できない場合も、こちら)のどちらかを書く。",
  );
  return sections.join("\n");
}

/**
 * 却下の指摘を、再レビューに渡せる形で残す。先頭を最大 8000 文字残し、
 * 超えたら末尾に切り詰めた旨を付ける（末尾ではなく先頭の指摘を残す）。
 */
export function reviewFeedback(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= FEEDBACK_CAP) return text;
  return `${chars.slice(0, FEEDBACK_CAP).join("")}\n\n[指摘が長いため、残りは切り詰めました]`;
}

/**
 * 再レビューの依頼に足す文面。前回の指摘と、メインの判断(notes: 直した内容や直さない理由)を渡し、
 * 現在の差分全体をもとに、指摘が解消されたか・対応が妥当かを確認させる。
 */
export function buildRereviewNote(previousSummary: string, notes?: string): string {
  const previous = capWithNotice(
    previousSummary.trim(),
    REREVIEW_PREVIOUS_CAP,
    "前回の指摘が長いため、先頭だけ渡します",
  );
  const note = notes?.trim();
  if (!note) {
    return `\n\n## 前回の指摘\n${previous}\n\n今回は、現在の差分全体と前回の指摘をもとに、前回の指摘が解消されたかを確認してください。`;
  }
  const cappedNote = capWithNotice(
    note,
    REREVIEW_NOTES_CAP,
    "対応のメモが長いため、先頭だけ渡します",
  );
  return `\n\n## 前回の指摘\n${previous}\n\n## 前回の指摘への対応（メインの判断）\n${cappedNote}\n\n現在の差分全体と、前回の指摘・対応をもとに、前回の指摘が解消されたか、対応が妥当かを確認してください。`;
}
