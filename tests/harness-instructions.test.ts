import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadInstructions } from "../agent/extensions/harness/instructions/load.ts";
import { registerInstructions } from "../agent/extensions/harness/instructions/register.ts";
import type { Runtime } from "../agent/extensions/harness/lib/runtime.ts";
import { runtime } from "./harness-helpers.ts";

type Handler = (event: object, ctx: object) => Promise<unknown>;

function setup(isSubagent: boolean, dir?: string) {
  const handlers = new Map<string, Handler>();
  const pi = { on: (name: string, h: Handler) => handlers.set(name, h) } as unknown as ExtensionAPI;
  const rt: Runtime = runtime({ isSubagent });
  registerInstructions(pi, rt, dir);
  return handlers;
}

const run = async (handlers: Map<string, Handler>, sections?: Record<string, string>) => {
  const options: { sections?: Record<string, string> } = sections ? { sections } : {};
  await handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
  return options.sections;
};

test("メインでは sections.harness に main.md が入り、既存の sections は消えない", async () => {
  const sections = await run(setup(false), { other: "x" });
  assert.equal(sections?.harness, loadInstructions("main"));
  assert.equal(sections?.other, "x");
});

test("サブエージェントでは subagent.md が入る", async () => {
  const sections = await run(setup(true));
  assert.equal(sections?.harness, loadInstructions("subagent"));
  assert.match(sections?.harness ?? "", /変更ファイル/);
  assert.match(sections?.harness ?? "", /役割の定義に報告の形があればそれに従う/);
  assert.match(sections?.harness ?? "", /確認できず/);
  assert.match(sections?.harness ?? "", /その作業はやらずに、報告の「確認事項」に書く/);
  assert.match(sections?.harness ?? "", /役割の定義の報告の形にある該当する欄/);
  assert.match(sections?.harness ?? "", /無ければ「未解決点」の欄を足す/);
  assert.match(sections?.harness ?? "", /`flake\.nix` があるプロジェクトでは/);
  assert.match(sections?.harness ?? "", /`nix develop -c <コマンド>` で実行する/);
  assert.match(
    sections?.harness ?? "",
    /commit、push、ブランチの切り替え.*PR の作成、マージ、独立レビューは、親（メインエージェント）に任せる/,
  );
  assert.match(sections?.harness ?? "", /自分の役割がそれを行うときは、役割の定義に従う/);
  assert.match(sections?.harness ?? "", /役割の定義とこの指示が食い違ったら、役割の定義を優先する/);
  assert.ok(!(sections?.harness ?? "").includes("main.md と同じ"));
});

test("main.md は、秘密情報を読まない・出力しない・変更しない・コミットしないと書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /は読まない・出力しない・変更しない・コミットしない/);
});

test("main.md は、プロセス停止に -sTCP:LISTEN 付きの新形式を書き、旧形式を勧めない", () => {
  const main = loadInstructions("main");
  assert.ok(main.includes("kill $(lsof -ti :<ポート> -sTCP:LISTEN)"));
  assert.ok(main.includes("接続中のクライアントを止めない"));
  assert.equal(main.includes("kill $(lsof -ti :<ポート>)"), false);
});

test("main.md は、削除の作業ルート・一時領域を既定として列挙し、harness.json で変えられると書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /既定は `~\/Dev\/kaishi`/);
  assert.match(main, /既定は `\$TMPDIR`・`\/tmp\/claude-\*`・`\/tmp\/pi-\*`/);
  assert.ok(main.includes("`harness.json` の `workRoots`・`tempRoots` で変えられる"));
  assert.ok(!main.includes(".claude/dev-roots"));
});

test("main.md は、削除を 1 コマンドで指定し、PR 更新で題名も置き換えると書く", () => {
  const main = loadInstructions("main");
  assert.ok(
    main.includes(
      "削除は 1 コマンドで具体的なパスを指定する（`cd` で移動した場合も、追跡した cwd で許可範囲を判定する）",
    ),
  );
  assert.ok(
    main.includes(
      "既に open な PR があれば、題名は渡した `title` にして、本文の生成部分だけ作り直して更新する",
    ),
  );
});

