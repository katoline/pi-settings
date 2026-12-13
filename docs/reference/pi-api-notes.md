# pi 1.10.0 の API の要点

## 概要

このリポジトリで使う、または使う予定の pi の API と挙動。出典は pi 同梱のドキュメント（`~/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/docs/`）と、必要に応じて `dist/` のコード。

## 関連

- [plan/](../plan/README.md)

## 置き場所と読み込み

- エージェントディレクトリは `~/.pi/agent`（環境変数 `PI_CODING_AGENT_DIR` で変えられる）
- 指示ファイル：`<agent-dir>/AGENTS.md`（または `CLAUDE.md` など）がどこでも読まれる。加えて作業ディレクトリとその親の `AGENTS.md` / `CLAUDE.md` も読まれる。`-nc` で無効
- `<agent-dir>/SYSTEM.md` はシステムプロンプトを置き換え、`APPEND_SYSTEM.md` は追記する
- 拡張：`<agent-dir>/extensions/*.ts`、`*/index.ts`、`*/package.json`（`pi.extensions`）を自動で読む。1 階層だけ
- スキル：`<agent-dir>/skills/` 配下の `SKILL.md` を再帰的に探す。frontmatter の `name` と `description` で、モデルが必要なときに読む。`/skill:<名前>` で強制できる
- pi にはサブエージェントとプランモードが組み込まれていない（拡張で作る）

## 拡張のイベント（使っているもの・使う予定のもの）

| イベント | 用途 | 要点 |
| --- | --- | --- |
| `tool_call` | ガード | 実行前に呼ばれる。`{ block: true, reason }` で止める。`event.input` を書き換えられる。ハンドラが例外を投げると、ツールは実行されず、例外の内容をエラーのツール結果にして返す（fail-closed。`pi-agent-core` の `agent-loop.js` が `beforeToolCall` の例外を `createErrorToolResult` にし、`pi-coding-agent` の `agent-session.js` の `_beforeToolCall` は `Extension failed, blocking execution: …` にして再 throw する）。ただし、ハーネスは `guards/register.ts` のラッパーで例外をすべて block に変換しているので、どちらに倒れても止まる |
| `tool_result` | 出力の秘匿 | ツールの結果を書き換えられる |
| `input` | マージ依頼の判定 | ユーザーの生の入力（`/skill:…` の展開前）。`event.source`（`interactive` / `rpc` / `extension`）、`event.streamingBehavior`（待機中は `undefined`） |
| `user_bash` | — | ユーザーが `!` / `!!` で実行するコマンド。**`tool_call` は通らない**（2026-11-23 に確認。ガードの対象外で、決定 005 の前提が成り立つ）。拡張は `user_bash` で横取りできるが、ハーネスは何も登録しない。確認した場所：`dist/modes/interactive/interactive-mode.js` の `handleBashCommand`（`emitUserBash` → `session.executeBash`）と `dist/core/agent-session.js` の `executeBash`（`tool_call` を出さずに実行）。`tool_call` を出すのは `_beforeToolCall`（モデルのツール呼び出し）だけ。docs/extensions.md の「User Bash Events」にも `!` は `user_bash` とある |
| `before_agent_start` | 固定の指示 | `systemPromptOptions.sections.<名前>` に名前つきセクションを差し込める。pi 1.9.1 から、システムプロンプトに送るモデル名の `model` セクションが入る（`sections` ではなく `systemPromptOptions.model`。1.10.0 で、モデルを切り替えた後に前のモデル名を返す不具合が直った。`_currentBaseSystemPromptOptions` が毎回 `model` を入れ直す）。`sections` を展開して差し込む拡張は、pi のセクションを消さない |
| `agent_start` | 状態の更新 | 低レベルの実行が始まる（`notify` は実行中を覚える） |
| `agent_before_settle` | 自律ループ | 止まる直前に呼ばれ、継続を要求できる |
| `agent_end` | 状態の更新 | 低レベルの実行が終わる。まだ自動の継続（再試行・要約のやり直し・キューしたメッセージ）があることがある |
| `agent_settled` | 通知（`notify`） | 自動の継続が無くなった最後に呼ばれる。`agent_end` は実行の区切りで、まだ続くことがある |
| `ui_prompt_start` | 通知（`notify`） | 拡張のダイアログや画面がユーザーを待ち始めるとき（`ui_prompt_end` は待ち終わり） |
| `message_end` | 完了の合図・使用額 | 確定したメッセージ。書き換えられる |
| `session_before_compact` | 要約 | 要約を差し替えられる |
| `session_start` / `model_select` | 状態の更新 | `session_start` の `reason` は `startup` / `reload` / `new` / `resume` / `fork` |

## 拡張の API

- `pi.registerCommand`・`pi.registerTool`・`pi.registerShortcut`・`pi.setActiveTools` / `pi.getActiveTools`・`pi.appendEntry`・`pi.appendUsage`・`pi.exec(cmd, args, { cwd, timeout })`
- `pi.appendUsage(record)`：セッションのメッセージが持たないモデルの利用を記録する（`{ kind, provider, model, usage, note? }`。`usage` は `{ input, output, cacheRead, cacheWrite, totalTokens, cost: { input, output, cacheRead, cacheWrite, total } }`）。セッションに `type: "usage"` のエントリとして入り、LLM のコンテキストには入らず、画面にも出ない。pi 本体のフッターの費用、`/session` のモデル別の内訳、トークンの合計に数えられる。ハーネスは、サブエージェントの利用を `kind: "subagent"` で記録する（[features/usage.md](../features/usage.md)）
- `ctx.ui.confirm` / `select` / `input`（ダイアログ）、`ctx.ui.notify`・`setStatus`・`setWidget`・`setEditorText` / `getEditorText` / `pasteToEditor`
- `ctx.hasUI`：TUI と RPC では true、`--print` と JSON モードでは false
- `ctx.model`・`ctx.modelRegistry`（`getProviderAuth`・`complete`・`streamSimple`）・`ctx.sessionManager`（`getBranch()`）

## CLI

- `pi --print`（`-p`）・`--mode json`・`--no-session`・`--tools <一覧>`（例：`read,grep,find,ls` で読み取り専用）・`--no-extensions`・`-e <拡張>`・`--model`・`--append-system-prompt`
- `pi --help` は読み込んだ拡張のオプションも表示する（拡張の読み込みエラーの簡易確認に使える）

## 設定ファイルの書き込み

- `settings.json` はロック（`proper-lockfile`、`realpath: false`）を取ってから `writeFileSync` で書く。シンボリックリンクならリンク先が更新される
- モデルを切り替えると `defaultProvider` / `defaultModel` が書き換わる
