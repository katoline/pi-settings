# iPhone への通知（notify）

## 概要

Pi が応答を終えて入力待ちになったときと、エージェントの実行中に確認ダイアログが出たときに、dotfiles の Claude Code 用の通知フック（`~/.claude/hooks/notify.sh`）を呼んで iPhone へ通知する。

## 関連

- コード：`agent/extensions/notify/index.ts`（登録）・`agent/extensions/notify/logic.ts`（本文の組み立て・送信）
- テスト：`tests/notify.test.ts`
- 送信側：dotfiles（`~/Dev/seino914/dotfiles`）の `.claude/hooks/notify.sh` と `claude-notify/send-push.mjs`。設定は `~/.claude/claude-notify.json`（このリポジトリでは読まない）

## 挙動と処理

- 完了：`agent_settled` で、Esc での中断（`event.aborted`）でなければ送る。計画の自律ループは `agent_before_settle` で継続するので、ループの途中では送らず、止まったときに 1 回送る
- 確認ダイアログ：`agent_start` から `agent_settled` までの間に `ui_prompt_start` が来たら送る（`ask_user`・計画の確定・マージの確認など）。アイドル時に自分で開いたコマンドのダイアログ（`/models` など）では送らない
- 送る中身：Claude Code の hook と同じ形の JSON を notify.sh の stdin に渡す
  - 完了：`{ "hook_event_name": "Stop", "cwd": <作業ディレクトリ>, "message": "Pi: <最終応答の最初の行（最大 100 文字）>" }`。先頭の空でない行が完了の合図（`## ✅ 作業完了`。ハーネスの `DONE_MARKER`）なら、その行を飛ばして次の空でない行を本文にする。本文が取れなければ（合図だけの応答を含む）「Pi: タスクが完了しました」
  - ダイアログ：`{ "hook_event_name": "Notification", "cwd": ..., "message": "Pi: 確認待ち（<ダイアログのタイトル>）" }`。タイトルが無ければ「Pi: 確認待ちです」。タイトルは先頭の空でない 1 行だけを使い、最大 100 文字に切る（`plan_propose` の確定ダイアログのように、見出しにチェックリスト全体が入る場合があるため。全文を入れると push の上限（web-push は 4KB 前後）を超えて HTTP 413 で送れない）
- 通知の題名は notify.sh が `[<ディレクトリ名>] Stop` / `[<ディレクトリ名>] Notification` にする。イベント名を Claude Code と同じにしているので、`claude-notify.json` の `filters.events`・デバウンス・静音時間がそのまま効く（デバウンスのキーはイベント名＋ディレクトリ名なので、同じプロジェクトの Claude Code の通知と共有する）
- `bash <notify.sh>` を切り離して（`detached`・`unref`）起動し、Pi は待たない。notify.sh が無い・起動に失敗したなどは何もせず握りつぶす
- UI が無いとき（`ctx.hasUI` が false。print モードなど）は送らない
- サブエージェントは `--no-extensions -e <harness>` で起動するので、この拡張は読み込まれず、通知しない

## 設定

- 環境変数 `PI_NOTIFY_HOOK`：notify.sh のパスを差し替える（既定は `~/.claude/hooks/notify.sh`）
- 通知を止めたいときは、`claude-notify.json` の `filters` で調整するか、環境の `~/.pi/agent/extensions` のリンクから自動で読み込まれるこの拡張を外す（`agent/extensions/notify/` を外すか、`~/.pi/agent/extensions` のリンクを外す）。`package.json` の `pi` 欄はパッケージ配布用で、環境の自動読み込みには効かない

## 既知の制約

- 送信の前提（dotfiles の `.claude/setup.sh` でのリンク、`claude-notify` の依存、`~/.claude/claude-notify.json`）は dotfiles 側で整える。整っていなければ通知は届かない（送信の結果は `~/.claude/claude-notify.log` に残る）
- `claude-notify.json` のデバウンス（既定 30 秒）はイベント名（`Stop` / `Notification`）とディレクトリ名の組で判定する。`ask_user` の直後に `plan_propose` の確定ダイアログが出るなど、同じ実行の中で確認ダイアログが短時間に続くと、2 件目は「デバウンス期間内」として送られないことがある。この抑止は送信側（dotfiles の `claude-notify/send-push.mjs`）の設定なので、このリポジトリでは直していない。確実に受け取りたいときは `~/.claude/claude-notify.json` の `filters.debounceSeconds` を小さくする
- Stop の抑止判定（verify-gate・バックグラウンドのサブエージェント）は Claude Code 用なので、Pi からの呼び出しでは効かない（`session_id`・`transcript_path` を渡さない）
- 完了通知の本文で飛ばすのは、先頭の空でない行が完了の合図（`## ✅ 作業完了`）と完全に一致するときだけ。合図の後に空でない行が無ければ既定文になる。ダイアログ通知の本文（`notificationMessage`）と、行を取り出す `firstNonEmptyLine` は合図を飛ばさない
