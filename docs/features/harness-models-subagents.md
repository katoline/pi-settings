# モデル選択とサブエージェント

## 概要

メインのモデルを OpenCode Go・Anthropic API・Codex から選べるようにし（`/models`）、作業を別の pi プロセス（サブエージェント）に任せられるようにする（`subagent` ツール、フェーズ 3）。サブエージェントのモデルは `/subagent-model` で切り替える。

## 関連

- コード：`agent/extensions/harness/models/`（`catalog.ts`・`effort.ts`・`register.ts`）、`subagent/`（`agents.ts`・`agy.ts`・`child.ts`・`format.ts`・`register.ts`・`run.ts`。子を起動する本体は `run.ts` の `runSubagentTasks`で、`subagent` ツールと `harness_review` が共有する）、`lib/state.ts`、`agent/agents/`（`scout.md`・`planner.md`・`worker.md`・`reviewer.md`）、`agent/settings.json`（`enabledModels`）
- テスト：`tests/harness-models.test.ts`・`tests/harness-subagent.test.ts`・`tests/harness-config.test.ts`・`tests/harness-output.test.ts`・`tests/harness-e2e-subagent.test.ts`（偽のモデルで実際の pi を起動する）
- 決定：[011](../decisions/011-no-worktree.md)（worktree を使わない）、[002](../decisions/002-provider-neutral-instructions.md)
- 計画：[plan/phase-3-models-subagents.md](../plan/phase-3-models-subagents.md)（完了）
- 独立レビューでの reviewer の使われ方：[harness-flow.md](harness-flow.md)
- 指示：[harness-instructions.md](harness-instructions.md)（`main.md` の「サブエージェント」の節、`subagent.md`）
- 設定：[setup/settings.md](../setup/settings.md)（`enabledModels`・`harness.json`）、[setup/linking.md](../setup/linking.md)（`agents` のリンク）

## コマンド

| コマンド | 内容 |
| --- | --- |
| `/models` | メインのモデルを、プロバイダー → モデルの 2 段階で選ぶ。グループは OpenCode Go（`opencode-go` の全モデル）、Anthropic API（`claude-opus-5-6`・`claude-sonnet-5-6`・`claude-fable-5-2`・`claude-haiku-5-5`）、Codex（`openai-codex`、または ChatGPT でサインインした `openai`）。認証が済んでいないグループは出ない。`/models <provider>/<id>` で直接指定もできる |
| `/subagent-model` | サブエージェントのモデルを、同じ 2 段階で選ぶ。`/subagent-model <provider>/<id>` で直接指定、`reset` で既定に戻す。直接指定は `/models` と同じく、モデルが見つからない・認証が未設定（`getAvailable` に無い）・`provider/id` の形でないときは、保存せずにエラーで通知する。引数なしでキャンセルすると現在のモデルを表示する。選んだモデルは `pi.appendEntry` でセッションに保存し、`session_start`・`session_tree` で復元する |
| `/effort` | メインのモデルのエフォート（pi の思考レベル）を設定する。`/effort <level>` で直接指定（`off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max`。大文字小文字は区別しない）、引数なしなら現在のモデルが対応するレベルを現在値つきで選ぶ。対応するレベルは pi-ai の `getSupportedThinkingLevels`（モデルの `reasoning`・`thinkingLevelMap`）で決まり、Anthropic API・OpenCode Go・Codex のどれでも同じように使える。対応しないレベル・不明な値は、pi の `setThinkingLevel` のように黙って丸めず、設定せずにエラーで通知する。モデル未選択・エフォートを変えられないモデル（`reasoning` なし）は警告。変更は `pi.setThinkingLevel` なのでそのセッションに記録・復元され、新しいセッションの既定は変えない（既定は `/thinking` で `Ctrl+S`）。純粋ロジックは `models/effort.ts`（`parseEffort`・`sortEfforts`） |

