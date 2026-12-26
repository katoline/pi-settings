# ui-compare スキル

## 概要

`/skill:ui-compare [比較したい修正の説明] [--base <rev> | --pr [番号]]` で起動する。修正前（基準コミット。既定 HEAD。`--pr` なら PR の基点）と修正後（作業ツリー。`--pr` なら PR の最新コミット）の開発サーバーを並べて起動し、ログインした実画面を同じ操作で Playwright で撮って、修正ごとに説明と「修正前／修正後」の画像を並べた 1 枚の比較 HTML（画像は埋め込み）を一時領域に作り、`file://` の URL を返す。撮る画面・操作・説明文は、修正内容からモデルが決める。モデルが自動で使うことはない（`disable-model-invocation: true`）。

## 関連

- コード：`agent/skills/ui-compare/`（`SKILL.md`・`prepare-before.sh`・`shoot.mjs`・`build-report.mjs`・`verify-report.mjs`・`lib.mjs`）
- テスト：`tests/ui-compare-chrome.test.ts`
- 移植元：Claude Code 用の `seino914/dotfiles` の `.claude/skills/ui-compare`（2026-11-22 に旧方式を移植。2026-11-28 に移植元のコミット `22e4771`「ui-compare に --pr を足し、PR の基点と最新コミットを比べられるようにする」の時点へ合わせた。2026-12-07 に PR #40 のコミット `0f4dcb6`「/ui-compare のレポートで説明文の長さによらず左右の画像の上端をそろえ、全体の幅を広げて画像を大きくする」の時点へ合わせた）

## 処理

1. 作業ディレクトリを作る。親は pi の一時領域で、macOS は `/private/tmp/pi-<uid>`、Linux は `/tmp/pi-<uid>`（`/private/tmp` があるかで決める。どちらも権限 700）。その下の `<リポジトリのパスを記号に置き換えた名前>/ui-compare/<日付_時刻>/` に、撮影の仕様・画像・修正前のソース・サーバーのログ・HTML をまとめる（`SKILL.md` の手順 1 のコマンドで求めたパスを使い、変数ではなく具体的なパスを書いた `mkdir -p`・`chmod 700` で作る。動的なパスの `mkdir`・`chmod` はハーネスのガードが止めるため）
2. 差分（`--pr` なら `gh pr view` と `git fetch origin <base> pull/<番号>/head`・`git merge-base` で決めた PR の差分と本文）から、画面で違いが見える修正を選ぶ。画面に出ない修正は表の節にまとめる
3. `prepare-before.sh`：基準のソースを `git archive` で作業ディレクトリへ展開し、作業ツリーの `node_modules` を clonefile で複製して、作業ツリーを指す symlink を複製先へ張り替える。未追跡の `.env*` は中身を読まずにリンクする（作業ツリー・index・ref には書き込まない。`--pr` で修正後側が作業ツリーと違うときは、修正後側の展開にも使う）
4. 開発サーバーを `nohup … &` でバックグラウンドに起動し、ログを作業ディレクトリへ書く。起動コマンドは lockfile に合わせ（例: pnpm＋Next は `pnpm run dev -p <port>`、npm＋Vite は `npm run dev -- --port <port> --strictPort`、その他は `env PORT=<port> pnpm run dev`）、`flake.nix` があれば `nix develop -c` を前に付ける。`nohup` や `nix develop -c` の後ろでは `PORT=<port>` が環境変数の代入として扱われないため `env` を付ける。修正後側が作業ツリーで、既に開発サーバーが動いていればそれを使う
5. `shoot.mjs`：`shots.json` の仕様（ログイン・操作の手順・待ち・切り出し）に沿って、両側を撮る。Playwright は対象リポジトリの `node_modules` から読み、無ければ `nix build nixpkgs#playwright-driver` で取る（`lib.mjs`）
   - 使う Chrome は `UI_COMPARE_CHROME` → Playwright のキャッシュ → システムの Chrome の順に探す（`lib.mjs` の `chromePath`）。キャッシュは macOS が `~/Library/Caches/ms-playwright`、Linux が `$XDG_CACHE_HOME`（既定 `~/.cache`）の `ms-playwright`。システムの Chrome は macOS が `/Applications/Google Chrome.app`、Linux が `/usr/bin/google-chrome`・`google-chrome-stable`・`chromium`・`chromium-browser`・`/snap/bin/chromium`
