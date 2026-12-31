import { existsSync } from "node:fs";
import path from "node:path";
import type { Invocation, Word } from "../lib/shell.ts";
import type { GuardInput } from "../lib/types.ts";
import { ALLOW, block, blockWithHandoff, combine, type Verdict } from "../lib/verdict.ts";

const READ_ONLY_GIT_SUBS = new Set([
  "log",
  "show",
  "diff",
  "status",
  "rev-parse",
  "merge-base",
  "blame",
  "grep",
  "ls-files",
  "show-ref",
  "describe",
  "shortlog",
  "reflog",
  "cat-file",
  "ls-tree",
  "rev-list",
  "for-each-ref",
  "show-branch",
  "name-rev",
  "check-ignore",
  "check-attr",
]);
export const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);

const REMOTE_READ_ONLY_ACTIONS = new Set(["show", "get-url"]);
const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--get-color",
  "--get-colorbool",
  "--list",
]);
const CONFIG_WRITE_FLAGS = new Set([
  "--add",
  "--unset",
  "--unset-all",
  "--replace-all",
  "--rename-section",
  "--remove-section",
  "--edit",
]);
const CONFIG_VALUE_FLAGS = new Set(["--file", "--blob", "--type", "--default", "--comment"]);

/** `git config` の引数が読み取りだけか（値付きオプションの値は位置引数に数えない） */
function gitConfigReadOnly(args: string[]): boolean {
  let explicitRead = false;
  let write = false;
  const positionals: string[] = [];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (endOfOptions) {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      endOfOptions = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq >= 0 ? a.slice(0, eq) : a;
      if (CONFIG_WRITE_FLAGS.has(key)) write = true;
      if (CONFIG_READ_FLAGS.has(key)) explicitRead = true;
      if (CONFIG_VALUE_FLAGS.has(key) && eq < 0) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let j = 0; j < letters.length; j++) {
        const ch = letters[j];
        if (ch === "l") explicitRead = true;
        else if (ch === "e") write = true;
        else if (ch === "f") {
          if (j === letters.length - 1) i++;
          break;
        }
      }
      continue;
    }
    positionals.push(a);
  }
  if (write) return false;
  if (explicitRead) return true;
  return positionals.length <= 1;
}

/** `git remote` の引数が読み取りだけか（位置引数なしの一覧か show / get-url だけ） */
function gitRemoteReadOnly(args: string[]): boolean {
  const positionals: string[] = [];
  for (const a of args) {
    if (a === "--") continue;
    if (a.startsWith("-")) continue;
    positionals.push(a);
  }
  if (positionals.length === 0) return true;
  return REMOTE_READ_ONLY_ACTIONS.has(positionals[0] as string);
}

function gitSubcommandReadOnly(sub: string, args: string[]): boolean {
  if (sub === "remote") return gitRemoteReadOnly(args);
  if (sub === "config") return gitConfigReadOnly(args);
  if (!READ_ONLY_GIT_SUBS.has(sub)) return false;
  // `--output` / `--output=<path>` はファイルに書き出すので読み取り専用にしない
  if (args.some((a) => a === "--output" || a.startsWith("--output="))) return false;
  return true;
}

export interface GitCall {
  sub: string;
  args: string[];
  /** サブコマンドより後ろの語に、変数やコマンド置換で組み立てたものがある */
  dynamic: boolean;
  /** `-C <dir>` の値（指定順。変数で決まるものは含まない） */
  dirs: string[];
  /** `-C` などの前置オプションの値が変数やコマンド置換で決まる */
  dynamicDir: boolean;
}

