import path from "node:path";
import { invocations, parseShell, type Word } from "../lib/shell.ts";
import type { GitProbe, GuardInput } from "../lib/types.ts";
import { ALLOW, block, combine, type Verdict } from "../lib/verdict.ts";
import { checkFs } from "./fs.ts";
import { checkGh, checkGitCall, GIT_STATE_SUBS, gitSubcommand, switchTarget } from "./git.ts";
import {
  checkInstall,
  checkInstallAll,
  checkProtectedBash,
  checkProtectedWrite,
} from "./install.ts";
import {
  isInsideOrEqual,
  isStrictlyInside,
  nearestExistingDir,
  normalizeToolPath,
  resolveDir,
} from "./paths.ts";
import {
  checkEnvDump,
  checkSecretDirectory,
  checkSecretGlob,
  checkSecretsBash,
  checkSecretToolPath,
} from "./secrets.ts";

/**
 * `cd` のオプション（`-L` / `-P` / `-e` とその結合形、`--`）を読み飛ばして、ディレクトリ引数を返す。
 * `cd -` や不明なオプション、オプションだけの場合は null（cwd を変えない）
 */
function cdDirectory(args: Word[], home: string): Word | null {
  const homeWord: Word = { value: home, dynamic: false, glob: false };
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as Word;
    const v = w.value;
    if (v === "--") return args[i + 1] ?? homeWord;
    if (v === "-") return null;
    if (v.startsWith("-")) {
      if (/^-[LPe]+$/.test(v)) continue;
      return null;
    }
    return w;
  }
  // 引数なしの cd はホームディレクトリへ移動する
  return homeWord;
}

/** `pushd` のディレクトリ引数。オプションや引数なしなど、追跡できない形は undefined */
function pushdDirectory(args: Word[]): Word | undefined {
  const endOfOptions = args[0]?.value === "--";
  const rest = endOfOptions ? args.slice(1) : args;
  if (rest.length !== 1) return undefined;
  const w = rest[0] as Word;
  if (!endOfOptions && (w.value.startsWith("-") || w.value.startsWith("+"))) return undefined;
  return w;
}

/** 追跡中の作業ディレクトリと、`pushd` のディレクトリスタック */
interface CwdState {
  cwd: string;
  stack: string[];
}

const UNTRACKABLE_CWD =
  "作業ディレクトリを追えない cd/pushd/popd の後は、コマンドを分けて実行してください。相対パスを安全に判定できないため、この後のコマンドは実行しません。";

/**
 * bash ツールのコマンドを、すべてのガードで検査する。
 *
 * git の状態（現在のブランチなど）は `probe` で、コマンド中の `cd` と `git -C` を追った作業ディレクトリごとに
 * 必要になったときだけ取得する。同じコマンド内の `git checkout -b` / `git switch -c` / `git switch <名前>`
 * のあとは、切替後のブランチで判定する。
 */
export async function evaluateBash(
  command: string,
  input: GuardInput,
  probe: GitProbe = async () => input.git,
): Promise<Verdict> {
  const parsed = parseShell(command);
  if (!parsed.ok) {
    return block(
      "コマンドの構文を解析できませんでした（クォートの閉じ忘れなど）。安全のため実行しません。単純なコマンドに分けて、書き直してください。",
    );
  }
  if (parsed.opaque) {
    return block(
      "`eval` や、変数で組み立てた `sh -c` は、中身を判定できないため禁止です。実行したいコマンドを直接書いてください。",
    );
  }
  const invs = invocations(parsed);
  const verdicts: Verdict[] = [checkEnvDump(parsed), checkInstallAll(parsed, invs)];
  // このコマンド内の作業ディレクトリと、切り替えたブランチ（リポジトリのルートごと）。
  // コマンド置換（サブシェル）は置換ごとに別の cwd とスタックを持ち、外側の cwd は変えない
  const outer: CwdState = { cwd: input.env.cwd, stack: [] };
  const subshells = new Map<number, CwdState>();
  const switched = new Map<string, { branch: string; base: string }>();
  for (const inv of invs) {
    let state: CwdState;
    if (inv.subshellId !== undefined) {
      let sub = subshells.get(inv.subshellId);
      if (!sub) {
        const parent =
          inv.parentSubshellId !== undefined
            ? (subshells.get(inv.parentSubshellId) ?? outer)
            : outer;
        sub = { cwd: parent.cwd, stack: [...parent.stack] };
        subshells.set(inv.subshellId, sub);
      }
      state = sub;
    } else {
      state = outer;
    }
    const activeCwd = state.cwd;
    const sessionCwd = input.sessionCwd ?? input.env.cwd;
    let effectiveCwd = activeCwd;
    if (inv.cwdWord) {
      if (inv.cwdWord.dynamic) {
        verdicts.push(block(UNTRACKABLE_CWD));
        break;
      }
      effectiveCwd = resolveDir(activeCwd, inv.cwdWord.value, input.env.home);
    }
    const stepInput: GuardInput = {
      ...input,
      sessionCwd,
      env: { ...input.env, cwd: effectiveCwd },
    };
    let secretsInput: GuardInput = stepInput;
    if (inv.name === "cd") {
      if (inv.args.some((w) => w.value === "-")) {
        verdicts.push(block(UNTRACKABLE_CWD));
        break;
      }
      const target = cdDirectory(inv.args, input.env.home);
      if (target?.dynamic) {
        verdicts.push(block(UNTRACKABLE_CWD));
        break;
      }
      if (target) state.cwd = resolveDir(activeCwd, target.value, input.env.home);
    } else if (inv.name === "pushd") {
      const target = pushdDirectory(inv.args);
      if (!target || target.dynamic) {
        verdicts.push(block(UNTRACKABLE_CWD));
        break;
      }
      state.stack.push(state.cwd);
      state.cwd = resolveDir(state.cwd, target.value, input.env.home);
    } else if (inv.name === "popd") {
      if (inv.args.length > 0 || state.stack.length === 0) {
        verdicts.push(block(UNTRACKABLE_CWD));
        break;
      }
      state.cwd = state.stack.pop() as string;
    } else if (inv.name === "git") {
      const call = gitSubcommand(inv);
      if (call) {
        const gitCwd = call.dirs.reduce((c, d) => resolveDir(c, d, input.env.home), effectiveCwd);
        const target = switchTarget(call);
        if (target) {
          const state = await probe(gitCwd);
          switched.set(state.repoRoot ?? gitCwd, {
            branch: target,
            base: state.repoRoot ?? gitCwd,
          });
        }
        let gitInput: GuardInput = { ...stepInput, env: { ...stepInput.env, cwd: gitCwd } };
        if (GIT_STATE_SUBS.has(call.sub)) {
          const state = await probe(gitCwd);
          let branch: string | undefined;
          let matchedKey: string | undefined;
          for (const [key, entry] of switched) {
            // 現在の git の repoRoot が取れる場合は、キーと一致するときだけ適用する
            //（入れ子の別リポジトリに、親リポジトリの切替を漏らさない）
            if (state.repoRoot !== null && state.repoRoot !== key) continue;
            if (
              isInsideOrEqual(gitCwd, key) &&
              isInsideOrEqual(gitCwd, entry.base) &&
              (matchedKey === undefined || key.length >= matchedKey.length)
            ) {
              matchedKey = key;
              branch = entry.branch;
            }
          }
          gitInput = {
            ...gitInput,
            git: branch === undefined ? state : { ...state, currentBranch: branch },
          };
        }
        secretsInput = gitInput;
        verdicts.push(checkGitCall(call, gitInput));
      }
    } else if (inv.name === "gh") {
      verdicts.push(checkGh(inv, stepInput));
    }
    verdicts.push(
      checkFs(inv, stepInput),
      checkInstall(inv),
      checkSecretsBash(inv, secretsInput),
      checkProtectedBash(inv, stepInput),
    );
  }
  return combine(verdicts);
}

