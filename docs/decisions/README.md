# 決定記録

## 概要

このリポジトリの方針と、その理由・却下した案を 1 決定 1 ファイルで残す。変更するときは新しい番号で足し、古い記録の状態を「置き換え済み（→ NNN）」にする。

## 一覧

| 番号 | タイトル | 状態 | 日付 |
| --- | --- | --- | --- |
| [001](001-agent-dir-mirrors-pi.md) | `agent/` を `~/.pi/agent` と同じ構成にしてリンクで使う | 有効 | 2026-11-22 |
| [002](002-provider-neutral-instructions.md) | グローバル指示はプロバイダーに依存しない 1 本にする | 有効 | 2026-11-22 |
| [003](003-auto-pr-and-merge-policy.md) | 作業ごとに PR を自動作成し、マージは依頼されたときだけ確認して行う | 有効 | 2026-11-22 |
| [004](004-port-harness.md) | pi-coding-agent-settings のハーネスを移植して取り込む | 有効 | 2026-11-22 |
| [005](005-dangerous-ops-silent-block.md) | 危ない操作は確認ダイアログを出さずに止め、必要ならユーザーが `!` で実行する | 有効 | 2026-11-22 |
| [006](006-plan-confirm-dialog.md) | 計画の確定ダイアログは残す | 有効 | 2026-11-22 |
| [007](007-no-auto-branch-protection.md) | GitHub のブランチ保護は pi に作らせない | 有効 | 2026-11-22 |
| [008](008-link-settings-json.md) | `settings.json` もリポジトリで管理してリンクする | 有効 | 2026-11-22 |
| [009](009-anthropic-usage-session-cost.md) | Anthropic はセッションの使用額を表示する（残高は出さない） | 有効 | 2026-11-22 |
| [010](010-voice-input-own-extension.md) | Mac の音声入力は自前の拡張で作る（別途、個別に進める） | 計画中（保留） | 2026-11-22 |
| [011](011-no-worktree.md) | pi では worktree を使わない | 有効 | 2026-11-23 |
| [012](012-merge-gate-without-plan.md) | 計画が無いときも確認ダイアログでマージを判断し、マージ後にブランチを消さない | 有効 | 2026-11-23 |
| [013](013-plan-and-review-opus.md) | 設計・計画（planner）とレビュー（reviewer）のサブエージェントは Claude Opus 5.5 で動かす | 置き換え済み（→ 017） | 2026-11-23 |
| [014](014-no-sandbox.md) | sandbox は作らない（要らないと判断）。候補を記録 | 見送り | 2026-11-23 |
| [015](015-mac-and-linux.md) | macOS と Linux（Ubuntu）の両方で使えるようにする（OS の差は存在するパスの確認で吸収する） | 有効 | 2026-11-29 |
| [016](016-choose-target-repo.md) | PR・マージの対象リポジトリは、cwd がリポジトリでなければ配下から決め、`path` でも指定できる | 有効 | 2026-12-07 |
| [017](017-agy-review-and-plan.md) | 設計・計画とレビューは、Antigravity CLI（`agy`）の Gemini 4 Neon で動かす | 置き換え済み（→ 023） | 2026-12-07 |
| [018](018-ask-user-free-input.md) | `ask_user` の選択肢には、常に「その他（自由入力）」を足す | 有効 | 2026-12-07 |
| [019](019-bump-dev-pi-1.8.md) | 開発用の pi を 1.8.0 に上げる | 置き換え済み（→ 021） | 2026-12-08 |
| [020](020-auto-compaction-at-percent.md) | 自動コンパクションは、ハーネスの拡張が使用率（%）で判定する | 有効 | 2026-12-10 |
| [021](021-bump-dev-pi-1.10.md) | 開発用の pi を 1.10.0 に上げ、サブエージェントの利用を `pi.appendUsage()` で記録する | 有効 | 2026-12-13 |
| [022](022-merge-true-item-and-merge-request-notes.md) | マージ項目の `merge: true` と、マージ依頼の語検出の補足 | 有効 | 2026-12-26 |
| [023](023-plan-and-review-opus-5-6.md) | 設計・計画とレビューは Claude Opus 5.6 の pi の子で動かす | 有効 | 2027-01-01 |

## 書式

```markdown
# NNN: タイトル

- 日付: YYYY-MM-DD
- 状態: 有効 / 計画中 / 置き換え済み（→ NNN）

## 背景
## 決定
## 理由
## 却下した案
## 関連
```