/** git の前置オプション（-C、-c など）を読み飛ばし、サブコマンドの位置と -C の値を返す */
function parseGitGlobal(words: Word[]): {
  subIndex: number;
  dirs: string[];
  dynamicDir: boolean;
} {
  let i = 0;
  const dirs: string[] = [];
  let dynamicDir = false;
  const recordDir = (w: Word | undefined) => {
    if (!w) return;
    if (w.dynamic) dynamicDir = true;
    else dirs.push(w.value);
  };
  while (i < words.length) {
    const w = words[i] as Word;
    const v = w.value;
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const key = eq >= 0 ? v.slice(0, eq) : v;
      if (GIT_GLOBAL_WITH_VALUE.has(key) && eq < 0) i += 2;
      else i++;
      continue;
    }
    if (GIT_GLOBAL_WITH_VALUE.has(v)) {
      if (v === "-C") recordDir(words[i + 1]);
      i += 2;
      continue;
    }
    if ((v.startsWith("-C") || v.startsWith("-c")) && v.length > 2) {
      if (v.startsWith("-C")) recordDir({ ...w, value: v.slice(2) });
      i++;
      continue;
    }
    if (v.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  return { subIndex: i, dirs, dynamicDir };
}

/** git の引数が、読み取り専用のサブコマンドだけか（前置オプションとその値を読み飛ばして判定） */
export function gitReadOnlySubcommand(args: Word[]): boolean {
  const { subIndex } = parseGitGlobal(args);
  const sub = args[subIndex];
  if (!sub) return false;
  return gitSubcommandReadOnly(
    sub.value,
    args.slice(subIndex + 1).map((w) => w.value),
  );
}

/** `git` の前置オプション（-C、-c など）を読み飛ばして、サブコマンドと残りの引数を返す */
export function gitSubcommand(inv: Invocation): GitCall | null {
  const words = inv.args;
  const { subIndex, dirs, dynamicDir } = parseGitGlobal(words);
  const sub = words[subIndex];
  if (!sub) return null;
  const rest = words.slice(subIndex + 1);
  return {
    sub: sub.value,
    args: rest.map((w) => w.value),
    dynamic: rest.some((w) => w.dynamic) || sub.dynamic,
    dirs,
    dynamicDir,
  };
}

/**
 * checkout / switch の切替先ブランチ名。検出できない形は null。
 * `git checkout <名前>` はファイル指定と区別できないため対象外（新規作成の -b / -B と `git switch <名前>` だけ）
 */
export function switchTarget(call: GitCall): string | null {
  const { sub, args } = call;
  if (call.dynamic) return null;
  if (sub !== "checkout" && sub !== "switch") return null;
  const create = sub === "checkout" ? ["-b", "-B"] : ["-c", "-C", "--create", "--force-create"];
  const i = args.findIndex((a) => create.includes(a));
  if (i >= 0) {
    const next = args[i + 1];
    return next && !next.startsWith("-") ? next : null;
  }
  const only = args[0];
  if (sub === "switch" && args.length === 1 && only !== undefined && !only.startsWith("-"))
    return only;
  return null;
}

const FORCE_FLAGS = new Set(["-f", "--force", "--force-with-lease", "--force-if-includes"]);
/** push の値を取るオプション（次の語を読み飛ばす） */
const PUSH_WITH_VALUE = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function stripRef(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^\+/, "");
}

function isDefault(name: string, input: GuardInput): boolean {
  return input.git.defaultBranches.has(name);
}

const SUBAGENT_DENIED_GIT = new Set([
  "commit",
  "push",
  "merge",
  "switch",
  "checkout",
  "pull",
  "cherry-pick",
  "rebase",
  "revert",
  "am",
  "tag",
]);

const subagentReason = (what: string) =>
  `${what} はサブエージェントからは実行できません。変更は親（メインセッション）に任せ、変更したファイルと検証結果を報告してください。`;

