# 全体の動き（図）

## 概要

pi を起動してからプロンプトを処理し終えるまで、今の設定（`agent/` と `harness` 拡張）がどう動くかを図にまとめる。細かい仕様はそれぞれの機能のファイルに書いてあるので、この図から入って該当するファイルを読む。

## 関連

- コード：`agent/extensions/harness/index.ts`（登録の入口）、各サブディレクトリの `register.ts`（`pi.on(...)` のイベント）
- 仕様：[harness-instructions.md](harness-instructions.md)・[harness-guards.md](harness-guards.md)・[harness-flow.md](harness-flow.md)・[harness-pr.md](harness-pr.md)・[harness-models-subagents.md](harness-models-subagents.md)・[harness-compaction.md](harness-compaction.md)・[usage.md](usage.md)
- 図は 2026-12-26 時点のコードに合わせている。機能を変えたら、ここの図も合わせて直す

## 1. 全体の構成（起動時に読み込まれるもの）

```mermaid
flowchart LR
  subgraph repo["pi-settings/agent（~/.pi/agent にリンク）"]
    S["settings.json<br/>既定モデル: opencode-go/deepseek-v4.1-flash"]
    subgraph ext["extensions/"]
      H["harness/index.ts"]
      C["clear: /clear"]
      E["exit: /exit"]
      N["notify: iPhone への通知"]
    end
    A["agents/<br/>scout・planner・worker・reviewer"]
    SK["skills/<br/>nix-setup ほか"]
  end
  PI["pi 本体"] --> S
  PI --> ext
  PI --> SK
  H --> G["guards<br/>危ない操作を止める"]
  H --> I["instructions<br/>main.md を harness セクションに差し込む"]
  H --> O["output<br/>完了の合図を付ける"]
  H --> U["usage<br/>フッターの利用状況"]
  H --> M["models<br/>/models・/effort・/subagent-model"]
  H --> SA["subagent<br/>subagent ツール"]
  H --> CP["compaction<br/>日本語の要約・autoCompactPercent(既定 50%)で自動要約"]
  H --> F["flow<br/>計画・自律ループ・検証・レビュー・PR"]
  SA -. "役割の定義を読む" .-> A
```

- サブエージェントとして起動したとき（`PI_SUBAGENT=1`）は、`usage`・`flow`・`compaction` を登録しない。指示は `subagent.md` に替わり、ガードは commit・push・PR も止める

## 2. プロンプトを 1 回送ったときのイベントの流れ

```mermaid
sequenceDiagram
  actor User as ユーザー
  participant Pi as pi 本体
  participant H as harness 拡張
  participant LLM as モデル
  participant Tool as ツール

  User->>Pi: 入力
  Pi->>H: input
  Note over H: flow/pr-tools: 入力に「マージ」「merge」があれば<br/>harness_pr_merge をツール一覧に出す
  Pi->>H: before_agent_start
  Note over H: instructions: main.md を harness セクションに差し込む<br/>output: 完了の合図の判定をリセットする<br/>flow: 未完了の計画があれば、状態を隠しメッセージで末尾に足す
  loop ターンごと
    Pi->>LLM: システムプロンプトと会話
    LLM-->>Pi: 応答・ツール呼び出し
    Pi->>H: tool_call
    Note over H: guards: 判定して、危ないものは黙って拒否する<br/>（理由はモデルに返る）
    Pi->>Tool: 実行
    Tool-->>Pi: 結果
    Pi->>H: tool_result
    Note over H: guards: トークンの形の文字列を [秘匿] に置き換える
    Pi->>H: tool_execution_end
    Note over H: output: 成果物を作る操作が成功したかを控える
    Pi->>H: turn_end
    Note over H: usage: フッターを更新する
  end
  Pi->>H: message_end
  Note over H: output: 条件を満たせば、最終応答の先頭に「作業完了」の合図を置く
  Pi->>H: agent_before_settle
  Note over H: compaction: 使用率が autoCompactPercent（既定 50%）以上なら会話を要約する<br/>（実行が完了で終わったときだけ）<br/>flow: 計画が未完了なら続けさせる<br/>（隠しメッセージ harness-continue で次の項目を促す）
  Pi->>H: agent_settled
  Note over H: マージの依頼を戻す。Esc で止めたなら計画を一時停止にする
```

## 3. 依頼の種類で分かれる流れ（PDCA）

```mermaid
flowchart TD
  Q["ユーザーの依頼"] --> K{"ファイルを変更する?"}
  K -- いいえ --> ANS["計画を作らずに答える"]
  K -- はい --> P1["Plan: ask_user で要件を確かめる"]
  P1 --> P2["plan_propose → ダイアログで 確定・修正・中止"]
  P2 -- 確定 --> AUTO["自律モード<br/>ask_user はツール一覧から外れる"]
  AUTO --> D["Do: plan_update で in_progress<br/>実装は worker、調査は scout に任せる<br/>追加作業は plan_add_item で項目に足す<br/>PR の作成・マージも計画の項目として進める"]
  D --> KIND{"項目の種類"}
  KIND -- "change（ファイルの変更）" --> C1["Check: harness_verify<br/>verify.json（そのまま実行）→ check → lint・test など（条件を満たせば nix develop -c）"]
  C1 -- 失敗 --> ACT["Act: 直す（差し戻しに数える）"]
  ACT --> D
  C1 -- 成功 --> C2{"挙動に関わる変更?"}
  C2 -- はい --> R["harness_review<br/>reviewer（agy の Gemini 4 Neon）が差分と要件だけを見る"]
  R -- 却下 --> ACT
  R -- 承認 --> DONE["plan_update で done（根拠つき）"]
  C2 -- いいえ --> DONE
  KIND -- "task: 調査・記録など" --> DONE
  KIND -- "task: PR の作成" --> PR["commit → harness_pr_create"] --> DONE
  KIND -- "task: マージ（merge: true）" --> MG{"入力に「マージ」がある?"}
  MG -- はい --> MRG["harness_pr_merge<br/>CI を待つ → ゲート → 確認ダイアログ"] --> DONE
  MG -- いいえ --> DEFER["plan_update で deferred"] --> NEXT
  DONE --> NEXT{"未完了の項目がある?"}
  NEXT -- はい --> D
  NEXT -- いいえ --> REP["plan_report → 完了報告と完了の合図"]
```

