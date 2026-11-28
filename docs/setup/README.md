# 環境の細部

## 概要

このリポジトリの設定を手元の pi に効かせるための、リンク・設定ファイル・プロバイダーの認証をまとめる。

## 一覧

| ファイル | 内容 |
| --- | --- |
| [linking.md](linking.md) | `~/.pi/agent` からリポジトリへのシンボリックリンクと、配置スクリプト `scripts/install.sh` の使い方 |
| [platforms.md](platforms.md) | Mac と Linux（Ubuntu）で共通の部分、OS ごとに違うパス、Ubuntu で用意するもの、実機での確かめ方 |
| [settings.md](settings.md) | `agent/settings.json` のキーと、pi が書き換える場面 |
| [providers.md](providers.md) | Codex・OpenCode Go・Anthropic API の認証と、利用状況の取得元 |
| [development.md](development.md) | 開発環境（devShell・direnv・`npm run check`）、CI、Dependabot、ブランチ自動削除 |