test("指示は、既定ブランチ上でファイルの変更（write/edit）もできないと書き、subagent.md にも書く", () => {
  const main = loadInstructions("main");
  assert.match(
    main,
    /既定ブランチ（`main` \/ `master` \/ `origin\/HEAD` の指す先）上では commit ができず、既定ブランチへの push もできない（別の作業ブランチへの push はできる）。既定ブランチ上のリポジトリ内のファイルの変更（write\/edit）もできない/,
  );
  assert.match(main, /先に作業ブランチを作る/);
  assert.match(main, /既定ブランチ上でのファイルの変更（write\/edit）・commit・push/);
  const sub = loadInstructions("subagent");
  assert.match(
    sub,
    /既定ブランチ上では write\/edit でリポジトリのファイルを変更できない（bash でも変更しない。親が作業ブランチを作る）/,
  );
});

test("main.md は、同種の指摘が 2 回続いたら設計変更を提案し、確定した計画の実行中は plan_note か完了報告に書くと書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /同じ部品に同種の指摘（抜け道・境界ケース）が2回続いたら/);
  assert.match(main, /確定した計画の実行中は質問せず、`plan_note` に記録するか完了報告に書く/);
});

test("main.md は、計画・検証・レビュー・PR のツールを書き、無いもの（worktree・pr スキル・pi --print の手順）に触れない", () => {
  const main = loadInstructions("main");
  assert.doesNotMatch(main, /作業用worktree/);
  assert.doesNotMatch(main, /完了の合図/);
  assert.doesNotMatch(main, /pi --print/);
  for (const name of ["harness_worktree", "skills/pr", "`pr` スキル"]) {
    assert.ok(!main.includes(name), name);
  }
  for (const name of [
    "ask_user",
    "plan_propose",
    "plan_update",
    "plan_note",
    "plan_report",
    "harness_verify",
    "harness_review",
    "harness_pr_create",
    "harness_pr_merge",
  ]) {
    assert.ok(main.includes(name), name);
  }
  // pr スキルにあったルールを持っている
  for (const rule of [/1 コミット = 1 つの目的/, /`git add -p`/, /履歴.*文体/, /秘密ファイル/]) {
    assert.match(main, rule);
  }
  assert.match(main, /自分で判断したこと/);
  // ファイルを変更しない依頼では、計画を作らない
  assert.match(main, /計画を作らずに/);
});

test("main.md は、subagent ツールの使い方（役割・自己完結した依頼・書き込み可は 1 件ずつ・子ができないこと）を書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /# サブエージェント/);
  assert.ok(main.includes("`subagent`"));
  for (const role of ["scout", "planner", "reviewer", "worker"])
    assert.ok(main.includes(role), role);
  assert.match(main, /自己完結/);
  assert.match(main, /1 件ずつ順番/);
  assert.match(main, /同じファイルを複数の依頼で編集させない/);
  assert.match(main, /質問・commit・push・ブランチの切り替え.*PR・マージができない/);
  assert.match(main, /自分で確かめてから完了/);
  // 独立レビューは harness_review で行う（pi --print の手順は無い）
  assert.match(main, /# 独立レビュー[\s\S]*`harness_review` を呼ぶ/);
});

test("main.md は、応答をわかりやすい日本語で書く規則と、送信前の見直しを書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /# 言語/);
  for (const rule of [
    /1 文に 1 つのこと/,
    /結論を先に/,
    /修飾する語は、修飾される語のすぐ前/,
    /1 段落は 1 つの話題/,
    /直訳調/,
    /専門用語/,
    /同じものを指す語/,
    /箇条書きか表/,
    /中身を隠さない/,
    /文体（です・ます調／だ・である調）/,
    /送信する前に書いた文を読み直す/,
  ]) {
    assert.match(main, rule);
  }
  // 成果物の言語・原文のままにするもの・HTML タグの扱いは残す
  assert.match(main, /成果物.*プロジェクトの既存ドキュメントに合わせる/);
  assert.match(main, /PR 本文の見出しと確認結果は日本語の固定文/);
  assert.match(main, /`summary` とコミットメッセージはプロジェクトの言語に合わせる/);
  assert.match(main, /原文のまま/);
  assert.match(main, /HTML タグは使わない/);
});