自律ループが止まる条件（`agent_before_settle` で判定する。止めた計画は `/plan resume` で再開できる）：

| 条件 | 内容 |
| --- | --- |
| 完了 | 未着手・進行中の項目が無い |
| Esc・エラーで終了 | 計画を一時停止にする |
| キルスイッチ | `~/.pi/agent/harness-off` がある間 |
| 上限 | 継続 200 回・240 分・進捗なしが 3 回 |
| 1 項目で 3 周 | その項目を未完了にして、残りを進める |

## 4. ガード（`tool_call` の判定）

```mermaid
flowchart LR
  TC["tool_call"] --> T{"ツール"}
  T -- bash --> SH["lib/shell.ts で字句解析<br/>区切り記号・sh -c・コマンド置換の中まで見る"]
  SH --> J{"分類"}
  J --> G1["git: 既定ブランチへの commit・push、force push、<br/>reset --hard、rebase、amend など"]
  J --> G2["gh: pr create・edit・merge は専用ツールへ誘導"]
  J --> G3["削除: 作業ルートと一時領域の外"]
  J --> G4["インストール: sudo、brew、npm -g、darwin-rebuild など"]
  J --> G5["保護パス: dotfiles、~/.pi/agent"]
  J --> G6["秘密: .env、鍵、auth.json、env"]
  T -- "read・write・edit など" --> FW["秘密ファイル、.git の中、<br/>既定ブランチ上での編集"]
  G1 --> X["拒否（ダイアログなし）<br/>必要ならユーザーが ! で実行する"]
  G2 --> X
  G3 --> X
  G4 --> X
  G5 --> X
  G6 --> X
  FW --> X
  J -- "どれにも当たらない" --> OK["許可"]
```

## 5. サブエージェント

```mermaid
flowchart TD
  Main["メイン: subagent ツール（1 回で最大 8 件）"] --> Split{"役割"}
  Split -- "scout・planner・reviewer（読み取り専用）" --> Par["最大 4 件を並列に動かす"]
  Split -- "worker（書き込み可）" --> Ser["1 件ずつ順番に動かす"]
  Par --> Child["子プロセス<br/>pi --mode json -p --no-session<br/>harness 拡張だけを読む<br/>PI_SUBAGENT=1・subagent.md の指示"]
  Par --> Agy["agy（Antigravity CLI）<br/>backend: agy の役割（planner・reviewer）"]
  Ser --> Child
  Agy --> Rpt
  Child --> Rpt["報告: 変更ファイル・検証・未解決点<br/>費用はセッションに残り /usage に出る"]
  Rpt --> Main
```

- 子のモデルの既定は `opencode-go/deepseek-v4.1-flash`（`/subagent-model` で変えられる）。`backend: agy` の役割（`planner`・`reviewer`）は Antigravity CLI の Gemini 4 Neon（`agy_model: gemini-4-neon-high`）で動く（`agy` が無い環境ではその役割は起動エラーになる。pi で動かすなら、役割の定義から `backend` を外すと `model` の `anthropic/claude-opus-5-6` で動く。[017](../decisions/017-agy-review-and-plan.md)）
- 子は質問・commit・push・PR ができない。1 件の時間切れは 900 秒

## 6. そのほかの部品

| 部品 | イベント・コマンド | 動き |
| --- | --- | --- |
| 要約 | `session_before_compact`・`agent_before_settle`（使用率が `autoCompactPercent`（既定 50%）以上） | 標準の要約を日本語の要約に置き換える。必ず残す 5 項目（変更ファイル・検証・PR・サブエージェント・決定事項）を指定し、末尾にハーネスの記録とファイルの一覧をモデルを通さずに付ける。実行の区切り（`agent_before_settle`）でも、使用率が `autoCompactPercent`（既定 50%）以上なら自動で要約する（実行が完了で終わったときだけ。失敗時は警告して会話を壊さない） |
| 利用状況 | `turn_end` など・`/usage` | Codex・OpenCode Go の使用率（60 秒ごと）と、このセッションの Anthropic の額を出す |
| モデル | `/models`・`/effort`・`/subagent-model` | メインとサブエージェントのモデル・エフォートを選ぶ |
| 計画 | `/plan`（`resume`・`stop`・`clear`） | 計画の状況を見る・再開・一時停止・破棄 |
| セッション | `/clear`・`/exit` | 新しいセッションを始める・終了する |