- サブエージェントの既定は `opencode-go/deepseek-v4.1-flash`。環境変数 `PI_SUBAGENT_MODEL`（`provider/id` の形）で上書きできる
- 起動時のメインのモデル選択は、設定 `selectModelOnStartup` が `true` のときだけ（既定 `false`。確認ダイアログを増やさないため）。再開・リロード・フォークでは出ない

## subagent ツール

`subagent` ツールは、メインだけが持つ（子では登録しない。再帰の防止）。引数は `tasks`（1〜`subagent.maxTasks` 件。既定 8）で、各要素は `agent`（役割）・`title`（題名）・`task`（自己完結した依頼）。`cwd` の引数は無く、子はいつも親の作業ディレクトリで動く（worktree を使わない。[011](../decisions/011-no-worktree.md)）。ツールの説明には、使える役割（`describeAgents`。`description` に既に「書き込み可」が含まれる役割には重ねて付けない）、書き込み可の直列化、実装とテストは `worker`・複数ファイルの調査は `scout` に任せる分担、報告は役割ごとの形で返ること（`worker` は変更ファイル / 検証と結果 / 未解決点）を書く。

子プロセスの起動：

```
pi --mode json -p --no-session --no-extensions -e <harness の index.ts> --no-mcp --no-skills --no-prompt-templates --model <モデル> [--tools <役割の tools>] [--append-system-prompt <役割の指示の一時ファイル>] "Task: <依頼>"
```

役割の先頭部に `backend: agy` があるときは、pi ではなく Antigravity CLI を起動する（[決定 017](../decisions/017-agy-review-and-plan.md)）：

```
agy -p "<役割の指示>\n\n## 依頼\n<依頼>" --model <agy_model> --output-format text
```

- 子プロセスの標準出力・標準エラーは UTF-8 としてストリームで読み取る（`setEncoding('utf8')`）。チャンクの境目がマルチバイト文字の途中でも文字化けしない
- `agy` はヘッドレス（`-p`）なので、ツールの権限を確認できず、書き込み系のツールは自動で断られる（ファイルは変わらない）。読み取り専用のレビュー・計画向け
- 標準出力の全体が子の報告になる（行ごとの JSON ではない）。判定に使うマーカーは、今までどおり最終行を見る
- モデルは役割の `agy_model` → `model` → `/subagent-model` の順。表示は `agy/<id>`
- `agy` は使用量を返さないので、トークンと費用は 0 として扱う（利用枠は `agy usage` で見る）
- `agy` が無い・サインインしていないと起動が失敗し、レビューは「判定なし」（承認にしない）になる

- 環境変数：`PI_SUBAGENT=1`（ガードが「サブエージェントである」と知る）、`PI_SUBAGENT_ROLE`、`PI_SUBAGENT_MODEL`、`PI_HARNESS_PARENT_SESSION`
- 標準入力は閉じるので、子はユーザーに質問できない。子はハーネスの拡張だけを読み込み、ガード（commit・push・PR・マージの拒否など）と `subagent.md` の指示が効く
- 役割の指示は一時ファイルに書いて `--append-system-prompt` に渡す（pi はこの引数にファイルのパスを受ける）
- 表示：開始時に「⏳ サブエージェント（モデル）で<題名>を実行中」、終了時に「✅ <題名>が完了」または「❌ <題名>が失敗(理由)」。実行中の一覧はウィジェットにも出す
- 返す報告：全件の報告（役割・成否・ターン数・トークン・費用・最後の返答）を 1 つにまとめる。ツールの結果の `details` には子の結果（`ChildResult`）の配列を入れる
- 子の出力（最後の返答）の上限は 50KB（51200 バイト）で、UTF-8 のバイト数で判定する。超えたら `lib/utf8.ts` の `capOutput` で、コードポイントの境界を壊さずに先頭を切り詰め、末尾に「出力が上限(50KB=51200 バイト)を超えたため、途中で切りました」を付け、その後に元の末尾の空でない行（判定マーカーなど）を最終行として残す（メッセージの長さも 50KB に含める）。`runChild` と `runAgyChild` の両方に効く
- 中断（Esc など）されたら、まだ起動していない依頼は子を起動せず、通知もせずに、中断の結果（`aborted: true`）として返す

