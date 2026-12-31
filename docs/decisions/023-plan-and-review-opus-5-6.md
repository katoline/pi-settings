# 023: 設計・計画とレビューは Claude Opus 5.6 の pi の子で動かす

- 日付: 2027-01-01
- 状態: 有効

## 背景

[決定 017](017-agy-review-and-plan.md) で、planner（設計・計画）と reviewer（独立レビュー）は Antigravity CLI（`agy`）の Gemini 4 Neon で動かしていた。Gemini 4 Neon を使わなくなるため、`agy` のバックエンドをやめて、pi の子の Opus に戻す。Opus は 5.5 から 5.6 に上がっている（`anthropic/claude-opus-5-6`）。

## 決定

planner と reviewer は、pi の子で、`model: anthropic/claude-opus-5-6` を指定して動かす。調査（`scout`）と実装（`worker`）は今までどおり `/subagent-model` の既定（DeepSeek V4.1 Flash）に従う。

- 役割の定義（`agent/agents/planner.md`・`reviewer.md`）から `backend: agy`・`agy_model` を外し、`model: anthropic/claude-opus-5-6` だけにする
- `agy` のバックエンド（`agent/extensions/harness/subagent/agy.ts`、役割の `backend`・`agy_model` の読み取り、`run.ts` の切り替え）を消す
- 役割の `model` は `/subagent-model` より優先する（決定 013 と同じ）

## 理由

- Gemini 4 Neon を使わなくなる
- 計画とレビューは、読む量に比べて書く量が少なく、回数も計画の項目ごとに限られる。強いモデルの費用に見合う（決定 013 と同じ）
- pi の子なので、使用量がセッションに記録され、フッターと `/usage` に出る。子のガードも効く

## 注意

- Anthropic の従量課金になる。費用はフッターの Anthropic の額と `/usage` のサブエージェントの内訳に出る
- Anthropic の認証が無い・切れているときは、planner と reviewer の起動が失敗する。レビューは「判定なし」になる（承認としない）

## 却下した案

- `agy` のバックエンドを残す：Gemini 4 Neon を使わなくなるため
- planner と reviewer を既定の DeepSeek V4.1 Flash に戻す：計画とレビューの判断の質が下がる

## 関連

- [013](013-plan-and-review-opus.md)（置き換え済み）、[017](017-agy-review-and-plan.md)（置き換え済み）
- [features/harness-models-subagents.md](../features/harness-models-subagents.md)・[features/harness-flow.md](../features/harness-flow.md)
- 役割：`agent/agents/planner.md`・`agent/agents/reviewer.md`
