# Mac と Linux（Ubuntu）

## 概要

このリポジトリの設定・拡張・スキルは、macOS と Linux（Ubuntu）のどちらでも同じように使える。OS で違うのは「どこに何があるか」だけで、設定ファイル・拡張・スキルは共通にしてある。違いは、存在するパスを順に確かめることで吸収する（[決定 015](../decisions/015-mac-and-linux.md)）。

## 関連

- 決定：[015](../decisions/015-mac-and-linux.md)
- リンクと配置：[linking.md](linking.md)／開発環境：[development.md](development.md)
- 機能：[harness-guards.md](../features/harness-guards.md)・[ui-compare-skill.md](../features/ui-compare-skill.md)

## どちらの OS でも同じもの

- `agent/` を `~/.pi/agent` にリンクする使い方（`scripts/install.sh` は bash と `ln` だけで動く）
- 拡張（`harness`・`exit`・`clear`・`notify`）・サブエージェントの役割の定義・スキル（`git-pull`・`nix-setup`・`ui-compare`）
- 設定の既定値（`workRoots`・`tempRoots`・`defaultBranches` など）
- devShell の中身（Node 22。system の宣言だけが OS ごとに違う）

## OS で違うもの

| 項目 | macOS | Linux（Ubuntu） | 吸収のしかた |
| --- | --- | --- | --- |
| pi の一時領域 | `/private/tmp/pi-<uid>` | `/tmp/pi-<uid>` | `/private/tmp` があるかで決める（`ui-compare/SKILL.md` の手順 1） |
| Playwright のキャッシュ | `~/Library/Caches/ms-playwright` | `$XDG_CACHE_HOME`（既定は `~/.cache`）の `ms-playwright` | 候補を順に存在確認する（`ui-compare/lib.mjs` の `chromeCandidates`） |
| システムの Chrome | `/Applications/Google Chrome.app` | `/usr/bin/google-chrome`・`google-chrome-stable`・`chromium`・`chromium-browser`・`/snap/bin/chromium` | 同上。`UI_COMPARE_CHROME` を指定すればそれを使う |
| 保護するグローバル環境 | `~/Dev/seino914/dotfiles` | `~/Dev/kaishi/ubuntu-dotfiles` | 両方を既定に入れる（その環境に無いパスは判定に影響しない） |
| devShell の system | `aarch64-darwin` | `x86_64-linux`・`aarch64-linux` | `flake.nix` に 3 つ宣言する（`x86_64-linux` は CI でも使う） |
| インストールのガード | `brew`・`darwin-rebuild` | `apt`・`snap`・`nixos-rebuild` | どちらも止める対象に入っている（出番が無いだけ） |

## Ubuntu で用意するもの

- Node 22.19 以上（pi の要求）と pi 本体（`npm install -g` など。ガードがグローバルへのインストールを止めるので、導入はユーザーが行う）
- `nix`（devShell・CI と同じ検証・`nix-setup` スキル）。`direnv` は任意
- `lsof`：`kill $(lsof -ti :<ポート> -sTCP:LISTEN)` と `ui-compare` の後始末で使う（Ubuntu では既定で入っていないことがある。`sudo apt install lsof` はユーザーが実行する）
- `bash`・`git`・`curl`・`gh`（`gh` は PR まわりで使う）
- `agy`（Antigravity CLI。planner/reviewer の既定バックエンド）。サインインして `agy -p ...` が使える状態にする。使わないなら `agent/agents/planner.md`・`reviewer.md` から `backend: agy` を外すと、`model` の Opus 5.6（`anthropic/claude-opus-5-6`）で pi の子として動く
- Chrome か Chromium（`ui-compare`）。無ければ `UI_COMPARE_CHROME` で実行ファイルを指定する

## 実機で確かめる

```sh
scripts/install.sh --dry-run   # 何をするかを確認する
scripts/install.sh             # ~/.pi/agent にリンクを張る
nix develop -c npm run check   # 開発環境（direnv が効いていれば npm run check）
```

そのあと pi を開き直し（または `/reload`）、`/plan`・`/skill:git-pull`・`/skill:ui-compare` を一度ずつ動かして、ガードと一時領域が期待どおりかを確かめる。

## 既知の制約

- Ubuntu 実機での pi の起動と `ui-compare` の通し実行は未確認（2026-11-29 時点）。CI（`ubuntu-latest`）で `nix develop -c npm run check` が通るところまでを確かめている
- `ui-compare` の `node_modules` の複製は APFS の clonefile（`cp -c`）が使えればそれを使い、使えない環境では通常のコピーになる（遅いが動く）
- Ubuntu では `TMPDIR` が未設定のことが多く、その場合はハーネスの `tempRoots` の `$TMPDIR` が `/tmp` になる（`lib/runtime.ts` の `env.TMPDIR || tmpdir()`）。そのため Linux では `/tmp/<何でも>` の削除が許される（macOS は `TMPDIR` が `/var/folders/...` なので、その中だけ）。消えるのは一時領域だけで、作業ルートの外の通常のファイルは消せないが、Linux のほうが削除できる範囲が広いことは知っておく