function checkPush(args: string[], dynamic: boolean, input: GuardInput): Verdict {
  const flags: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a.startsWith("-") && a !== "-") {
      flags.push(a);
      if (PUSH_WITH_VALUE.has(a)) i++;
    } else {
      positional.push(a);
    }
  }
  const refspecs = positional.slice(1); // 最初の引数はリモート名
  // `-fu` のような短いオプションの結合も見る
  const shortHas = (letter: string) =>
    flags.some((f) => /^-[A-Za-z]+$/.test(f) && f.includes(letter));

  if (
    flags.some(
      (f) =>
        FORCE_FLAGS.has(f) ||
        f.startsWith("--force-with-lease=") ||
        f.startsWith("--force-if-includes="),
    ) ||
    shortHas("f") ||
    refspecs.some((r) => r.startsWith("+"))
  ) {
    return block("force push は禁止です。履歴を書き換えず、新しいコミットを追加してください。");
  }
  if (flags.includes("--no-verify")) {
    return block("`--no-verify` は禁止です。フックが失敗する原因を直してください。");
  }
  if (flags.some((f) => f === "--mirror" || f === "--all" || f === "--prune")) {
    return block(
      "`--mirror` / `--all` / `--prune` は、既定ブランチやほかのブランチを壊しうる（リモートブランチの削除も含む）ため禁止です。ブランチ名を指定してください。",
    );
  }
  if (dynamic) {
    return block(
      "push のブランチ名を変数やコマンド置換で組み立てないでください。具体的なブランチ名を書いてください。",
    );
  }
  // リモートブランチの削除は、マージ済みかどうかにかかわらず常に拒否する（決定 003）。
  // マージ済みブランチの削除は GitHub のワークフローが行う
  const deleting =
    flags.includes("--delete") || shortHas("d") || refspecs.some((r) => r.startsWith(":"));
  if (deleting) {
    return block(
      "push によるリモートブランチの削除（--delete / -d / :ref）は禁止です。マージ済みのブランチは GitHub のワークフローが削除します。",
    );
  }
  const targets: string[] = [];
  const current = input.git.currentBranch;
  // リポジトリの外では現在のブランチが無い。git 自身が失敗するので、ここでは止めない
  const unknownCurrent = !input.git.inRepo;
  if (refspecs.length === 0) {
    if (current) targets.push(current);
    else if (!unknownCurrent) {
      return block(
        "現在のブランチを判定できないため、push を許可できません。ブランチ名を明示してください。",
      );
    }
  }
  for (const spec of refspecs) {
    const dst = spec.includes(":") ? (spec.split(":")[1] as string) : spec;
    if (dst === "HEAD" || dst === "") {
      if (current) targets.push(stripRef(current));
      else if (!unknownCurrent) {
        return block("push 先のブランチを判定できません。ブランチ名を明示してください。");
      }
      continue;
    }
    targets.push(stripRef(dst));
  }
  const hitDefault = targets.find((t) => isDefault(t, input));
  if (hitDefault) {
    return block(
      `既定ブランチ（${hitDefault}）への直接の push は禁止です。作業ブランチへ push し、PR 経由で取り込んでください。`,
    );
  }
  return ALLOW;
}

function checkCommit(args: string[], input: GuardInput): Verdict {
  // `-n` は commit では --no-verify。`-nm` のような結合も見る（値は別の語なので、英字だけの語に限る）
  if (args.includes("--no-verify") || args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) {
    return block("`--no-verify` は禁止です。フックが失敗する原因を直してください。");
  }
  const branch = input.git.currentBranch;
  if (input.git.inRepo && branch && isDefault(branch, input)) {
    return block(
      `既定ブランチ（${branch}）への直接の commit は禁止です。先に作業ブランチを作成してください: git switch -c <ブランチ名>`,
    );
  }
  if (args.includes("--amend")) {
    return blockWithHandoff("`git commit --amend` は履歴を書き換えるため実行できません。");
  }
  return ALLOW;
}

/** `git checkout` の位置引数（`-b` / `-B` / `--orphan` のブランチ名は除く） */
function checkoutPositionals(args: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === "-b" || a === "-B" || a === "--orphan" || a === "--conflict") {
      i++;
      continue;
    }
    if (a.startsWith("--orphan=") || a.startsWith("--conflict=")) continue;
    if (/^-[bB]./.test(a)) continue;
    if (a.startsWith("-") && a !== "-") continue;
    if (a !== "") result.push(a);
  }
  return result;
}

