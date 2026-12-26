# ハーネスの固定の指示と完了の合図

## 概要

pi への固定の指示（作業の約束事）を、`AGENTS.md`（コンテキストファイル）ではなく、拡張 `harness` がシステムプロンプトの `<harness>` セクションに差し込んで渡す（フェーズ 2）。完了の合図（最終応答の先頭行「## ✅ 作業完了」）はモデルに書かせず、拡張が書き足す。Codex・OpenCode Go・Anthropic API のどのモデルが読んでも通じる書き方にしている（決定 002）。`main.md` にはツール名・モデル名の指定としての製品名（Antigravity CLI・agy・Gemini など）を入れない（パスに含まれる `~/.codex/...`・`.claude/...` は除く）。

## 関連

- コード：`agent/extensions/harness/instructions/`（`main.md`・`subagent.md`・`load.ts`・`register.ts`）、`agent/extensions/harness/output/`（`done-marker.ts`・`register.ts`）
- テスト：`tests/harness-instructions.test.ts`・`tests/harness-output.test.ts`・`tests/harness-e2e-subagent.test.ts`（書き込み可の子が成功したときの合図）
- 決定：[002](../decisions/002-provider-neutral-instructions.md)（プロバイダーに依存しない 1 本）、[003](../decisions/003-auto-pr-and-merge-policy.md)（PR とマージ）、[011](../decisions/011-no-worktree.md)（worktree を使わない）
- 計画：[plan/phase-2-instructions-output.md](../plan/phase-2-instructions-output.md)（完了）
- 以前は `agent/AGENTS.md` を `~/.pi/agent/AGENTS.md` からリンクしていた（決定 002 の時点の置き場所）。フェーズ 2 で廃止した（[setup/linking.md](../setup/linking.md)）
- このリポジトリで作業するときの指示はルートの `AGENTS.md`（`CLAUDE.md` はそのリンク）で、別物

## 差し込み方

- `before_agent_start` で `event.systemPromptOptions.sections.harness` に指示の本文を入れる。`sections` 全体は置き換えず、既存のセクションは残す。システムプロンプトの全体も置き換えない
- メインは `main.md`、サブエージェント（環境変数 `PI_SUBAGENT=1`、ランタイムの `isSubagent`）は `subagent.md`
- ファイルは拡張の読み込み時に 1 度だけ読む。読めなければ pi を止めず、警告を出して差し込まない
- `main.md` を編集したら、pi を開き直すか `/reload` する

## main.md の節ごとの要約