6. `build-report.mjs`：`report.json`（`//` と `/* */` のコメントは読み飛ばす JSONC として読む）の仕様から、画像を埋め込んだ HTML を作る。左右の「説明文の行」と「画像の行」は subgrid で共有し、説明文の長さが違っても画像の上端をそろえる。全体の最大幅は 1680px、1 枚だけ載せる欄は 800px。`verify-report.mjs`：HTML を 1728×1000 で開いて撮り、壊れた・欠けた画像が無いか確かめる
7. 自分で起動したサーバーだけを、`lsof -ti tcp:<port> -sTCP:LISTEN` で確かめた PID への `kill <PID>` で止め、展開したソースを消す。HTML・画像・仕様・ログは残す

依存は bash・git・curl・lsof・Node・Playwright（対象リポジトリ、無ければ Nix）。`--pr` では `gh` も使う。

## pi 向けに変えた点（移植元との違い）

- 作業ディレクトリ：Claude Code の一時領域（`/private/tmp/claude-<uid>`）から、それと並ぶ pi の一時領域 `/private/tmp/pi-<uid>` に変えた（ガードの `tempRoots` で削除が許される場所）。2026-11-29 に Linux 対応：macOS は `/private/tmp/pi-<uid>` のまま、Linux は `/tmp/pi-<uid>` にした（ガードの `tempRoots` の `/tmp/pi-*` はどちらでも一致する）
- Chrome の探索：macOS のパスだけだったものを、Linux の Playwright のキャッシュとシステムの Chrome も見るようにした（`lib.mjs` の `chromeCandidates`）。macOS の並びは変えていない
- `SKILL.md`：
  - `${CLAUDE_SKILL_DIR}` を「このスキルのディレクトリ」に、Claude を「エージェント」に、`/ui-compare` を `/skill:ui-compare` にした
  - `model`・`argument-hint` を外した（引数の書き方は `description` に入れた）
  - AskUserQuestion の代わりに「ユーザーに聞いて答えを待つ（ターンを終える）」と書いた
  - pi の bash ツールにはバックグラウンド実行が無いので、`run_in_background` の代わりに `nohup … > <作業ディレクトリ>/before.log 2>&1 &` で起動し、500 のときはそのログを見るようにした
  - サーバーの停止で、`lsof` で待ち受けている PID を確かめてから `kill <PID>` する 2 段にした（ハーネスのガードは、kill の対象を `lsof -ti` の決まった形のコマンド置換に限っている）
  - Bash ツールの `timeout: 600000` の代わりに「`timeout` を付けない（付けるなら 600 秒以上）」と書いた
  - テストアカウントの置き場所の例に `AGENTS.md` を足した。PR を作らないことを明記した
- スクリプト：biome で整形した（引用符・改行だけ）。コメントの Claude・`/ui-compare` の表記を直した。処理は移植元と同じ

## 既知の制約

- 修正前側は git 管理外のもの（ビルド済みのファイル・LFS の実体・submodule）を持たない。依存は作業ツリーの `node_modules` の複製なので、基準と今とで依存が変わっていると修正前側が動かないことがある
- 修正後側の開発サーバーは作業ツリーで動くので、キャッシュ（`.next/` 等）を作り、`next-env.d.ts` 等を書き換えることがある
- `node_modules` の複製は APFS の clonefile（`cp -c`）で行い、使えない環境（Linux など）では通常のコピーになる（`prepare-before.sh`）
- 修正前と修正後で同じ開発用 DB を見るので、マイグレーションによる違いは写らない
- 出力は一時領域なので再起動等で消える。HTML は画像を埋め込むので 1〜3MB になる

## 確認したこと（2026-11-28）

- スクリプトの構文（`bash -n`・`node --check`）と biome
- 実際の撮影の通し確認は pi では未確認（移植元の Claude Code では使われている）。初回はユーザーが実際のプロジェクトで試す