/** 作業ツリーや履歴を壊す操作（移植元では許可制だったもの。決定 005 で拒否にした） */
function destructiveGit(sub: string, args: string[], input: GuardInput): Verdict {
  const has = (...f: string[]) => f.some((x) => args.includes(x));
  // `-df` のような短いオプションの結合
  const shortHas = (letter: string) =>
    args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
  const deny = (what: string) => blockWithHandoff(`${what}は実行できません。`);
  switch (sub) {
    case "reset":
      return has("--hard", "--merge", "--keep")
        ? deny("`git reset --hard` は作業ツリーの変更を破棄するため、")
        : ALLOW;
    case "clean":
      return has("-n", "--dry-run") || shortHas("n")
        ? ALLOW
        : deny("`git clean` は追跡されていないファイルを削除するため、");
    case "checkout": {
      const existingPath = checkoutPositionals(args).some((arg) => {
        const resolved = input.fs.resolve(path.resolve(input.env.cwd, arg));
        return existsSync(resolved);
      });
      const discards = has("--", ".", "-f", "--force") || shortHas("f") || existingPath;
      return discards ? deny("`git checkout` による変更の破棄は、") : ALLOW;
    }
    case "restore": {
      const staged = has("--staged") || shortHas("S");
      const worktree = has("--worktree") || shortHas("W");
      return staged && !worktree ? ALLOW : deny("`git restore` は作業ツリーの変更を破棄するため、");
    }
    case "switch":
      return has("-f", "--force", "--discard-changes") || shortHas("f")
        ? deny("`git switch --discard-changes` は変更を破棄するため、")
        : ALLOW;
    case "branch":
      // `-D`、`-d` と `-f` / `--force` の組み合わせ（`--delete --force`・`-df` などの結合も）
      return has("-D") ||
        shortHas("D") ||
        ((has("-d", "--delete") || shortHas("d")) && (has("-f", "--force") || shortHas("f")))
        ? deny("`git branch -D` は未マージのブランチを削除するため、")
        : ALLOW;
    case "stash":
      return args[0] === "drop" || args[0] === "clear"
        ? deny("`git stash drop` / `clear` は退避した変更を失うため、")
        : ALLOW;
    case "rebase":
      return deny("`git rebase` は履歴を書き換えるため、");
    case "filter-branch":
    case "filter-repo":
      return deny("履歴を書き換える操作は、");
    case "reflog":
      return args[0] === "expire" || args[0] === "delete"
        ? deny("reflog を削除する操作は、")
        : ALLOW;
    case "gc":
      return args.some((a) => a.startsWith("--prune"))
        ? deny("`git gc --prune` は到達不能なオブジェクトを削除するため、")
        : ALLOW;
    case "update-ref":
      return has("-d", "--delete") ? deny("参照を削除する操作は、") : ALLOW;
    case "tag":
      return has("-d", "--delete") ? deny("タグを削除する操作は、") : ALLOW;
    default:
      return ALLOW;
  }
}

function checkWorktree(args: string[], dynamic: boolean): Verdict {
  const action = args[0];
  if (action === "prune") {
    return blockWithHandoff(
      "`git worktree prune` は worktree の記録を削除するため実行できません。",
    );
  }
  if (action !== "remove") return ALLOW;
  if (args.includes("--force") || args.includes("-f")) {
    return block(
      "`git worktree remove --force` は禁止です。未保存の成果物がある場合は、削除せずに、理由とパスを報告してください。",
    );
  }
  const target = args.slice(1).find((a) => !a.startsWith("-"));
  if (!target || dynamic || !target.startsWith("/")) {
    return block(
      "`git worktree remove` は、メインのチェックアウトから、絶対パスを直接指定してください。",
    );
  }
  return ALLOW;
}

/** 呼び出し側（index.ts）が git の状態を取る必要があるサブコマンド */
export const GIT_STATE_SUBS = new Set(["commit", "push", "merge", "revert", "cherry-pick", "am"]);

export function checkGit(inv: Invocation, input: GuardInput): Verdict {
  const parsed = gitSubcommand(inv);
  if (!parsed) return ALLOW;
  return checkGitCall(parsed, input);
}

