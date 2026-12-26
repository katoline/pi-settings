# 020: 自動コンパクションは、ハーネスの拡張が使用率（%）で判定する

- 日付: 2026-12-10
- 状態: 有効

## 背景

pi の自動コンパクションは、文脈のトークン数が `contextWindow - reserveTokens` を超えたら始まる。`reserveTokens` は絶対値（既定 16384）なので、文脈の窓が 1M のモデルではほぼいっぱいになるまで走らない。窓の大きさが違うモデル（1M・200k・64k）を切り替えて使うと、走る割合がモデルごとに変わる。

文脈の使用率が 50% になったら、どのモデルでも同じ割合で自動的に要約したい。

調べたこと（pi 1.8.0）：

- pi には、拡張から自動コンパクションの閾値を変える公開 API が無い。`pi.getSettings()` は設定のコピーを返すだけで、`compaction` の設定は `settings.json` の静的値
- `ctx.compact()` は実行中の処理を中断してから要約する（`AgentSession.compact()` が `abort()` を待つ）。自動の閾値での要約は、`prepareNextTurn` の合間と実行の終わりに pi 本体が行う
- `agent_before_settle` の境界は、`event.entries` に `compaction` エントリを足せる。実行が終わったあとに適用され、`continue`（自律ループの継続）とは独立している

## 決定

ハーネスの拡張が `agent_before_settle`（実行の区切り）で `ctx.getContextUsage().percent` を見て、`harness.json` の `autoCompactPercent`（既定 50）以上なら、日本語の要約を作って `compaction` エントリとして会話に差し込む。

- 要約の本文・ハーネスの記録・ファイルの一覧は、`/compact` の経路（`session_before_compact`）と同じものを使う（`compaction/summarize.ts` に共通化）
- 切り取り位置は、前回の要約より後ろの、ターンの先頭（最初のメッセージが `user`）で、セッションに保存済みのエントリ。pi の `compaction.keepRecentTokens`（既定 20000）以上を残す（実装では、ターンの先頭とみなす role は pi の `isTurnStartMessage` に合わせて `user` のほか `bashExecution`・`custom`・`branchSummary`・`compactionSummary` も含む）
- 登録は flow より先にして、flow の継続メッセージを要約の対象にも切り取り位置にも入れない
- 失敗したら何も足さずに警告を通知し、pi 本体の自動コンパクション（ほぼいっぱいのとき）に任せる。pi の設定で自動コンパクションが無効（`compaction.enabled: false`）のときは、何もしない

## 却下した案

- `settings.json` の `compaction.modelOverrides` に、有効なモデルごとの 50% の値（1M なら 500000）を並べる：コードは不要で、pi 本体の仕組みに乗れる。ただし、モデルを増やすたびに値を足す必要があり、足し忘れたモデルは既定（ほぼいっぱい）まで溜まる。窓が小さいモデルに大きい値を書くと、毎ターン要約してしまう危険もある
- `ctx.compact()` を実行の区切りで呼ぶ：判定は正確にできるが、実行中の処理を中断してから要約するので、作業が途中で止まる。自律ループの途中で呼ぶと、計画が一時停止扱いになる
- pi 本体の `reserveTokens` を 1 つの値に決める：窓が違うモデルで 50% にならない（小さい窓のモデルでは毎ターン要約になる）

## 制約

- 自動の要約は実行の区切りでしか動かない。1 回の実行（ターン）の中で 50% を超えた分は、実行が終わるまで要約されない。その間は pi 本体の閾値（ほぼいっぱい）が安全網になる
- 実行の区切りでしか動かないので、`session_compact` イベントは出ない。要約の `usage` は compaction エントリに保存され、フッターの合計には入る
