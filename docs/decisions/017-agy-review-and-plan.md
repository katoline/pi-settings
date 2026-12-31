# 017: 設計・計画とレビューは、Antigravity CLI（`agy`）の Gemini 4 Neon で動かす

- 日付: 2026-12-07
- 状態: 置き換え済み（→ 023）

## 背景

[決定 013](013-plan-and-review-opus.md) で、planner（設計・計画）と reviewer（独立レビュー）を Claude Opus 5.5 にしていた。これは Anthropic API の従量課金で動くため、レビューと計画のたびに API クレジットを使う。

手元には Antigravity CLI（`agy`）が入っていて、`agy models` に Gemini 4 Neon（`gemini-4-neon-low/medium/high/xhigh`）がある。`agy -p "<プロンプト>" --model <id> --output-format text` はヘッドレスで動き、cwd のファイルを読める。ヘッドレスではツールの権限をユーザーに確認できないため、書き込み系のツールは自動で断られる（`write_file` を頼むと「headless mode cannot prompt for」のエラーになり、ファイルは変わらない）。読み取り専用のレビュー・計画にそのまま使える。

## 決定

planner と reviewer は、pi の子プロセスではなく `agy` を起動し、モデルは `gemini-4-neon-high` にする。調査（`scout`）と実装（`worker`）は今までどおり pi の子で、`/subagent-model` の既定（DeepSeek V4.1 Flash）に従う。

- 役割の定義（`agent/agents/<役割>.md`）の先頭部に `backend: agy` と `agy_model: gemini-4-neon-high` を書く。`backend` は `agy` のときだけ採用し、知らない値は無視する
- `model` は pi で動かすときのモデルとして残す（`backend` を外した環境・agy の無い環境向けの代替）。`agy` で動かすときは `agy_model` を優先する
- 役割の指示と依頼は `-p` の 1 つのプロンプトにまとめて渡し、出力は `--output-format text` の最終応答を使う。判定は今までどおり最終行の `<approved/>` / `<disapproved/>` で行う
- 時間切れ・中断は、pi の子と同じく SIGTERM（5 秒後に SIGKILL）で止める
- 差し戻し・上限（`subagent.maxTasks`・`maxTotal`・`timeoutSeconds`）・判定の記録は今までどおり

## 理由

- レビューと計画は Anthropic API のクレジットを使わずに済む（agy のアカウントの枠で動く）
- `agy` のヘッドレスは書き込みを自動で断るので、読み取り専用のレビューに追加の制限を書かなくても安全側になる
- `harness_review` の仕組み（差分と要件だけを渡す・マーカーで判定・判定なしは承認にしない・件数と時間切れの上限）はそのまま使える。バックエンドだけを差し替える

## 注意

- `agy` は使用量（トークン・費用）を返さない。サブエージェントの費用の集計（`Runtime.childCost`）には 0 を足す。フッターの額（Anthropic の額）は変わらない。`/usage` の内訳には、子のモデル名 `agy/<id>` からプロバイダー `agy` として `agy $0.00` の行が出る（件数は全体の「N 件」に含まれる）。利用枠は `agy usage` で見る
- `agy` が無い・サインインしていない環境では、planner と reviewer の起動が失敗する（レビューは「判定なし」になり、承認しない）。そのときは役割の定義の `backend` を外すと、`model`（Opus 5.6）の pi の子で動く
- `agy` に渡すプロンプトは、`-p` の引数（コマンドライン）に載せる。差分の上限は UTF-8 で 80KB（docs/features/harness-flow.md の `DIFF_CAP`）にし、Linux の 1 引数 128KiB の上限に収める
- メインのセッション自身が立てる計画（`plan_propose`）は、メインのモデルで作られる（この決定の対象は planner と reviewer）
- `agy` のモデル ID（`gemini-4-neon-high`）は、Antigravity CLI の更新で変わりうる

## 却下した案

- Anthropic API のままモデルだけを安いものにする：クレジットを使い続ける点は変わらない
- `agy` をメインのツールから呼ぶ（モデルがコマンドを覚える）：レビューの手順・マーカーの判定・記録がばらつき、ハーネスが判定できなくなる。役割のバックエンドとして組み込むほうが、既存の仕組みをそのまま使える
- `agy` でも pi と同じ `--tools` の制限を渡す：agy のツール権限は自前の仕組みで、pi の `--tools` は通用しない。ヘッドレスの書き込み自動拒否に任せる
- planner も含めてすべてのサブエージェントを `agy` にする：調査・実装は pi の子（ガードつき・使用量が取れる）のままのほうがよい

## 関連

- [docs/features/harness-models-subagents.md](../features/harness-models-subagents.md)（役割・`backend`・`agy_model`・費用の集計・既知の制約）、[docs/features/harness-flow.md](../features/harness-flow.md)（レビューの判定）
- コード：`agent/extensions/harness/subagent/agy.ts`（`buildAgyArgs`・`runAgyChild`）、`agent/extensions/harness/subagent/agents.ts`（`backend`・`agy_model` の読み取り）、`agent/extensions/harness/subagent/run.ts`（バックエンドの切り替え）
- 役割：`agent/agents/planner.md`・`agent/agents/reviewer.md`
- テスト：`tests/harness-subagent.test.ts`
- 指示：`agent/extensions/harness/instructions/main.md`（独立レビュー）
