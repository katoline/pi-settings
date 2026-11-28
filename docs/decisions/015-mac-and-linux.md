# 015: macOS と Linux（Ubuntu）の両方で使えるようにする

- 日付: 2026-11-29
- 状態: 有効

## 背景

この設定は手元の Mac で使っているが、Ubuntu のデスクトップ PC でも同じ Pi の設定・拡張・スキルを使いたい。当時、次の 3 か所がどちらか一方の OS しか見ていなかった。

- `ui-compare` スキルの一時領域が `/private/tmp/pi-<uid>` 固定（Linux では `/private` を作るのに root 権限がいる）
- `ui-compare` の Chrome の探索が macOS のパスだけ（Linux では `UI_COMPARE_CHROME` を渡さないと動かない）
- `flake.nix` の対応 system が `aarch64-darwin` と `x86_64-linux`（CI）だけ

## 決定

- OS の違いは「存在するパスを順に確かめる」で吸収する。`process.platform` は候補の組み立てにだけ使い、見つかったものを使う
- 一時領域は macOS が `/private/tmp/pi-<uid>`、Linux が `/tmp/pi-<uid>`（`/private/tmp` があるかで決める）
- Chrome は `UI_COMPARE_CHROME` → Playwright のキャッシュ → システムの Chrome の順。Playwright のキャッシュは macOS が `~/Library/Caches/ms-playwright`、Linux が `$XDG_CACHE_HOME`（既定 `~/.cache`）の `ms-playwright`
- 保護するグローバル環境は、Mac の `~/Dev/seino914/dotfiles` と Ubuntu の `~/Dev/kaishi/ubuntu-dotfiles` の両方を既定に入れる
- `flake.nix` は `aarch64-darwin`・`x86_64-linux`・`aarch64-linux`
- **今の Mac の挙動（パス・探索順・設定値）は変えない**。追加と分岐だけにする

## 理由

- 設定を OS ごとに 2 つ持つと、片方だけ古くなる（設定の二重管理を避ける）
- その環境に無いパスを候補に並べても判定に影響しないので、切り替えの操作が要らない
- Mac の使い勝手を変えないことを前提にしたので、既存の出力先・探索順をそのまま残せる

## 却下した案

- OS ごとに設定ファイル（`harness.json` など）を分ける：管理が 2 つになり、ずれる
- 一時領域を両 OS で `/tmp/pi-<uid>` に統一する：Mac の既存の出力先とドキュメントの記述が変わる（今の使い勝手を優先して見送り）
- Chrome を Nix で固定する：端末に元からある Chrome を使う今の使い勝手を変えてしまう

## 関連

- [docs/setup/platforms.md](../setup/platforms.md)・[docs/setup/development.md](../setup/development.md)
- [docs/features/ui-compare-skill.md](../features/ui-compare-skill.md)・[docs/features/harness-guards.md](../features/harness-guards.md)
- コード：`flake.nix`・`agent/skills/ui-compare/SKILL.md`・`agent/skills/ui-compare/lib.mjs`・`agent/extensions/harness/config.default.json`