test("main.md は、PDCA・レビュー・既存の失敗・判定なし・要約の扱いを書く", () => {
  const main = loadInstructions("main");
  // Do で途中の追加作業を項目に足す
  assert.match(main, /`plan_add_item`/);
  // 再レビューで notes を渡し、reviewer は前回の指摘と notes・差分全体で見る
  assert.match(main, /`harness_review` の `notes`/);
  assert.match(main, /前回の指摘と `notes`、現在の差分全体/);
  // 固有の失敗と deferred の扱い、commit・PR の前提
  assert.match(
    main,
    /自分の変更と関係ない既存の失敗で検証が通らない項目を `plan_update` の `deferred`/,
  );
  assert.match(main, /変更を commit して PR を作り、既存の失敗を報告に書く/);
  assert.match(main, /PR 本文の「確認方法」にも失敗の記録が載る/);
  // 判定なしは承認ではなく、続くときは deferred にする
  assert.match(main, /判定なしは承認ではなく/);
  assert.match(main, /`deferred`（理由: レビューを判定できない）/);
  // 破壊的な操作とインストールは、指示があっても自分では実行しない
  assert.match(main, /ユーザーの明示的な指示があっても自分では実行しない/);
  assert.match(main, /ユーザーの明示的な指示があっても自分では実行できない/);
  // 差し戻しの上限は設定で変えられる
  assert.match(main, /`flow.maxCyclesPerItem` で変えられる/);
  // 製品名を出さない（決定 002）
  for (const name of ["Gemini", "Antigravity", "agy"]) {
    assert.ok(!main.includes(name), name);
  }
  // 要約の節は削除した
  assert.doesNotMatch(main, /要約（compact）時に残すこと/);
});

test("main.md は、付随作業の項目を kind: task にし、change は検証の成功が完了に要ると書く", () => {
  const main = loadInstructions("main");
  assert.match(
    main,
    /検証・独立レビュー・PR の作成・マージなどの付随作業の項目は `kind: task` にする/,
  );
  assert.match(main, /`kind: change` は検証の成功が完了に要る/);
});

test("main.md は、挙動に関わる変更に review: true を付け、検証コマンドに type-check を含める", () => {
  const main = loadInstructions("main");
  assert.match(
    main,
    /挙動に関わる変更（コード・フック・設定）の項目は `review: true` を付ける（ドキュメントのみや数行の自明な修正は付けなくてよい）/,
  );
  assert.match(main, /`lint`・`typecheck`・`type-check`・`test`・`build` の順に探す/);
  // 再レビューでは notes の対応メモを渡す
  assert.match(
    main,
    /実装の経緯や自分の結論は渡さない（再レビューで `notes` に書く対応のメモは除く）/,
  );
  // git のリポジトリの外では独立レビューできない
  assert.match(main, /cwd が git リポジトリの外で独立レビューできない/);
});

test("main.md は、既存の失敗を deferred にした計画でマージがゲートで止まったときの案内を書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /計画の検証が失敗している・独立レビューが未承認のままだとゲートで止まる/);
  assert.match(main, /`\/plan clear` してから改めて依頼するか、GitHub で直接マージする/);
});

test("main.md は、マージの依頼と語の検出を分け、ツールが使えることは依頼を意味しないと書く", () => {
  const main = loadInstructions("main");
  assert.match(main, /ユーザーがマージの実行を依頼したときだけ行う/);
  assert.match(
    main,
    /`harness_pr_merge` は入力に「マージ」「merge」があるとツール一覧に出るが、ツールが使えることは依頼を意味しない/,
  );
  assert.match(main, /自分からは提案しない/);
  // 「語があるときだけ依頼」と読める旧文面を残さない
  assert.doesNotMatch(main, /入力に「マージ」「merge」があるとき）だけ行う/);
});

test("main.md は、ask_user の一時停止中の例外と、verify.json の nix develop -c・コミットの扱いを書く", () => {
  const main = loadInstructions("main");
  assert.match(
    main,
    /確定して未完了の間は `ask_user` が使えなくなり（一時停止中と完了後は使える）、質問せずに完了まで進める/,
  );
  assert.match(
    main,
    /`.harness\/verify.json` に書いたコマンドは `nix develop -c` で包まれないので、必要なら自分で `nix develop -c <コマンド>` と書く/,
  );
  assert.match(
    main,
    /作った `.harness\/verify\.json` は検証の設定なので PR に含めてコミットする（一時的に残すだけなら、残したことを報告する）/,
  );
});

test("指示ファイルが読めなければ、例外を出さず、差し込まない", async () => {
  const empty = mkdtempSync(path.join(tmpdir(), "pi-harness-"));
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (m: string) => warned.push(m);
  try {
    const handlers = setup(false, empty);
    assert.equal(handlers.has("before_agent_start"), false);
    assert.equal(warned.length, 1);
  } finally {
    console.warn = warn;
  }
  writeFileSync(path.join(empty, "main.md"), "  本文\n");
  assert.equal(loadInstructions("main", empty), "本文");
});
