# ハーネスのガード

## 概要

pi が実行しようとするツール呼び出し（bash・read・write・edit・grep・find・ls）を実行前に判定し、事故につながるものを止める拡張 `harness` のガードの部分（フェーズ 1 で導入。`harness` 拡張は、ほかに固定の指示・完了の合図・モデル選択・サブエージェント・計画と自律ループ・PR のツールも登録する）。危ない操作は確認ダイアログを出さずに黙って拒否し、必要ならユーザーが `!` で実行する。bash からの PR の作成・更新・マージも常に拒否し、専用ツール（`harness_pr_create`・`harness_pr_merge`。[harness-pr.md](harness-pr.md)）へ誘導する。

## 関連

- コード：`agent/extensions/harness/`
  - `index.ts`（入口）、`guards/register.ts`（pi への接続）、`guards/index.ts`（bash・ファイルツールの判定）
  - `guards/git.ts`・`fs.ts`・`install.ts`・`secrets.ts`・`paths.ts`・`merge.ts`（マージの依頼の判定。`harness_pr_merge` が使う）、`lib/shell.ts`（シェルの字句解析）・`git-state.ts`・`config.ts`・`runtime.ts`・`verdict.ts`・`types.ts`、`config.default.json`
  - テスト：`tests/harness-*.test.ts`（`harness-helpers.ts` は共通の設定値）
- 決定：[003](../decisions/003-auto-pr-and-merge-policy.md)（PR とマージ）、[012](../decisions/012-merge-gate-without-plan.md)（マージのゲート）、[005](../decisions/005-dangerous-ops-silent-block.md)（危ない操作は黙って拒否）、[004](../decisions/004-port-harness.md)（移植）
- 計画：[plan/phase-1-guards.md](../plan/phase-1-guards.md)（完了）、[plan/phase-5-pr-tools.md](../plan/phase-5-pr-tools.md)（完了。PR・マージを専用ツールに置き換えた）
- 前身の `git-guard` 拡張（`agent/extensions/git-guard/`）はこのガードに置き換えて削除した

## 挙動

判定は「拒否」「許可」の 2 つ。拒否の理由はモデルに返る（何をなぜ止めたか、代わりにどうするか）。

### 拒否

「`!` の案内」が「あり」のものは、ユーザーが自分で実行すれば済む操作（移植元では確認ダイアログだったもの）で、理由の末尾に「必要ならユーザーに `!<コマンド>` で自分で実行してもらうよう伝えてください。」が付く。