const WRITE_TOOLS = new Set(["write", "edit"]);
const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

function toolPath(toolInput: Record<string, unknown>): string | null {
  const p = toolInput.path ?? toolInput.file_path ?? toolInput.filePath;
  return typeof p === "string" ? normalizeToolPath(p) : null;
}

/**
 * read / write / edit / grep / find / ls ツールを検査する。対象外のツールは許可。
 * write / edit の既定ブランチ・`.git` の判定は、ツールの cwd ではなく、対象ファイルのあるディレクトリ
 * （無ければ存在する最も近い親）のリポジトリの状態（`probe`）で行う
 */
export async function evaluateFileTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  input: GuardInput,
  probe: GitProbe = async () => input.git,
): Promise<Verdict> {
  if (!PATH_TOOLS.has(toolName)) return ALLOW;
  const rawPath = toolPath(toolInput);
  const verdicts: Verdict[] = [];
  if (rawPath !== null) verdicts.push(checkSecretToolPath(rawPath, input));
  if (toolName === "grep") {
    if (typeof toolInput.glob === "string") verdicts.push(checkSecretGlob(toolInput.glob));
    const target = rawPath ?? ".";
    const abs = path.isAbsolute(target)
      ? path.normalize(target)
      : path.resolve(input.env.cwd, target.replace(/^~(?=\/|$)/, input.env.home));
    verdicts.push(checkSecretDirectory(input.fs.resolve(abs)));
  }
  if (rawPath === null) return combine(verdicts);
  if (WRITE_TOOLS.has(toolName)) {
    const abs = path.isAbsolute(rawPath)
      ? path.normalize(rawPath)
      : path.resolve(input.env.cwd, rawPath.replace(/^~(?=\/|$)/, input.env.home));
    const resolved = input.fs.resolve(abs);
    verdicts.push(checkProtectedWrite(abs, input));

    // `.git` の中では `git rev-parse` が失敗してリポジトリを判定できないので、
    // probe の結果に関係なく、`.git` というパス要素を含むパスを拒否する
    if (abs.split(path.sep).includes(".git") || resolved.split(path.sep).includes(".git")) {
      verdicts.push(
        block("`.git` の中(フック、設定、オブジェクト)は、ファイルツールで変更できません。"),
      );
    }
    const git = await probe(nearestExistingDir(abs));
    const root = git.repoRoot ? input.fs.resolve(git.repoRoot) : null;
    if (root && isInsideOrEqual(resolved, root)) {
      if (isStrictlyInside(resolved, path.join(root, ".git"))) {
        verdicts.push(
          block("`.git` の中(フック、設定、オブジェクト)は、ファイルツールで変更できません。"),
        );
      }
      const branch = git.currentBranch;
      if (git.inRepo && branch && git.defaultBranches.has(branch)) {
        verdicts.push(
          block(
            `既定ブランチ(${branch})上では、ファイルを変更できません。先に作業ブランチを作成してください: git switch -c <ブランチ名>`,
          ),
        );
      }
    }
  }
  return combine(verdicts);
}