### 上限

| 設定 | 既定 | 意味 |
| --- | --- | --- |
| `subagent.maxTasks` | 8 | 1 回の呼び出しで任せられる件数 |
| `subagent.maxConcurrency` | 4 | 読み取り専用の役割を同時に動かす数 |
| `subagent.timeoutSeconds` | 900 | 1 件あたりの時間切れ（SIGTERM、5 秒後に SIGKILL） |
| `subagent.maxTotal` | 64 | このセッションで起動できる合計 |

上限超過・未知の役割は、子を起動せずに断りのメッセージを返す（エラーにはしない）。`harness.json` で上書きできる（[setup/settings.md](../setup/settings.md)）。ツールの引数スキーマの `maxItems` も、拡張の読み込み時の `subagent.maxTasks` から作る。

`maxTotal` の判定に使う合計の件数（`Runtime.subagentSpawns`）は、`session_start`・`session_tree` で、セッションの枝（`sessionManager.getBranch()`）に残る `subagent` の結果と、`harness_review` の結果（`details.children`）から数え直す（純粋関数 `subagentTotals`。子の結果の配列の長さを足す）。再開・`/reload`・フォーク・ツリーの移動でも 0 に戻らない。新しいエントリは書き足さない。

## 役割

役割の定義は `<エージェントディレクトリ>/agents/*.md`（`PI_CODING_AGENT_DIR`、既定 `~/.pi/agent`。リポジトリの `agent/agents/` からリンクする）。先頭の `---` で囲んだ `name`・`description`・`tools`（カンマ区切り、任意）・`model`（任意。pi で動かすときのモデル）・`backend`（任意。`agy` のときだけ Antigravity CLI）・`agy_model`（任意。`agy` に渡すモデル）と、本文（役割の指示）。

| 役割 | 内容 | `tools` |
| --- | --- | --- |
| `scout` | 調査。関係するパス・依存・慣習・リスクを返す | `read, grep, find, ls`（読み取り専用） |
| `planner` | 計画。独立にテストできる単位への分割と完了条件を提案する。`agy` の Gemini 4 Neon（`backend: agy`・`agy_model: gemini-4-neon-high`。[決定 017](../decisions/017-agy-review-and-plan.md)） | 同上 |
| `reviewer` | 独立レビュー。最終行に `<approved/>` か `<disapproved/>` を返す。メインが `harness_review` で、差分と要件だけを渡して呼ぶ（[harness-flow.md](harness-flow.md)）。`agy` の Gemini 4 Neon（planner と同じ。[決定 017](../decisions/017-agy-review-and-plan.md)） | 同上 |
| `worker` | 実装・検証 | 未指定（既定のツール。書き込み可） |

## 書き込み可の役割の直列化

worktree で隔離しないため、同じ作業ツリーに複数の子が同時に書き込むと衝突する。そこで、役割を次のように分ける（純粋関数 `isReadOnlyAgent`）。

- 読み取り専用：`tools` が指定されていて、その全部が `read`・`grep`・`find`・`ls` の中にある
- 書き込み可：それ以外（`tools` 未指定を含む）

1 回の呼び出しの中で、読み取り専用は `maxConcurrency` まで並列、書き込み可は 1 件ずつ渡した順に動かす（`runScheduled`）。読み取り専用の組と書き込み可の組は並行してよい。ツールの説明と `main.md` に、書き込み可の役割は 1 件ずつ動くこと・同じファイルを複数の依頼で編集させないことを書いている。

## 費用の集計

