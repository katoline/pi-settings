# 022: マージ項目の `merge: true` と、マージ依頼の語検出の補足

- 日付: 2026-12-26
- 状態: 有効

## 背景

決定 [012](012-merge-gate-without-plan.md) は、完了のゲートで進行中の項目を数えない条件を「計画の最後の項目」としていたが、`plan_add_item` で追加した項目が末尾に来るとマージ項目が最後でなくなり、マージが常に止まる問題があった。

また、決定 [003](003-auto-pr-and-merge-policy.md) の既知の制約は「否定文でも語が含まれていればダイアログになる」としていたが、現在はツール一覧の出し入れに語の一致を使いつつ、実際に呼ぶかどうかは `main.md` と `harness_pr_merge` の確認ダイアログで判断する。

## 決定

- 計画の項目に `merge: true` を付けた場合は、マージの項目自身が進行中でも完了のゲートで数えない。`merge: true` がない計画では、従来どおり計画の最後の項目が進行中のときだけ数えない。`plan_add_item` は `merge: true` の項目の直前に追加する。
- `merge: true` は計画の最後の 1 項目だけに付けられる（`plan_propose`）。`plan_add_item` でも 1 つだけ付けられる。
- マージ依頼の語（「マージ」「merge」）の検出はツール一覧の出し入れにだけ使い、否定文や話題としての言及では `harness_pr_merge` を呼ばない。実際にマージを依頼されたときだけ呼び、最終的には確認ダイアログでユーザーが判断する。

## 理由

- 計画の途中で追加した項目でも、マージ項目を最後に保ち、完了のゲートがマージ項目を進行中として数えないようにするため
- 語の一致だけでマージを依頼とみなさず、モデルの判断と確認ダイアログの両方で安全側に倒すため

## 関連

- 実装：`agent/extensions/harness/flow/plan.ts`・`flow/pr.ts`・`flow/register.ts`・`guards/merge.ts`
- 仕様：[features/harness-flow.md](../features/harness-flow.md)・[features/harness-pr.md](../features/harness-pr.md)
- 元の決定：[003](003-auto-pr-and-merge-policy.md)・[012](012-merge-gate-without-plan.md)