| 節 | 要点 |
| --- | --- |
| 言語 | 応答・説明・コード内コメントは日本語。読む人が一度で分かるよう、1 文 1 論点・結論を先に・修飾語を近くに置く・1 段落 1 話題・直訳調を避ける・専門用語の言い換え・同じ語で指す・箇条書き・曖昧語を避ける・文体を混ぜない、の規則に従い、送信する前に読み直す。成果物（README・コミットメッセージ・PR の `summary` 等）の言語はプロジェクトの既存ドキュメントに合わせる（無ければ日本語）。ハーネスが作る PR 本文の見出しと確認結果は日本語の固定文で、`summary` とコミットメッセージはプロジェクトの言語に合わせる。チャットの応答は Markdown で書き、`<br>` などの HTML タグは使わない（`ui-compare` の `report.json` の説明文は HTML として埋め込める） |
| 進め方 | ファイルを変更する依頼は、計画をユーザーと確定してから、確認を求めずに検証・PR 作成まで進める。曖昧な点は計画の段階で `ask_user` で決める。ファイルを変更しない依頼（質問への回答）では計画を作らない |
| Git操作と PR | 完了して検証・独立レビューが済んだら commit し、`harness_pr_create` で PR を作る（bash の `gh pr` は使えない。既に open な PR があれば、題名は渡した `title` に置き換え、本文の生成部分だけ作り直して更新する）。検証が既存の失敗で通らないときは「変更後の検証」節に従う。コミットの分け方（1 コミット 1 つの目的・ファイルまで・土台から）・メッセージは既存の履歴の文体・秘密ファイルは add しない・既定ブランチ上なら作業ブランチを作る。マージはユーザーがマージの実行を依頼したときだけ（`harness_pr_merge` は入力に「マージ」「merge」があるとツール一覧に出るが、ツールが使えることは依頼を意味しない。否定文や話題としての言及では呼ばない。自分からは提案しない）、聞き返さずに `harness_pr_merge`（確認はツールのダイアログ）。ブランチは消さない。既定ブランチ上では commit ができず、既定ブランチへの push もできない（別の作業ブランチへの push はできる）。既定ブランチ上のリポジトリ内のファイルの変更（write/edit）もできない。作業ツリー・履歴・リモートを壊す操作は、指示があっても自分では実行せず、ガードが止めるので必要ならユーザーに `!<コマンド>` で実行してもらう（ガードの箇条と整合） |
| ファイル削除・プロセス停止 | 削除は作業ルート（既定は `~/Dev/kaishi`・`~/Dev/seino914`・`~/Dev/hobby`・`~/Dev/humanoid`）と一時領域（既定は `$TMPDIR`・`/tmp/claude-*`・`/tmp/pi-*`）の内側だけ。作業ルートと一時領域は `harness.json` の `workRoots`・`tempRoots` で変えられる。対象は変数やコマンド置換ではなく具体的なパスで書き、1 コマンドで指定する（`cd` で移動した場合も、追跡した cwd で許可範囲を判定する）。`pkill` / `killall` は使わない |
| 作業の進め方（PDCA） | `ask_user` → `plan_propose`（確定ダイアログ）→ `plan_update` / `plan_note` / `plan_add_item` → `harness_verify` → `harness_review` → `plan_report` の流れ。項目は着手時に `plan_update` で `in_progress` にする（差し戻しは進行中の項目に数える）。途中で見つけた追加作業は `plan_add_item` で項目に足す（`merge: true` の項目があればその直前）。マージ（`harness_pr_merge`）はユーザーが依頼に含めたときだけ項目に入れ、計画の最後に置いて `merge: true` を付ける。検証・独立レビュー・PR の作成・マージなどの付随作業の項目は `kind: task` にする（`kind: change` は検証の成功が完了に要る）。挙動に関わる変更（コード・フック・設定）の項目には `review: true` を付ける（ドキュメントのみや数行の自明な修正は付けなくてよい）。差し戻しが既定 3 周（`harness.json` の `flow.maxCyclesPerItem` で変えられる）で収束しない項目はハーネスが未完了にする。確定して未完了の間は `ask_user` が使えなくなり（一時停止中と完了後は使える）、質問せずに完了まで進める（[harness-flow.md](harness-flow.md)） |
| 自律実行のルール | 計画にない判断は妥当な既定で進めて `plan_note` で記録する（報告の「自分で判断したこと」）。ユーザーにしかできないことは `plan_update` の `deferred` で保留にして最後にまとめて依頼する。自分の変更と関係ない既存の失敗で `harness_verify` が通らない項目は、直さずに `deferred`（失敗の内容を理由に）で保留にする。止まる条件（エラーでの終了を含む）と `/plan resume`・`/plan clear`、一時停止の間は `ask_user` が使えること |
| 変更後の検証 | 変更後は `harness_verify` で検証コマンドを通す（`.harness/verify.json`、`check`、`lint`・`typecheck`・`type-check`・`test`・`build` の順に探す。`nix develop -c` の扱い）。`AGENTS.md` / `CLAUDE.md` の検証コマンドが探し方と違うなら `.harness/verify.json` に書く。書いたコマンドは `nix develop -c` で包まれないので、必要なら自分で付ける。作った `.harness/verify.json` は検証の設定なので PR に含めてコミットする（一時的に残すだけなら、残したことを報告する）。見つからなければ「未検証」と明記する。テストの skip などで通さない。自分の変更を直せる失敗は 1〜2 ファイルの数行なら自分で直し、それ以上は worker に戻して再検証する。commit・push・PR は原則として検証の成功が前提だが、変更と関係ない既存の失敗を `deferred` にしたときは commit して PR を作り、既存の失敗を報告に書く（PR 本文の「確認方法」にも載る）。マージ（`harness_pr_merge`）は、計画の検証が失敗している・独立レビューが未承認のままだとゲートで止まるので、ユーザーが `/plan clear` してから改めて依頼するか、GitHub で直接マージするよう案内する |
| サブエージェント | メインは要件・計画・依頼・確認・最終判断に専念し、実装とテストは `worker`、複数ファイルの調査は `scout` に任せる（自分でやるのは 1〜2 ファイルの確認と数行の自明な修正・ドキュメントだけ）、渡す前に仕様と完了条件を固める、4 つの役割、自己完結した依頼、書き込み可の役割は 1 件ずつで同じファイルを編集させない、子は質問・commit・push・ブランチの切り替え・pull・cherry-pick・rebase・revert・am・tag・worktree・PR・マージができない、報告は自分で確かめてから完了にする |
| 独立レビュー | `harness_review` を呼ぶ（読み取り専用の `reviewer` が別プロセスで、差分と要件だけを見て（再レビューでは前回の指摘と `notes` も見て）、最終行のマーカーで判定する。製品名は書かない）。cwd が git リポジトリの外では使えないので、配下のリポジトリの変更には `review: true` を付けず、必要なら `deferred`（理由: cwd が git リポジトリの外で独立レビューできない）にする。採否は自分で判断し、再レビューでは直した内容と直さない指摘の対象外の理由を `notes` に書いて渡す。`reviewer` は前回の指摘と `notes`、現在の差分全体で確認する。判定なしは承認とせず、2 回続くときは原因を報告して `deferred`（理由: レビューを判定できない）にする |
| レビューの範囲 | 脅威モデルで見る範囲を分け、再現経路のある指摘だけを出す。再レビューは現在の差分全体を対象にし、差し戻しの上限は既定 3 周（`flow.maxCyclesPerItem` で変更可）。同じ部品に同種の指摘が 2 回続いたら設計変更を提案し、確定した計画の実行中は質問せず `plan_note` に記録するか完了報告に書く |
| 秘密情報 | `.env`・鍵・`auth.json` を読まない・出さない・変更しない・コミットしない |
| パッケージインストールの制限 | グローバル環境へのインストールや `darwin-rebuild switch` / `home-manager switch` は指示があっても自分では実行できない（ガードが止める）。必要ならコマンドを示してユーザーに依頼する。ツールは devShell に宣言する |