| 分類 | 対象 | `!` の案内 |
| --- | --- | --- |
| git：既定ブランチ | 既定ブランチへの commit・push（`HEAD` やリモート省略の push も、現在のブランチで判定）、既定ブランチ上での `git merge`・`revert`・`cherry-pick`・`am` | |
| git：履歴・リモート | force push（`-f` / `--force` / `--force-with-lease` / `+refspec`）、`--no-verify`（commit の `-n` を含む）、`--mirror` / `--all` / `--prune`、リモートブランチの削除（`--delete` / `-d` / `:ref`。マージ済みかどうかにかかわらず常に拒否。マージ済みブランチの削除は GitHub のワークフローが行う）、ブランチ名を変数やコマンド置換で組み立てた push | |
| git：破壊的 | `git commit --amend`、`reset --hard`（`--merge` / `--keep`）、`clean`（`-n` 以外）、`checkout` で既存のパスを指定した破棄（`checkout -- .`・`checkout <パス>`・`-f` を含む結合フラグ）、`restore`（`--staged` のみは許可）、`switch --discard-changes`、`branch -D`（`--delete --force`・`-df` などの結合を含む）、`stash drop` / `clear`、`rebase`、`filter-branch`、`reflog expire`、`gc --prune`、`update-ref -d`、`tag -d`、`worktree prune` | あり |
| git：worktree | `worktree remove` の `--force`・相対パス | |
| git：サブエージェント | サブエージェントからの commit・push・merge・pull・switch・checkout・cherry-pick・rebase・revert・am・tag・worktree | |
| gh | `gh pr merge` と `gh api` の `/pulls/<番号>/merge`（依頼の有無にかかわらず常に拒否し、`harness_pr_merge` へ誘導する）、`gh pr create`（別名 `gh pr new`）/ `gh pr edit` と `gh api` での PR の作成・更新（`…/pulls`・`…/pulls/<番号>` への書き込み。`harness_pr_create` へ誘導する）、`gh api` のそのほかの書き込み（`-X GET` / `--method GET` の明示があれば `-f` / `-F` があっても許可。`gh api graphql` は本文の `query=` / `--field=query=` に `mutation` を含むとき、または `@ファイル`・`--input`・変数・コマンド置換で中身を見られないときだけ拒否）、`gh secret` / `variable` / `ruleset` / `ssh-key` / `gpg-key` / `auth` の変更系（`list` / `status` / `view` / `check` は許可）、`gh repo create` / `delete` / `archive` / `rename` / `edit` / `transfer`、`gh release create` / `delete` / `edit` / `upload`、サブエージェントからの `gh pr` の書き込み。`gh -R <repo>` / `--repo <repo>` を付けても同じ | |
| 削除 | 作業ルートと一時領域の外の `rm` / `rmdir` / `unlink` / `shred` / `trash`、`find -delete` / `-exec rm`（先頭の `-H` / `-L` / `-P` / `-O` / `-D` を読み飛ばして判定）、`rsync --delete`、`xargs` 経由の削除、変数やコマンド置換で組み立てたパスの削除。`cd`・`pushd`・`popd` で移動した後の cwd で判定する | |
| プロセス停止 | `pkill` / `killall` / `fuser -k`、PID（2 以上の数字）と `$(lsof -ti :ポート -sTCP:LISTEN)`・`$(lsof -ti tcp:ポート -sTCP:LISTEN)` などの決まった形以外の `kill` | |
| インストール | `sudo` などの権限昇格（`!` の案内の代わりに、実行してほしいコマンドをユーザーに示すよう案内）。`brew install` / `upgrade` / `uninstall` / `reinstall` / `tap` / `untap` / `bundle`（`bundle check` / `list` / `dump` は許可。`--file <path>` は読み飛ばして判定）、`npm` / `pnpm` / `yarn` / `bun` の `-g`、`pip --user`、`pipx`、`uv tool`、`cargo` / `go` / `gem install`、`nix profile`、`nix-env`、`nix-channel`、`home-manager switch`、`nixos-rebuild`、`darwin-rebuild`（`switch` / `activate` / `rollback` / `edit`）、`curl … \| sh`（`( ... ) \| sh`・`{ ...; } \| sh` のグループ直後のパイプを含む） | あり（`sudo` を除く） |
| 保護パス | `~/Dev/seino914/dotfiles`（Mac のグローバル環境）・`~/Dev/kaishi/ubuntu-dotfiles`（Ubuntu のグローバル環境）と `~/.pi/agent` への書き込み。対象はリダイレクト先と、`rm` / `unlink` / `rmdir` / `shred` / `find -delete` / `mv` / `cp` / `tee` / `sed` / `dd of=` / `tar -x -C` / `unzip -d` などの引数、書き込み系 git サブコマンドの `-C` / `--work-tree` / `--git-dir` の値と、`-C` を順に解決した実効作業ディレクトリそのもの（`cd` で保護パスに入ってからのパス引数なしの `git add -A` / `git pull` も拒否）、その作業ディレクトリ基準のサブコマンド以降のパス引数（`--output` / `--output=<path>` の出力先を含む）。`tar`・`unzip` は複数の展開先をすべて検査し、指定しないときは cwd も検査する（動的な展開先は拒否）。`sed` は macOS の `sed -i ''` や `-ne` などの結合フラグを扱う。シンボリックリンクは解決前後の両方で判定し、変数やコマンド置換で組み立てたパスも拒否する。作業ディレクトリがその内側なら許可 | あり |
| 秘密情報 | 秘密ファイル（`.env`・秘密鍵・`auth.json` など。`.env.example` などのテンプレートは除く）の読み取り・出力・変更、`git add` で秘密ファイルまたは秘密ファイルを含むディレクトリを追加すること（`-A` / `--all` は `-Av` / `-vA` などの結合フラグも含め、パス指定がなければサブディレクトリからでもリポジトリルートを走査する。`git add .` や明示パス付きはそのパスだけを走査する。gitignore された未追跡の秘密ファイルは追加対象外なので許可する。追跡済み・`-f` / `--force`・明示指定・リポジトリ外や git の判定に失敗したときは拒否する）、変数やコマンド置換で組み立てたパス、環境変数の一覧（`env`・`env -u FOO` などのコマンドを続けないオプション付きの `env`・`printenv`・`export -p`・`set` など）、秘密を持つ大文字の変数の出力 | |
| ファイルツール | write / edit の、既定ブランチ上でのリポジトリ内の編集と `.git` の中への書き込み。read / write / edit / grep / find / ls の秘密ファイル（`grep` はパスが秘密ファイルを含むディレクトリ、またはパス省略時の cwd も拒否）。パスは `@`・`file://`・Unicode 空白を正規化してから判定する | |
| 解析不能 | 構文を解析できないコマンド（クォートの閉じ忘れなど）、変数やコマンド置換で組み立てた `eval` や `sh -c` | |
| 内部エラー | 判定中の例外（fail-closed） | |