子の `message_end` の `usage`（`input`・`output`・`cacheRead`・`cacheWrite`・`totalTokens`・`cost.total`）を `ChildResult.usage` に集め、終了ごとに `Runtime.childCost`（サブエージェントの費用の合計）に足す。`agy` の子は使用量を返さないので、0 として扱う（[決定 017](../decisions/017-agy-review-and-plan.md)）。件数と同じく、`session_start`・`session_tree` でセッションの枝の `subagent` の結果（各要素の `usage.cost` の合計）から数え直す。`Runtime.childCost` は、要約（compaction）のハーネスの記録に使う（[harness-compaction.md](harness-compaction.md)）。フッターと `/usage` の表示は `Runtime.childCost` を使わず、`usage/children.ts` でセッションの全エントリ（捨てた分岐も含む）から、プロバイダーごとに数える（[usage.md](usage.md)）。

子の実行の後（`rt.childCost` に足した直後）に、`pi.appendUsage({kind: "subagent", provider, model, usage, note})` で、子の使用量をセッションの usage エントリにも記録する（`subagent/child.ts` の `usageRecord`。`model` は ID だけ、`note` は `<役割> <題名>`）。これで、pi 本体のフッターと `/session` にも子の分が入り、ハーネスの Anthropic の額（`harness/usage/`）もこのエントリから数える（details からは足さないので二重にならない）。記録しないのは、プロバイダーが分からない子（`agy` の子は使用量を返さない）、ターンが 0 の子（中断・起動の失敗）、キャッシュの分も含めてすべて 0 の子。記録に失敗しても、子の結果は失わない（握りつぶして続ける）。

## 完了の合図との関係

`subagent` の実行で、書き込み可の役割の依頼が 1 件以上成功したときも、成果物を作る操作に数える（[harness-instructions.md](harness-instructions.md)）。

## 既知の制約

- 別プロセス方式は、pi に同梱の公式の例（`examples/extensions/subagent`）と同じ作り。pi 本体は、方針としてサブエージェントを持たない（README に「sub-agents や plan mode は入れない。拡張やパッケージで作る」とある。1.5.2・1.6.0 で確認、2026-11-23）。本体に入ったら乗り換えを検討する
- 書き込み可の直列化は 1 回の呼び出しの中だけ。`subagent` ツールの呼び出し自体は順番に実行される（`executionMode: "sequential"`）ので、呼び出しをまたいで書き込み可が重なることはない。メインが同時に `edit` などで同じファイルを編集することは防がない（指示で、同じファイルを任せない分け方にする）
- 子のガードはメインと同じ拡張で、サブエージェントでは commit・push・ブランチの切り替え（switch/checkout）・pull・cherry-pick・rebase・revert・am・tag・worktree・PR・マージを拒否する。既定ブランチ上ではファイルの変更（write/edit）も拒否される（親が作業ブランチを作る）。それ以外の書き込みは、作業ルートなどのガードの範囲で許される
- 役割の `model` を指定すると `/subagent-model` より優先する。`backend: agy` の役割は `agy_model`（無ければ `model`）を `agy` に渡す
- `agy` の子は、pi の子のガード（commit・push・ブランチの切り替え・pull などの git 操作や PR・マージの拒否）の外で動く。ヘッドレスでは書き込み系のツールが自動で断られるので、ファイルは変わらないが、読み取りの範囲は `agy` の設定に従う
- `agy` の子の費用は 0 として扱う（`childCost` に足すのも 0）。フッターの額（Anthropic の額）は変わらない。`/usage` の内訳には、子のモデル名（`agy/<id>`）からプロバイダー `agy` として `agy $0.00` の行が出る（件数は全体の「N 件」に含まれる）。利用枠は `agy usage` で確かめる
- セッションの合計の件数と費用は、枝に残る `subagent` の結果の `details` から数え直す。断られた呼び出し（上限超過・未知の役割。`details` が無い）は数えない。ツールが例外で終わった呼び出しも `details` が残らないので、再開後は数えない
- `harness.json` の `subagent.maxTasks` を変えたら、引数スキーマの上限に反映するには `/reload` か再起動が要る（呼び出し時の件数の判定は、その時点の設定で行う）