export function checkGitCall(call: GitCall, input: GuardInput): Verdict {
  const { sub, args, dynamic } = call;
  if (call.dynamicDir) {
    return block(
      "git の `-C` に指定するリポジトリのパスを、変数やコマンド置換で組み立てないでください。具体的なパスを書いてください。",
    );
  }

  if (input.env.isSubagent && SUBAGENT_DENIED_GIT.has(sub)) {
    return block(subagentReason(`\`git ${sub}\``));
  }

  const verdicts: Verdict[] = [];
  switch (sub) {
    case "commit":
      verdicts.push(checkCommit(args, input));
      break;
    case "push":
      verdicts.push(checkPush(args, dynamic, input));
      break;
    case "merge": {
      const branch = input.git.currentBranch;
      const abortOrQuit = args.includes("--abort") || args.includes("--quit");
      if (branch && isDefault(branch, input) && !abortOrQuit) {
        verdicts.push(
          block(
            "既定ブランチ上での直接の merge は禁止です。作業ブランチで PR を作り、PR 経由で取り込んでください。",
          ),
        );
      }
      break;
    }
    case "revert":
    case "cherry-pick":
    case "am": {
      // `--abort` / `--quit` は状態を戻す・中止するだけでコミットを作らないため許可する
      const aborting = args.includes("--abort") || args.includes("--quit");
      const branch = input.git.currentBranch;
      if (!aborting && input.git.inRepo && branch && isDefault(branch, input)) {
        verdicts.push(
          block(
            `既定ブランチ（${branch}）上では直接の ${sub} は禁止です。作業ブランチを作成してください: git switch -c <ブランチ名>`,
          ),
        );
      }
      break;
    }
    case "worktree":
      if (input.env.isSubagent) verdicts.push(block(subagentReason("`git worktree`")));
      else verdicts.push(checkWorktree(args, dynamic));
      break;
    default:
      break;
  }
  verdicts.push(destructiveGit(sub, args, input));
  return combine(verdicts);
}

const PR_WRITE = new Set([
  "create",
  // `gh pr new` は `create` の別名
  "new",
  "edit",
  "merge",
  "ready",
  "close",
  "reopen",
  "review",
  "comment",
  "lock",
  "unlock",
  "update-branch",
]);
const GH_BLOCKED_GROUPS = new Set(["secret", "variable", "ruleset", "ssh-key", "gpg-key", "auth"]);
const GH_READ_ONLY_ACTIONS = new Set(["list", "status", "view", "check"]);

const MERGE_BLOCK =
  "bash からの PR のマージ（`gh pr merge`・`gh api` でのマージ）は、依頼の有無にかかわらず禁止です。ユーザーが「マージ」を依頼した実行では、専用ツール `harness_pr_merge` が使えます（確認ダイアログが出ます）。依頼が無いときは、マージせず PR の URL を報告してください。";
const PR_WRITE_BLOCK =
  "bash からの PR の作成・更新（`gh pr create`（別名 `gh pr new`）/ `gh pr edit`・`gh api` での PR の書き込み）は禁止です。コミットを済ませたうえで、専用ツール `harness_pr_create` を使ってください（push も行い、既にある PR は更新します）。";

/** `gh api` のパスが PR の作成・更新（`…/pulls`・`…/pulls/<番号>`）か */
const isPullsPath = (w: string) => /(^|\/)pulls(\/\d+)?\/?(\?.*)?$/.test(w);

const GH_GLOBAL_WITH_VALUE = new Set(["-R", "--repo", "--hostname"]);

/** `--method=GET` や `-XGET` のように、メソッドが結合したオプションの値 */
function attachedMethod(word: string): string | undefined {
  if (word.startsWith("--method=")) return word.slice("--method=".length);
  if (word.startsWith("-X") && word.length > 2) return word.slice(2).replace(/^=/, "");
  return undefined;
}