### PR の作成・マージ（専用ツールへの誘導）

bash からの `gh pr merge`・`gh api` の `/pulls/<番号>/merge`・`gh pr create`（別名 `gh pr new`）・`gh pr edit`・`gh api` での PR の書き込みは、依頼の有無にかかわらず拒否する（`sh -c` や `$( )` の中も含む）。理由に、使う専用ツールを書く。マージのツール `harness_pr_merge` は、ユーザーが依頼した実行でだけ使え、確認ダイアログを出す（[harness-pr.md](harness-pr.md)）。フェーズ 1 の暫定の依頼ゲート（bash での確認ダイアログ）は、これに置き換えた。サブエージェントからの `gh pr` の書き込みは、これまでどおり専用の理由で拒否する。

### 許可

上のどれにも当たらないもの。普段の作業は止まらない：作業ブランチでの `git add`・`git commit -m`・`git push -u origin feat/x`、`gh pr view` / `list` / `checks` / `diff`、ローカルの `npm install`、作業ルートと一時領域（`/private/tmp/claude-*`・`/private/tmp/pi-*` を含む）の内側のファイルの削除、`git switch -c` などの作業ブランチの作成、`kill -l` / `kill -L` / `kill --list` でのシグナル一覧。

## 処理

- `tool_call` イベントで判定する。bash は `command`、それ以外は `path`（`file_path`）を見る。1 本の try/catch で包み、例外は拒否にする（pi はフックが例外を投げるとツールを実行してしまうため）
- bash：`lib/shell.ts` でコマンドを字句解析する。`;` `&&` `||` `|` `&` 改行で分け、`sh -c` と `eval`（先頭の `--` を読み飛ばした静的な文字列）と `$( )`・バッククォートの中まで再帰的に解析する。静的な `eval` と `sh -c` の中身は実行順どおりにインライン展開する（`eval` は現在のシェル、`sh -c` は別のサブシェルとして扱い、`sh -c` の中の `cd` は外側に漏らさない）。`( ... )` と `&` のバックグラウンド実行も別のサブシェルとして扱い、内側の `cd` を外側に漏らさない（単独の `&` は、`&&` / `||` の直後の改行を含む AND-OR リスト全体を一つのサブシェルにし、入れ子の `( )` / `$( )` は子のサブシェルのまま親だけをバックグラウンドへ付け替える）。`sh -c -- <コマンド>` の `--` も読み飛ばす。`env` / `timeout` / `nohup` / `time` / `xargs` / `command`（`-v` / `-V` の存在確認は実行とみなさない）などのラッパーと、`env -C <dir>` / `env --chdir=<dir>` の移動先（動的なら拒否）と、`nix develop -c` / `nix shell -c`・`direnv exec <dir>` を剥がし、パス付きの呼び出し（`/bin/rm`）は基本名で見る。単独の `|` / `|&` でつながれたコマンドには同じ `pipelineId` を振り、`|` / `|&` の直後のコマンドに `pipedFrom` を付ける。`( ... )` や `{ ...; }` のグループの直後に単独の `|` があるときは、グループ内のコマンドと後続のパイプラインを同じ `pipelineId` にする（`(curl ... || wget ...) | sh` や `{ curl ...; } | sh` も拒否し、`(curl ...) | cat` や `(curl ...) && sh` は拒否しない）。グループと `|` の間に `2>/dev/null` などのリダイレクト（fd 番号付き・ターゲット語のクォートやエスケープを含む）があっても読み飛ばして同じ `pipelineId` にする（`(curl ...) 2>/dev/null | sh` や `{ curl ...; } 2>/dev/null | sh` も拒否し、`(curl ...) 2>/dev/null && sh` は拒否しない）。`curl … | sh` は取得コマンドと標準入力を実行するインタプリタが同じパイプラインにいるときだけ拒否する。グループの `)` の後ろでは AND-OR リストを改行で続けない（`cd … && (true)` の後の行の `&` に前の `cd` を巻き込まない）。静的な `eval` は現在のサブシェルを親から引き継ぎ（自己参照させない）、`sh -c` は新しいサブシェルにする。リダイレクト（`2>&1`・`> file`）とヒアドキュメントの本体はコマンドの引数に数えない。変数やコマンド置換で組み立てた語は「動的」として、判定できないものは拒否する
- git の状態は、必要なコマンド（commit・push・merge・revert・cherry-pick・am）のときだけ `git rev-parse` / `branch --show-current` / `symbolic-ref` で取る。毎回取り直す。write / edit は、ツールの cwd ではなく、対象ファイルのあるディレクトリ（無ければ存在する最も近い親）のリポジトリの状態で、既定ブランチ上かを判定する。`.git` の中（`.git` というパス要素を含むパス）は、`.git` の中では `git rev-parse` が失敗するため、git の状態に関係なく拒否する。コマンド内の `cd`・`pushd`・`popd`（サブシェルは別々に追う）と `git -C <dir>`（静的パス）を追い、その作業ディレクトリの状態で判定する。`git -C` に変数やコマンド置換を使った場合は拒否する
- 同じコマンド内の `git checkout -b` / `-B`、`git switch -c` / `-C` / `--create`、`git switch <名前>` のあとは、切り替え後のブランチで判定する（例：`git switch -c feat/x && git commit` は既定ブランチ上でも通る）。`git checkout <パス>` は、パスが存在するときだけ破棄として拒否する（ブランチ名との区別のため）
- 既定ブランチ：設定の `defaultBranches` に、`origin/HEAD` の指す先を加える
- パスの判定は、存在する最も深い祖先の実パスに解決してから行う（symlink の回避を防ぐ。Mac の `/tmp` は `/private/tmp` へのリンクなので、一時領域の `/tmp/claude-*` などのパターンも、先頭の固定部分を実パスにして照合する）。保護パスは、リンクの解決前後どちらかが内側なら拒否する
- マージの依頼の判定（`input` イベント）は、ガードではなく `flow/pr-tools.ts` が行う（[harness-pr.md](harness-pr.md)）。ガードは入力を見ない
- `tool_result` イベントで、ツールの出力に含まれる形の決まったトークン（秘密鍵ブロック・`sk-ant-…`・`sk-proj-…` / `sk-svcacct-…` / `sk-admin-…`・`sk-…`・GitHub トークン（`ghp_` など・`github_pat_…`）・`AKIA…`・Slack の `xox*`・JWT・同じ行の `Bearer <トークン>`・URL 内のパスワード `scheme://user:pass@`（`${VAR}`・`<password>`・`{pass}` などのプレースホルダーは実際の値ではないので残す））を `[秘匿]` に置き換える。**秘匿するのは形の決まったトークンだけ**。`password=hunter2` のような形の決まらない秘密は、「名前=値」から推測せず秘匿しない（ソースコードを書き換えないため。秘密ファイルの読み取り自体はガードが止める）。`structuredContent` は JSON 文字列ではなく値を走査して置き換える
- `!` で始まるユーザーのコマンド（`user_bash` イベント）は `tool_call` を通らないので、ガードの対象外（決定 005 の前提。確認結果は [reference/pi-api-notes.md](../reference/pi-api-notes.md)）

