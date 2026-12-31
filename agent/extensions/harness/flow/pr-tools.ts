import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextMergeRequested } from "../guards/merge.ts";
import { isSecretPath } from "../guards/secrets.ts";
import { chooseRepo } from "../lib/repos.ts";
import type { Runtime } from "../lib/runtime.ts";
import { parseNul } from "./fingerprint.ts";
import { type Plan, type PrRecord, recordPr } from "./plan.ts";
import {
  type ApiResult,
  applyGeneratedSection,
  buildPrBody,
  type ChecksResult,
  checksLabel,
  judgeChecksResult,
  judgeProtection,
  mergeGate,
  parseGithubRemote,
  protectionNotice,
} from "./pr.ts";
import { PR_MERGE, syncActiveTools } from "./tools.ts";

/** テストで短くする、CI を待つ間隔と上限 */
export interface PrDeps {
  checkPollMs?: number;
  /** 実行中のチェックを待つ上限 */
  checkTimeoutMs?: number;
  /** チェックがまだ登録されていない(none)ときに待つ上限 */
  noChecksGraceMs?: number;
}

/** flow が持つ、計画の保存と作業ツリーの指紋 */
export interface FlowBridge {
  save(plan: Plan | undefined, ctx: ExtensionContext): void;
  fingerprint(ctx: ExtensionContext): Promise<string>;
}

const ok = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
/** 失敗・拒否。`isError` を立てるので、完了の合図の「成果物を作る操作」には数えない */
const fail = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  details: undefined,
  isError: true,
});

/** 拒否・ゲートで止めたときに、計画のマージの項目をどう扱うか */
const DEFER_GUIDE = (reason: string) =>
  `計画にマージの項目があれば、plan_update の deferred(理由: ${reason})にして、残りの項目を進めてください。`;

const COMMIT_GUIDE =
  "コミットは、1 コミット = 1 つの目的で分ける(変更とそれに追従する docs・テストは同じコミット。単位はファイルまでで `git add -p` はしない。土台から先に。メッセージは既存の履歴の文体に合わせる。秘密ファイルは add しない)。";

/**
 * PR の作成・更新(`harness_pr_create`)と、依頼ゲートつきのマージ(`harness_pr_merge`)。
 * メインだけが使う(`registerFlow` から呼ぶ)。git・gh は pi.exec で、ホストで実行する。
 *
 * - bash からの `gh pr create / edit / merge` と、`gh api` での PR の書き込みは、ガードが拒否してここへ誘導する
 * - マージは、ユーザーの入力に「マージ」「merge」があるとき(`rt.mergeRequested`)だけツール一覧に出す。
 *   依頼はその実行の間だけ有効で、実行が終わったら(`agent_settled`)消す(決定 012)。
 *   実行時にも依頼を確かめ、確認ダイアログで許可されたときだけ、`gh pr merge <番号> --merge` を行う。
 *   `--delete-branch` は付けない(リモートのマージ済みブランチは GitHub Actions が消す)
 */
