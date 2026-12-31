import {
  isComplete,
  type Limits,
  nextItem,
  openItems,
  type Plan,
  renderChecklist,
} from "./plan.ts";

/**
 * 自律ループの「継続するか」の判断(純粋な関数)。
 *
 * Pi の `agent_before_settle` は、最後に継続を 1 回だけ要求できる境界。無条件に継続すると
 * 無限ループになるため、次の停止条件を、ここで必ず判定する。
 *
 * - 確定した計画がない、一時停止中、キルスイッチ、完了
 * - 継続の回数、経過時間、進捗がない状態の連続
 */
export interface ContinuationInput {
  plan: Plan | undefined;
  now: number;
  limits: Limits;
  /** キルスイッチ(ファイル)がある */
  killSwitch: boolean;
}

export type Decision =
  | { continue: false; reason: "no-plan" | "complete" | "kill-switch" | "paused" }
  | { continue: false; reason: "limit"; detail: string; plan: Plan }
  | { continue: true; plan: Plan; message: string };

/**
 * 進捗の指紋: 項目の状態・差し戻し回数・PR の件数・直近の成功した検証の作業ツリーの指紋。
 * 同じなら、進んでいない。検証・レビューの記録の件数は入れない(同じ失敗の検証を繰り返すだけで
 * 「進捗」にならないように)。成功した検証の指紋は、大きな 1 項目を進行中のまま、編集して検証を
 * 通している間を「進捗」とみなすため(失敗を繰り返すだけなら変わらない)
 */
export function progressKey(plan: Plan): string {
  const lastOk = plan.verifications.findLast((v) => v.ok);
  return JSON.stringify([
    plan.items.map((i) => [i.id, i.status, i.cycles]),
    plan.prs.length,
    lastOk?.fingerprint ?? null,
  ]);
}

export function decideContinuation(input: ContinuationInput): Decision {
  const { plan, now, limits } = input;
  if (!plan?.confirmed) return { continue: false, reason: "no-plan" };
  if (input.killSwitch) return { continue: false, reason: "kill-switch" };
  if (isComplete(plan)) return { continue: false, reason: "complete" };
  if (plan.paused) return { continue: false, reason: "paused" };

  const stop = (detail: string): Decision => ({
    continue: false,
    reason: "limit",
    detail,
    plan: { ...plan, paused: true, pausedReason: detail },
  });
  if (plan.continuations >= limits.maxContinuations) {
    return stop(`自動の継続の上限(${limits.maxContinuations} 回)に達しました。`);
  }
  if ((now - plan.startedAt) / 60000 >= limits.maxMinutes) {
    return stop(`経過時間の上限(${limits.maxMinutes} 分)に達しました。`);
  }
  const key = progressKey(plan);
  const noProgress = key === plan.progressKey ? plan.noProgress + 1 : 0;
  if (noProgress >= limits.maxNoProgress) {
    return stop(`進捗のないまま ${limits.maxNoProgress} 回続いたため、止めました。`);
  }
  const next = { ...plan, continuations: plan.continuations + 1, progressKey: key, noProgress };
  return {
    continue: true,
    plan: next,
    message: continuationMessage(next, limits.maxCyclesPerItem),
  };
}

/** 継続のたびに、モデルへ渡す(画面には出さない)メッセージ */
export function continuationMessage(plan: Plan, maxCycles: number): string {
  const item = nextItem(plan);
  const open = openItems(plan).length;
  return [
    "確定した計画は、まだ完了していません。ユーザーに質問せずに、続けてください。",
    "",
    renderChecklist(plan),
    "",
    item
      ? `次に取り組む項目: ${item.id}「${item.title}」(完了条件: ${item.acceptance})`
      : "未着手の項目はありません。",
    `未完了の項目: ${open} 件。`,
    "項目に着手するときは、先に plan_update で in_progress にする(差し戻しは、進行中の項目に数える)。",
    "項目が済んだら、根拠を添えて plan_update で完了にする(変更を伴う項目は、先に harness_verify、レビューが必要な項目は harness_review)。",
    `差し戻しが ${maxCycles} 周で収まらない項目は、ハーネスが未完了にして、次へ進める。`,
    "計画で決めていない判断は、計画の方針に沿う妥当な既定で進め、plan_note で記録する。",
    "途中で見つけた追加作業は、plan_add_item で項目に足す(計画全体は置き換えない)。",
    "ユーザーにしかできないこと、自分の変更と関係ない既存の失敗で検証が通らないこと、レビューが判定できないこと、cwd が git リポジトリの外で独立レビューできないことは、plan_update の deferred(理由つき)で保留にして、他の項目を進める。",
    "PR の項目は、検証(harness_verify)と必要な独立レビュー(harness_review)を済ませてから commit し(1 コミット = 1 つの目的)、harness_pr_create で PR を作る(push も行う。作業ブランチへの通常の git push は許可されている)。bash の gh pr は使わない。マージは、ユーザーが依頼したときだけ harness_pr_merge(確認ダイアログが出る)。",
    "マージの項目は計画の最後に置き、merge: true を付ける。着手時に plan_update で in_progress にしてから harness_pr_merge を呼び、マージが済んだら、その結果を根拠に done にする(未着手・進行中の項目が残っていると、マージは止まる。進行中で数えないのは merge: true の項目だけ)。harness_pr_merge が使えない実行では、マージの項目を deferred(ユーザーがもう一度マージを依頼する必要がある)にする。確認ダイアログで拒否されたとき・ゲートで止められて、この実行の中で解消できないときも、呼び直さずに deferred(理由: ユーザーが拒否した/止めた理由)にして、残りを進める。",
  ].join("\n");
}

/** すべての項目が済んだときの、完了報告を促すメッセージ */
export function completionMessage(): string {
  return [
    "計画のすべての項目が、完了・未完了・保留のいずれかになりました。",
    "plan_report を呼び、その出力を、そのまま最終の報告として書いてください(要件ごとの完了・未完了と理由、実行した検証・レビューの結果、自分で判断したこと、ユーザーへの依頼を含みます)。",
  ].join("\n");
}