## 設定値

`agent/extensions/harness/config.default.json` に、`~/.pi/agent/harness.json`（`PI_CODING_AGENT_DIR` があればそのディレクトリの `harness.json`）の上書きを重ねる。キー単位の置き換えで、文字列の配列（`workRoots` など）、`selectModelOnStartup`（boolean）、`compactionModel`（`provider/id` の形式の文字列）、`autoCompactPercent`（1〜100 の整数）、`subagent`・`flow`（オブジェクト内の正の整数）を受け付け、型や値が合わないキーと壊れた JSON は無視する。`~` は先頭だけ展開する（`tempRoots` は展開しない）。

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `workRoots` | `~/Dev/kaishi`・`~/Dev/seino914`・`~/Dev/hobby`・`~/Dev/humanoid` | 削除を許す作業ルート（ルート自身は含まない） |
| `tempRoots` | `$TMPDIR`・`/tmp/claude-*`・`/tmp/pi-*` | 削除を許す一時領域。`/tmp/pi-<uid>` は pi の一時領域（ui-compare スキルの出力先）。ルート自身は含まない |
| `protectedGlobalPaths` | `~/Dev/seino914/dotfiles`・`~/Dev/kaishi/ubuntu-dotfiles` | 開発中に変更させないグローバル環境（作業ディレクトリがその内側なら許可）。Mac と Ubuntu の両方の dotfiles を並べている（自分の環境に無いパスは判定に影響しない） |
| `protectedHarnessPaths` | `~/.pi/agent` | ハーネスと認証情報の置き場所（同上。設定の編集はリポジトリのほうで行う） |
| `defaultBranches` | `main`・`master` | 既定ブランチとして扱う名前 |