export function checkGh(inv: Invocation, input: GuardInput): Verdict {
  const words = inv.args.map((w) => w.value);
  // `-R` / `--repo` / `--hostname` の値（別の語）を、グループやアクションと取り違えない
  const positionals: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? "";
    if (GH_GLOBAL_WITH_VALUE.has(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    positionals.push(w);
  }
  const group = positionals[0];
  if (!group) return ALLOW;
  const action = positionals[1];

  if (input.env.isSubagent && group === "pr" && action && PR_WRITE.has(action)) {
    return block(subagentReason(`\`gh pr ${action}\``));
  }
  // マージは常に拒否し、専用ツールへ誘導する（依頼の判定と確認ダイアログは harness_pr_merge。決定 003）
  if (group === "pr" && action === "merge") return block(MERGE_BLOCK);
  if (group === "pr" && (action === "create" || action === "new" || action === "edit"))
    return block(PR_WRITE_BLOCK);
  if (group === "pr") return ALLOW;
  if (group === "api") {
    if (words.some((w) => /\/pulls\/\d+\/merge/.test(w))) return block(MERGE_BLOCK);
    // `-f` / `-F` / `--field` / `--raw-field` の値（`-fquery=…`・`--field=…` の結合形も含む）
    const fields: Word[] = [];
    for (let i = 0; i < inv.args.length; i++) {
      const w = inv.args[i] as Word;
      const v = w.value;
      if (v === "-f" || v === "-F" || v === "--field" || v === "--raw-field") {
        const next = inv.args[i + 1];
        if (next) fields.push(next);
        i++;
        continue;
      }
      if (v.startsWith("--field=")) {
        fields.push({ ...w, value: v.slice("--field=".length) });
        continue;
      }
      if (v.startsWith("--raw-field=")) {
        fields.push({ ...w, value: v.slice("--raw-field=".length) });
        continue;
      }
      if ((v.startsWith("-f") || v.startsWith("-F")) && v.length > 2) {
        fields.push({ ...w, value: v.slice(2) });
      }
    }
    // メソッドが GET と明示されていれば、`-f` / `-F`（GET ではクエリ）があっても読み取り
    const explicitGet =
      words.some(
        (w, i) => (w === "-X" || w === "--method") && (words[i + 1] ?? "").toUpperCase() === "GET",
      ) || words.some((w) => attachedMethod(w)?.toUpperCase() === "GET");
    if (explicitGet) return ALLOW;
    // GraphQL は `-f query=…` で POST する。本文に mutation があるときだけ拒否する
    if (words.includes("graphql")) {
      const queryFields = fields.filter((f) => f.value.startsWith("query="));
      // `@ファイル` や変数・コマンド置換で渡された本文は、中身を見られないので拒否する
      const opaque =
        fields.some((f) => f.dynamic) || queryFields.some((f) => f.value.startsWith("query=@"));
      if (opaque) {
        return block(
          "`gh api graphql` のクエリを、ファイル（`@…`）・変数・コマンド置換で渡すと中身を確かめられないため止めました。読み取りのクエリなら `-f query='…'` に直接書いてください（mutation は禁止です）。",
        );
      }
      if (
        words.some((w) => w === "--input" || w.startsWith("--input=")) ||
        queryFields.some((f) => /mutation/i.test(f.value))
      ) {
        return block(
          "`gh api graphql` の mutation（書き込み）や、`--input` で中身を確認できない入力を渡す GraphQL は禁止です。PR の作成・更新は `harness_pr_create`、マージは（依頼されたときだけ）`harness_pr_merge` を使ってください。",
        );
      }
      return ALLOW;
    }
    const mutating =
      words.some(
        (w, i) => (w === "-X" || w === "--method") && (words[i + 1] ?? "").toUpperCase() !== "GET",
      ) ||
      words.some((w) => {
        const m = attachedMethod(w);
        return m !== undefined && m.toUpperCase() !== "GET";
      }) ||
      fields.length > 0 ||
      words.some(
        (w) =>
          w === "-f" ||
          w === "-F" ||
          w === "--field" ||
          w === "--raw-field" ||
          w === "--input" ||
          w.startsWith("--input=") ||
          w.startsWith("--field=") ||
          w.startsWith("--raw-field=") ||
          /^-[fF]./.test(w),
      );
    if (mutating) {
      if (words.some(isPullsPath)) return block(PR_WRITE_BLOCK);
      return block(
        "`gh api` による書き込み（POST・PUT・PATCH・DELETE）は禁止です。PR の作成・更新は `harness_pr_create` を使ってください。",
      );
    }
    return ALLOW;
  }
  if (GH_BLOCKED_GROUPS.has(group)) {
    if (action && GH_READ_ONLY_ACTIONS.has(action)) return ALLOW;
    return block(`\`gh ${group}\` はリポジトリや認証の設定を変えるため禁止です。`);
  }
  if (
    group === "repo" &&
    action &&
    ["create", "delete", "archive", "rename", "edit", "transfer"].includes(action)
  ) {
    return block(`\`gh repo ${action}\` は禁止です。`);
  }
  if (group === "release" && action && ["create", "delete", "edit", "upload"].includes(action)) {
    return block(`\`gh release ${action}\` は禁止です。`);
  }
  return ALLOW;
}