export function registerPrTools(
  pi: ExtensionAPI,
  rt: Runtime,
  flow: FlowBridge,
  deps: PrDeps = {},
): void {
  if (rt.isSubagent) return;
  const pollMs = deps.checkPollMs ?? 15_000;
  const checkTimeoutMs = deps.checkTimeoutMs ?? 20 * 60_000;
  const noChecksGraceMs = deps.noChecksGraceMs ?? 60_000;

  // ---- マージの依頼 ----
  // 拡張が送った入力はユーザーの依頼ではないので数えない。event.text は /skill:… の展開前なので、
  // スキル本文中の「マージ」には反応しない
  pi.on("input", async (event) => {
    if (event.source !== "extension") {
      rt.mergeRequested = nextMergeRequested(
        rt.mergeRequested,
        event.text,
        event.streamingBehavior !== undefined,
      );
      syncActiveTools(pi, rt);
    }
    return { action: "continue" };
  });

  // 依頼は、その実行(steer・followUp を含む)の間だけ有効。実行が終わったら消し、ツール一覧から外す。
  // `/plan resume` は input を通らずに実行を始めるので、前の実行の依頼が残っていると、
  // 依頼の無い実行でマージできてしまう(決定 003 の「依頼が無ければダイアログも出さない」に反する)
  // 確認ダイアログの拒否の記録も、依頼と一緒に戻す
  pi.on("agent_settled", async () => {
    if (!rt.mergeRequested && !rt.mergeDeclined) return;
    rt.mergeRequested = false;
    rt.mergeDeclined = false;
    syncActiveTools(pi, rt);
  });

  // ---- git・gh ----
  async function run(cmd: "git" | "gh", cwd: string, args: string[], timeout = 30_000) {
    try {
      return await pi.exec(cmd, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) {
      // コマンドが無い・cwd が無いなど。失敗として扱う
      return {
        code: 127,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        killed: false,
      };
    }
  }
  const git = (cwd: string, args: string[], timeout?: number) => run("git", cwd, args, timeout);
  const gh = (cwd: string, args: string[], timeout?: number) => run("gh", cwd, args, timeout);
  const out = async (cwd: string, args: string[]) => {
    const r = await git(cwd, args);
    return r.code === 0 ? r.stdout.trim() : "";
  };
  const toplevel = async (dir: string) =>
    (await out(dir, ["rev-parse", "--show-toplevel"])) || null;
  /** 対象リポジトリのルートを決める（path 指定 → cwd → cwd の配下の探索。lib/repos.ts）*/
  const resolveTarget = (cwd: string, path: string | undefined) =>
    chooseRepo({ cwd, path, home: rt.home, toplevel });

  /** 既定ブランチの名前(origin/HEAD の指す先、無ければ設定の候補のうち origin にあるもの) */
  async function defaultBranches(root: string): Promise<{ names: Set<string>; base: string }> {
    const names = new Set(rt.config.defaultBranches);
    const head = await out(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let base = head.startsWith("origin/") ? head.slice("origin/".length) : "";
    if (base) names.add(base);
    else {
      for (const name of rt.config.defaultBranches) {
        const r = await git(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/origin/${name}`,
        ]);
        if (r.code === 0) {
          base = name;
          break;
        }
      }
    }
    return { names, base: base || (rt.config.defaultBranches[0] ?? "main") };
  }

  /** 既定ブランチが保護されているか(ルールセットとブランチ保護)を確かめる。作らない(決定 007) */
  async function checkProtection(root: string, base: string) {
    const remote = parseGithubRemote(await out(root, ["remote", "get-url", "origin"]));
    if (!remote) return protectionNotice("unknown", base);
    const slug = `${remote.owner}/${remote.repo}`;
    const branch = encodeURIComponent(base);
    const toApi = (r: ApiResult): ApiResult => ({
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
    });
    const rules = toApi(await gh(root, ["api", `repos/${slug}/rules/branches/${branch}`]));
    const classic = toApi(await gh(root, ["api", `repos/${slug}/branches/${branch}/protection`]));
    return protectionNotice(judgeProtection(rules, classic), base);
  }

  // ---- harness_pr_create ----
  pi.registerTool({
    name: "harness_pr_create",
    label: "PR を作成・更新",
    description:
      "今の作業ブランチを push し(`git push -u origin <ブランチ>`。force はしない)、PR を作る。すでにあれば更新する。確認は出さない。本文は、コミットの一覧と計画の直近の検証結果から、概要・変更点・確認方法の固定の形で作る(生成部分は harness のマーカーで囲み、更新では、その外側に書かれた内容を残す)。先にコミットを済ませておく(ブランチの変更と重なる未コミットの変更があると拒否する。無関係な未コミットの変更は PR に含めず、結果に注意として出す)。既定ブランチ上・detached HEAD では使えない。PR を作る前に、既定ブランチが GitHub で保護されているかを確かめ、未保護なら結果に知らせる(設定はしない)。cwd が git のリポジトリでなくても、path で対象のリポジトリを指定するか、cwd の配下にリポジトリが 1 つだけあれば、そこで作れる。",
    parameters: Type.Object({
      title: Type.String({ description: "PR の題名(1 つの目的)" }),
      summary: Type.Optional(
        Type.String({ description: "概要(1〜3 文)。省略するとコミットの件名から作る" }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            "対象のリポジトリ（ルートか、その内側のディレクトリ）。省略すると、cwd がリポジトリならそこ、そうでなければ cwd の配下（3 階層まで）から探す",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const title = params.title.trim();
      if (!title) return fail("題名(title)が空です。");
      // ルートが決まらないときは push も gh も呼ばない
      const choice = await resolveTarget(ctx.cwd, params.path);
      if (!choice.root) return fail(choice.reason ?? "git のリポジトリの外では、PR を作れません。");
      const root = choice.root;
      const branch = await out(root, ["branch", "--show-current"]);
      if (!branch) {
        return fail(
          "ブランチ上にいません(detached HEAD)。作業ブランチを作って、切り替えてください: git switch -c <ブランチ名>(feat/… など)",
        );
      }
      const { names, base } = await defaultBranches(root);
      if (names.has(branch)) {
        return fail(
          `既定ブランチ(${branch})上では、PR を作れません。作業ブランチを作って、変更を移してください: git switch -c <ブランチ名>(feat/… など)。そのあと、変更をコミットしてから、もう一度呼んでください。${COMMIT_GUIDE}`,
        );
      }
      // 作業ツリーの未コミットの変更。ブランチのコミットで変更したファイルと重なるものだけ拒否し、
      // 無関係なもの（PR に含まれない）は残したまま進めて、結果で注意する
      const dirtyMessage = (detail: string) =>
        fail(
          `コミットされていない変更があります。先にコミットしてから、PR を作ってください。${COMMIT_GUIDE}\n\n${detail.slice(0, 500)}`,
        );
      const dirtyStatusResult = await git(root, ["status", "--porcelain"]);
      if (dirtyStatusResult.code !== 0) {
        return fail(
          `作業ツリーの状態を取得できませんでした: ${dirtyStatusResult.stderr.trim().slice(0, 500)}`,
        );
      }
      const dirtyStatus = dirtyStatusResult.stdout.trim();
      let leftoverDirty: string[] = [];
      if (dirtyStatus) {
        // リネーム元・先の両方を判定できるよう --no-renames を付ける。
        // ステージ済みと作業ツリーの差分を両方集める（`git diff HEAD` だけでは `AD`/`MM` の
        // ステージ側が抜けることがあるため、`--cached` の結果も足す）
        const trackedDirty = await git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
        const stagedDirty = await git(root, [
          "diff",
          "--cached",
          "--name-only",
          "--no-renames",
          "-z",
          "HEAD",
        ]);
        const untrackedDirty = await git(root, [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
        ]);
        if (trackedDirty.code !== 0 || stagedDirty.code !== 0 || untrackedDirty.code !== 0)
          return dirtyMessage(dirtyStatus);
        const dirtyFiles = [
          ...new Set([
            ...parseNul(trackedDirty.stdout),
            ...parseNul(stagedDirty.stdout),
            ...parseNul(untrackedDirty.stdout),
          ]),
        ];
        // status が dirty なのにファイルを特定できないときは、判定できないので安全側で拒否する
        if (dirtyFiles.length === 0) return dirtyMessage(dirtyStatus);
        // ブランチで変更したファイル。base との差分を取れないときは判定できないので、
        // 安全側で未コミットの変更を拒否する
        let changedFiles: string[] | null = null;
        for (const ref of [`origin/${base}`, base]) {
          const r = await git(root, ["diff", "--name-only", "--no-renames", "-z", `${ref}...HEAD`]);
          if (r.code === 0) {
            changedFiles = parseNul(r.stdout);
            break;
          }
        }
        if (!changedFiles) return dirtyMessage(dirtyStatus);
        const changedSet = new Set(changedFiles);
        const overlapping = dirtyFiles.filter((f) => changedSet.has(f));
        if (overlapping.length > 0) return dirtyMessage(dirtyStatus);
        leftoverDirty = dirtyFiles;
      }

      // 既定ブランチとの差分のコミット(古い順)
      let logged = await git(root, ["log", "--format=%s", `origin/${base}..HEAD`]);
      if (logged.code !== 0) logged = await git(root, ["log", "--format=%s", `${base}..HEAD`]);
      const known = logged.code === 0;
      const commits = known ? logged.stdout.split("\n").filter(Boolean).reverse() : [];
      if (known && commits.length === 0) {
        return fail(
          `既定ブランチ(${base})との差分のコミットがありません。変更をコミットしてから、PR を作ってください。`,
        );
      }

      // push の前に、ブランチの履歴の変更ファイルに秘密ファイルが含まれていないか確かめる。
      // 最終差分だけを見ると、コミットしてから削除した秘密ファイルを見逃す。
      // マージコミットは `-c`（combined diff）で、どの親とも違うファイルだけを見る。
      // 既定ブランチを取り込むマージで、main 側の秘密ファイルを誤検出しないため。
      // 履歴を取れないときは、検査できないので安全側で止める
      const parseHistoryFiles = (stdout: string) => stdout.split(/[\0\r\n]+/).filter(Boolean);
      let branchChanged: string[] | null = null;
      for (const ref of [`origin/${base}`, base]) {
        const r = await git(root, [
          "log",
          "--format=",
          "--name-only",
          "--no-renames",
          "-c",
          "-z",
          `${ref}..HEAD`,
        ]);
        if (r.code === 0) {
          branchChanged = parseHistoryFiles(r.stdout);
          break;
        }
      }
      if (!branchChanged) {
        return fail(
          `既定ブランチ(${base})との履歴（変更ファイル）を取得できないため、秘密ファイルが含まれていないか確認できません。PR を作らずに止めました。新規リポジトリでは、最初のコミットを既定ブランチ（main など）に置いて push してから、作業ブランチで PR を作ってください。`,
        );
      }
      const secretFiles = [...new Set(branchChanged)].filter((file) => isSecretPath(file));
      if (secretFiles.length > 0) {
        return fail(
          `秘密ファイルがブランチの変更に含まれています: ${secretFiles.join(", ")}\n秘密ファイルはコミット・push しないでください。ブランチの履歴から外す操作（rebase・amend など）は自分では実行できないので、ファイル名を報告し、計画の PR の項目を plan_update の deferred（理由: 秘密ファイルがブランチの履歴に含まれている）にして、残りの項目を進めてください。ユーザーに履歴から外す操作を依頼してください。`,
        );
      }

      const notice = await checkProtection(root, base);

      const pushed = await git(root, ["push", "-u", "origin", branch], 120_000);
      if (pushed.code !== 0) {
        return fail(`push に失敗しました: ${pushed.stderr.trim().slice(0, 500)}`);
      }

      // 検証は cwd のリポジトリで実行したものなので、対象が別のリポジトリなら本文に載せない
      // (別リポジトリの検証を、別リポジトリの PR 本文に載せない)。同じリポジトリでも、
      // 現在の作業ツリーの指紋が検証の記録と一致するときだけ載せる(古い検証結果を載せない)
      const cwdRepo = await toplevel(ctx.cwd);
      const same = cwdRepo !== null && cwdRepo === root;
      const latest = same ? rt.plan?.verifications.at(-1) : undefined;
      const currentFp = latest ? await flow.fingerprint(ctx) : "";
      const verification = latest && latest.fingerprint === currentFp ? latest : undefined;
      const generated = buildPrBody({
        ...(params.summary ? { summary: params.summary } : {}),
        commits,
        ...(verification ? { verification } : {}),
      });

      const listed = await gh(root, [
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--json",
        "number,url,body",
        "--limit",
        "1",
      ]);
      if (listed.code !== 0) {
        return fail(`open な PR を取得できませんでした: ${listed.stderr.trim().slice(0, 500)}`);
      }
      let existing: { number: number; url: string; body?: string } | undefined;
      try {
        existing = (
          JSON.parse(listed.stdout || "[]") as { number: number; url: string; body?: string }[]
        )[0];
      } catch {
        existing = undefined;
      }

      let number: number;
      let url: string;
      if (existing) {
        const edited = await gh(root, [
          "pr",
          "edit",
          String(existing.number),
          "--title",
          title,
          "--body",
          applyGeneratedSection(existing.body ?? "", generated),
        ]);
        if (edited.code !== 0)
          return fail(`PR を更新できませんでした: ${edited.stderr.trim().slice(0, 500)}`);
        number = existing.number;
        url = existing.url;
      } else {
        const created = await gh(root, [
          "pr",
          "create",
          "--base",
          base,
          "--head",
          branch,
          "--title",
          title,
          "--body",
          generated,
        ]);
        if (created.code !== 0)
          return fail(`PR を作れませんでした: ${created.stderr.trim().slice(0, 500)}`);
        url = created.stdout.trim().split("\n").at(-1) ?? "";
        number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
      }

      if (rt.plan) {
        const record: PrRecord = { number, url, title, merged: false };
        if (notice) record.warning = notice;
        flow.save(recordPr(rt.plan, record), ctx);
      }
      const leftoverNotice = leftoverDirty.length
        ? `\n\n注意: 未コミットの変更が残っています（PR には含まれません）: ${leftoverDirty.join(", ")}`
        : "";
      return ok(
        `PR を${existing ? "更新" : "作成"}しました: #${number} ${url}${notice ? `\n\n注意: ${notice}` : ""}${leftoverNotice}\nマージは、ユーザーが依頼したときだけ行います。依頼が無ければ、この URL を報告して止めてください。`,
      );
    },
  });

  // ---- harness_pr_merge ----
  const sleep = (ms: number, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    });

  /** CI が終わるまで待つ。上限時間・中断あり。終わらなければ、そのときの状態を返す */
  async function waitForChecks(
    root: string,
    number: number,
    signal: AbortSignal | undefined,
  ): Promise<ChecksResult | "aborted"> {
    const started = Date.now();
    for (;;) {
      // 中断は、CI の判定より先に見る(中断後に gh を呼ばない。待ちの間に CI が通っても進めない)
      if (signal?.aborted) return "aborted";
      const r = await gh(root, ["pr", "checks", String(number), "--json", "name,bucket"]);
      if (signal?.aborted) return "aborted";
      // チェックが無い(まだ登録されていない)と分かるときだけ none。取れないときは error で止める
      const result = judgeChecksResult(r);
      const { state } = result;
      if (state === "pass" || state === "fail" || state === "error") return result;
      const elapsed = Date.now() - started;
      if (state === "pending" && elapsed >= checkTimeoutMs) return result;
      if (state === "none" && elapsed >= noChecksGraceMs) return result;
      await sleep(pollMs, signal);
    }
  }

  pi.registerTool({
    name: PR_MERGE,
    label: "PR をマージ",
    description:
      "PR をマージする(merge commit。ブランチは消さない)。ユーザーがマージを依頼した実行でだけ使える。CI の完了を待ち(上限時間あり)、CI の失敗・実行中・状態を取得できない、計画の検証・レビューの未達・未着手と進行中の項目があれば止める(計画の最後に置いた merge: true のマージの項目は、in_progress にしてから呼ぶ。進行中で数えないのは merge: true の項目だけ。merge: true が無い計画では、最後の項目を in_progress にしていても数えない)。確認ダイアログで拒否されたら、その実行の中では、呼び直してもダイアログを出さずに止める。マージの前に、ユーザーに確認ダイアログを出し、許可されたときだけ行う(チャットでマージしてよいかを聞き返さない)。番号を省略すると、今のブランチの PR（detached HEAD では番号を指定する）。cwd が git のリポジトリでなくても、path で対象のリポジトリを指定するか、cwd の配下にリポジトリが 1 つだけあれば、そこでマージできる。",
    parameters: Type.Object({
      number: Type.Optional(
        Type.Number({ description: "PR の番号。省略すると、今のブランチの PR" }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            "対象のリポジトリ（ルートか、その内側のディレクトリ）。省略すると、cwd がリポジトリならそこ、そうでなければ cwd の配下（3 階層まで）から探す",
        }),
      ),
    }),
    // 依頼が無い実行では、ツール一覧に出さない(`syncActiveTools`)
    defaultActive: false,
    executionMode: "sequential",
    async execute(_id, params, signal, onUpdate, ctx) {
      // 実行時にも、依頼の有無を確かめる(ツール一覧の出し入れだけに頼らない)
      if (!rt.mergeRequested) {
        return fail(
          "ユーザーの直近の依頼に「マージ」「merge」が含まれていないため、マージしません。PR の URL を報告して止めてください。マージを望む場合は、ユーザーが依頼し直します。",
        );
      }
      // 同じ実行の中で一度拒否されたら、ダイアログを繰り返し出さない
      if (rt.mergeDeclined) {
        return fail(
          `この依頼ではユーザーがマージを拒否しました。マージしません(ダイアログも出しません)。${DEFER_GUIDE("ユーザーがマージを拒否した")}マージを望む場合は、ユーザーが改めて依頼します。`,
        );
      }
      if (!ctx.hasUI) {
        return fail(
          "確認用の画面(UI)がないため、マージできません。ユーザーに実行を依頼してください。",
        );
      }
      const choice = await resolveTarget(ctx.cwd, params.path);
      if (!choice.root) return fail(choice.reason ?? "git のリポジトリの外です。");
      const root = choice.root;
      const current = await out(root, ["branch", "--show-current"]);

      if (params.number !== undefined && (!Number.isInteger(params.number) || params.number < 1)) {
        return fail("PR の番号(number)は 1 以上の整数で指定してください。");
      }
      let number = params.number;
      if (!number) {
        if (!current) {
          return fail("ブランチ上にいません(detached HEAD)。PR の番号(number)を指定してください。");
        }
        const r = await gh(root, [
          "pr",
          "list",
          "--head",
          current,
          "--state",
          "open",
          "--json",
          "number",
          "--limit",
          "1",
        ]);
        if (r.code !== 0) {
          return fail(`open な PR を取得できませんでした: ${r.stderr.trim().slice(0, 500)}`);
        }
        try {
          number = (JSON.parse(r.stdout || "[]") as { number: number }[])[0]?.number;
        } catch {
          number = undefined;
        }
      }
      if (!number)
        return fail("PR が見つかりません。先に harness_pr_create で PR を作ってください。");

      const viewed = await gh(root, [
        "pr",
        "view",
        String(number),
        "--json",
        "number,url,title,state,headRefName,headRefOid",
      ]);
      let info: {
        number: number;
        url: string;
        title: string;
        state: string;
        headRefName: string;
        headRefOid: string;
      };
      try {
        info = JSON.parse(viewed.stdout);
      } catch {
        return fail(`PR #${number} を取得できませんでした: ${viewed.stderr.trim().slice(0, 300)}`);
      }
      if (info.state !== "OPEN")
        return fail(`PR #${number} は open ではありません(${info.state})。`);

      onUpdate?.({
        content: [{ type: "text", text: `#${number} の CI を待っています…` }],
        details: undefined,
      });
      const waited = await waitForChecks(root, number, signal);
      if (waited === "aborted") return fail("中断されたため、マージしません。");
      const checks = waited.state;

      // 計画の検証・指紋は cwd のリポジトリを基準にしたものなので、対象が別のリポジトリなら
      // 意味を持たない(計画が無いのと同じ「注意」だけにする)
      const cwdRepo = await toplevel(ctx.cwd);
      const same = cwdRepo !== null && cwdRepo === root;
      const planApplies = rt.plan?.confirmed === true && same && info.headRefName === current;
      const gateFingerprint = planApplies ? await flow.fingerprint(ctx) : "";
      const gateHeadDiffers =
        planApplies && (await out(root, ["rev-parse", "HEAD"])) !== info.headRefOid;
      const gatePlan = {
        plan: rt.plan,
        planApplies,
        fingerprint: gateFingerprint,
        headDiffers: gateHeadDiffers,
      };
      const gate = mergeGate({
        isSubagent: rt.isSubagent,
        hasUI: ctx.hasUI,
        checks,
        ...(waited.detail ? { checksDetail: waited.detail } : {}),
        ...gatePlan,
      });
      if (gate.blockers.length > 0) {
        // 計画由来の blocker（検証・レビュー・未着手/進行中の項目）があるときだけ、
        // /plan clear の案内を付ける。CI の失敗・取得不能だけのときは計画を捨てても解消しない
        const planBlockers = mergeGate({
          isSubagent: false,
          hasUI: true,
          checks: "pass",
          ...gatePlan,
        }).blockers;
        const planClearGuide =
          planBlockers.length > 0
            ? "\n\n計画の検証が失敗している・独立レビューが未承認のときは、ユーザーが /plan clear してから改めて依頼するか、GitHub で直接マージします。"
            : "";
        return fail(
          `マージしません:\n${gate.blockers.map((r) => `- ${r}`).join("\n")}\n\nこの実行の中で解消できない理由なら、${DEFER_GUIDE("上の止めた理由")}${planClearGuide}`,
        );
      }

      const notes = gate.warnings.length
        ? `\n\n注意:\n${gate.warnings.map((w) => `- ${w}`).join("\n")}`
        : "";
      const allowed = await ctx.ui.confirm(
        "PR のマージの確認",
        `#${info.number} ${info.title}\n${info.url}\n\nCI: ${checksLabel[checks]}${notes}\n\nmerge commit でマージします(ブランチは削除しません)。許可しますか？`,
      );
      if (!allowed) {
        rt.mergeDeclined = true;
        return fail(
          `ユーザーがマージを許可しませんでした。マージしません。この依頼の中では、もう一度呼んでもマージしません。${DEFER_GUIDE("ユーザーがマージを拒否した")}`,
        );
      }

      const merged = await gh(root, ["pr", "merge", String(number), "--merge"], 120_000);
      if (merged.code !== 0) {
        return fail(`マージできませんでした: ${merged.stderr.trim().slice(0, 500)}`);
      }
      if (rt.plan) {
        const previous = rt.plan.prs.find((p) => p.url === info.url);
        flow.save(
          recordPr(rt.plan, {
            ...previous,
            number: info.number,
            url: info.url,
            title: info.title,
            merged: true,
          }),
          ctx,
        );
      }
      return ok(
        `#${info.number} をマージしました(merge commit)。ブランチは削除していません(リモートのマージ済みブランチは GitHub Actions が消します)。`,
      );
    },
  });
}