環境変数 `PI_SUBAGENT=1` で起動されたときは、サブエージェント向けの制限（git の書き込み・`gh pr` の書き込み・`git worktree`）が効く。

## 既知の制約

- 文字列の検査なので、`python -c` やスクリプト経由の間接実行はすり抜ける。事故防止の部品として扱う（脅威モデルはルートの `AGENTS.md`）
- `git checkout <名前>`（`-b` なし）による切り替えは追わない（ファイル指定と区別できないため）。`git checkout main && git merge feat/x && git push` のようなコマンドは、`git merge` の時点では現在のブランチで判定される
- `cd` は静的な移動を追うが、`cd -` と変数やコマンド置換で組み立てた移動先は判定できないため残りのコマンドを拒否する。不明な `-` で始まるオプションは cwd を変えない。`sh -c`・`( ... )`・`&` のバックグラウンド実行の中の `cd` は外側と別に追う
- 保護パスの判定は、書き込み系コマンドの引数に含まれるパスで行う。読み取り専用の git サブコマンド（`git log`・`git diff`・`git status` など）は、作業ディレクトリが保護パスの外でも許可する。ただし `fetch` は `.git` に書き込むため読み取り専用にせず、`remote` は位置引数なし（一覧）か先頭が `show` / `get-url` のときだけ、`config` は `--get`・`--get-all`・`--get-regexp`・`--get-urlmatch`・`--list` / `-l` などの明示的な読み取りか、書き込みフラグがなく位置引数が 1 個までの参照形（`--file` / `-f`・`--blob`・`--type`・`--default` などの値付きオプションの値は位置引数に数えない）のときだけ読み取り専用にする。`diff`・`show`・`log` などに `--output` / `--output=<path>` が付く場合も書き込み扱いにする。書き込み系の git サブコマンドは、`-C` / `--work-tree` / `--git-dir` の値と実効作業ディレクトリ自体も含めて拒否し、`-C` を順に解決した作業ディレクトリを基準にサブコマンド以降のパス引数（`--output` の出力先を含む）を判定する
- `git worktree remove` が許可されるのは、`--force` なしで絶対パスを指定したとき。pi では worktree を使わない方針（[decisions/011](../decisions/011-no-worktree.md)）なので、移植元の「このハーネスが作った worktree だけ」の所有チェックは入れない
- `tar` / `rsync` / `zip` の `--exclude` などの除外指定は、秘密ファイルの読み取りとして扱わない
- ディレクトリに秘密ファイルが含まれるかの走査は、`.git`・`node_modules`・`.next`・`dist`・`build`・`out`・`coverage`・`.direnv`・`.turbo`・`.cache`・`target` を辿らない。5 万エントリを超えたときは、秘密ファイルの有無を確認できないものとして止める
- git の引数のうち commit メッセージ（`-m` / `--message` / `-F` / `--file` の値）は、秘密ファイルのパスとして見ない
- 変更の破棄や秘密情報・保護パスの検査では、変数やコマンド置換で組み立てたパスは判定できないため拒否する。ただし `git log`・`git diff`・`git status` などの読み取り専用サブコマンドと、`git config --get "$KEY"` のような読み取り形の `config` の引数は、リビジョンなどの非パス引数も含めて変数でも許可する（保護パスへの書き込みには使えない。`git config user.email x` のような書き込み形は動的な引数も通常の秘密パス検査の対象にする。秘密情報の検査でも、`<rev>:<path>` の静的なパス部分が秘密ファイルを指す場合を除いて許可する）
- `git add -A` / `git add .` のディレクトリ走査では、git の管理下で未追跡かつ ignored の秘密ファイルは追加対象にならないためスキップする（追跡済み・`-f` / `--force`・明示指定・リポジトリ外や git の判定に失敗したときは拒否する）。パス指定のない `-A` / `--all`（`-Av` / `-vA` などの結合フラグを含む）は `git -C <cwd> rev-parse --show-toplevel` で得たリポジトリルートを走査し、失敗時は従来どおり `.` を走査する。`git add .` や明示パス付きはそのパスだけを走査する
- `curl` / `wget` は引数をオプションとして解析し、結合したショートオプション（`curl -fsSLo .env`・`wget -qO .env`）と `--name=value` 形式も扱う。パスとして検査するのは curl の `-o` / `--output`・`-T` / `--upload-file`・`-b` / `--cookie`・`-c` / `--cookie-jar`・`-D` / `--dump-header`・`-K` / `--config`・`-E` / `--cert`・`--key`・`--cacert` / `--capath`・`--netrc-file`・`--trace` / `--trace-ascii` / `--stderr`・`--output-dir`・`--proxy-cert` / `--proxy-key` / `--proxy-cacert` / `--proxy-capath` などの値と、wget の `-O` / `--output-document`・`-o` / `--output-file`・`-a` / `--append-output`・`-i` / `--input-file`・`-P` / `--directory-prefix`・`--load-cookies` / `--save-cookies`・`--post-file` / `--body-file`・`--certificate` / `--private-key`・`--ca-certificate` / `--ca-directory` / `--crl-file`・`--warc-file` / `--hsts-file` などの値。`-H` / `--header`・`-d` / `--data`・`-X` / `--request`・`-u` / `--user`・`-A` / `--user-agent`・`-e` / `--referer`・`-w` / `--write-out`・`-m` / `--max-time`・`-x` / `--proxy` や wget の `-U` / `--user-agent`・`-e` / `--execute`・`-t` / `--tries`・`-T` / `--timeout`・`-w` / `--wait`・`-Q` / `--quota`・`-l` / `--level`・`-A` / `--accept`・`-R` / `--reject`・`-D` / `--domains`・`-X` / `--exclude-directories` など、値付きだがパスではないオプションの値はパスと誤認しない。curl の `-O` は値を取らないフラグとして次の URL を出力パスと誤認しない。`@` / `=@` で指定したファイル（`curl -d @.env`・`curl -F file=@.env`・`curl -H @.env` など）は引数全体を走査して検査し、`curl -d@.env`・`curl -sd@.env`・`curl -H@.env` のようなショートオプション添付の `@ファイル` も検査する。curl のフォーム `-F` / `--form` は `@file;type=...` や `@file;filename=...` の `;` 以降のパラメータを除いたパス部分と、`name=<file` の `file` 部分を検査する。`--data-urlencode` は `name@file`（`=` を含まない形）を検査し、`name=content` の content に `@` があるだけの普通の値（`curl --data-urlencode "email=user@example.com"` など）はパスと誤認しない。`-b` / `--cookie` は値に `=` を含むときは cookie 文字列として扱い、パス検査をしない（`curl -b "session=$SID" http://localhost:3000/api` などは許可する）。`=` を含まない値（`curl -b .env`・`curl --cookie .env`）は従来どおりパスとして検査し、`curl -b .env=1` のように `.env` を含む値は安全側で拒否する
- プロセス置換 `<(...)` / `>(...)` を含むコマンドは一律拒否する。中身を安全に判定するのはリスクが大きいためで、読み取り専用の `diff <(git show HEAD:a.ts) <(git show main:a.ts)` のような用途も拒否される。`bash <(...)` や `source <(...)` によるスクリプト実行を防ぐため
- here-string `<<<` の右辺は標準入力に渡す文字列であり、ファイルパスではないためパス検査をしない（`jq . <<< "$JSON"` は許可する）。`<<< "$(cat .env)"` のように内側のコマンド置換は別のコマンドとして従来どおり検査する
- `git push` の引数が動的（変数・コマンド置換）だと拒否する。detached HEAD の `git push`（refspec 省略）も、行き先を判定できないので拒否する。リポジトリの外では git 自身が失敗するので止めない
- `gh api` での PR の作成・更新の検出は、パスが `…/pulls` か `…/pulls/<番号>` で、書き込みのメソッドかフィールド指定（`-f` / `-F` / `--input`）があるものに限る。それ以外の `gh api` の書き込みは、PR 以外も含めて一律に拒否する
- 画像など、テキスト以外のツール出力は秘匿しない