「完了の合図」の節は置かない（拡張が書き足すため）。要約（compact）時に残す項目は `compaction/prompt.ts` 側で管理するので、`main.md` には要約の節を置かない。計画・`ask_user`・検証・独立レビューのツールはフェーズ 4 で入れたので、「作業の進め方（PDCA）」「独立レビュー」の節がそのツール名で書いてある。PR のツール（`harness_pr_create`・`harness_pr_merge`）はフェーズ 5 で入れ、「Git操作と PR」の節がそのツール名で書いてある（`pr` スキルは削除し、そのルールをこの節に移した）。`subagent` はフェーズ 3 で入れたので「サブエージェント」の節がある。

## subagent.md

任された作業だけを行う。commit・push・ブランチの切り替え・pull・cherry-pick・rebase・revert・am・tag・worktree・PR・マージ・独立レビューは親に任せる（自分の役割がそれを行うときは役割の定義に従い、食い違ったら役割の定義を優先する）。質問できないので、既定で進めて報告の「確認事項」に書く（「確認事項」は役割の定義の報告の形にある確認できなかった点・確認すべき判断・指摘・未解決点などの該当する欄。無ければ「未解決点」の欄を足す）。報告は、役割の定義に報告の形があればそれに従い（reviewer は指摘一覧と最終行のマーカーに従い、確認事項の欄を足さない）、無ければ「変更ファイル／実行した検証と結果／未解決点」の形。サブエージェントを起動する仕組みは [harness-models-subagents.md](harness-models-subagents.md)。親と同じ作業ディレクトリで動き、ほかの子が同時に動くことがあるので、任された範囲のファイルだけを変更する。既定ブランチ上では write/edit でファイルを変更できない（bash でも変更しない。親が作業ブランチを作る）。ユーザーにしかできないことはその作業はやらずに報告の「確認事項」に書く。`flake.nix` があるプロジェクトでは、ツールはその devShell のものを使い、エージェントのシェルでは direnv が効かないので `nix develop -c <コマンド>` で実行する。

## 完了の合図

`message_end` で、メインの assistant の確定メッセージの先頭に「## ✅ 作業完了」を置く（`done-marker.ts`）。セッションの作業ログと完了報告の文章の境目が分かるようにするため、本文の後にではなく先頭に置く（2026-11-29 に変更）。

付ける条件：その依頼の中で、成果物を作る操作が成功している、**またはその依頼の中で計画の完了報告（`plan_report`）を出した**（`rt.planCompleted`。新しいユーザーの依頼の開始と、計画の確定で戻る。完了後に `plan_add_item` で項目を足したり、`plan_update` で保留の項目を `in_progress` に戻したりして計画が未完了になったときも戻す）。ただし、確定した計画を自律で進めている間（未着手・進行中の項目が残り、一時停止していない。自律ループの途中の応答）と、計画が完了しているが未報告の間（`isComplete(plan) && !plan.reported && !rt.planCompleted`）は付けない（`plan_report` を呼ばずに終わった応答と、続けて促される完了報告の両方に付くのを防ぐ）。一時停止中・計画なし・報告済みの完了計画のときは、通常の条件で付く。

- `write`・`edit`
- bash の `git commit`・`git push`（`git -C <dir>` 形式を含む。`lib/shell.ts` の `parseShell`・`invocations` と `guards/git.ts` の `gitSubcommand` で実行されるコマンドを解析し、`rg "git commit" docs` や `echo git commit` のような文字列は数えない）
- `harness_pr_create`・`harness_pr_merge` の成功（拒否・失敗は `isError` で返すので数えない）。bash の `gh pr create` は拒否されるので、コマンドの判定からは外した
- `subagent` ツールで、書き込み可の役割（[harness-models-subagents.md](harness-models-subagents.md)）の依頼が 1 件以上成功した（`isFailed` でない）。`tool_execution_end` の結果の `details`（子の結果の配列。各要素の `writable` と失敗の判定）で判定する。pi 1.10.0 は、`tool_execution_end` の `result` に `details` を含めて渡す（e2e で確認）。読み取り専用の役割だけ、失敗、上限超過などの断りでは付かない
- `tool_execution_start`（`args` がある）でツール名とコマンドを `toolCallId` ごとに控え、`tool_execution_end`（`args` が無い）の同じ `toolCallId` で `isError` でないことを確かめて判定する

リセットは、依頼の実行が始まるとき（`before_agent_start` の `messageType === "user"`）。`input` は実行中のステア・後続メッセージでもキュー投入時に発火するため、リセットには使わない。

付けない：assistant 以外のメッセージ、`stopReason` が error / aborted / toolUse / length、ツール呼び出しを含むメッセージ、すでに先頭行が合図のもの、サブエージェント、成果物を作る操作が無かった依頼（質問への回答など）。

## 既知の制約

- bash の判定はシェル解析（`parseShell`・`invocations`・`gitSubcommand`）。`rg "git commit" docs`・`echo git commit` のような引数の文字列は数えない。`nix develop -c git commit` や静的な `bash -c '...'` の中は見るが、変数・エイリアス・スクリプト経由の間接実行は見ない（事故防止の補助なので許容）
- 1 つの依頼の途中で成果物を作った後、最後の応答が単なる質問の確認でも、合図は付く
- pi の作業中に次のメッセージを後続（followUp）としてキューに入れると、その回答にも合図が付くことがある。pi 1.10.0 は後続メッセージを新しい実行として始めず、同じエージェントループの中で渡すため（`before_agent_start` が発火せず、リセットされない）。合図が余計に付くだけでメッセージは壊れないので、直さない（2026-11-23 にユーザーが判断）
