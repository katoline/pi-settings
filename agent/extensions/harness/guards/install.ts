import path from "node:path";
import type { Invocation, ParseResult, Word } from "../lib/shell.ts";
import type { GuardInput } from "../lib/types.ts";
import { ALLOW, block, blockWithHandoff, combine, type Verdict } from "../lib/verdict.ts";
import { DELETERS } from "./fs.ts";
import { isInsideOrEqual, wordToAbsolute } from "./paths.ts";

const ROOT_ESCALATION = new Set(["sudo", "doas", "su", "pkexec", "run0"]);
const SYSTEM_PACKAGE_MANAGERS = new Set([
  "apt",
  "apt-get",
  "aptitude",
  "snap",
  "flatpak",
  "dnf",
  "yum",
  "zypper",
  "pacman",
]);
const JS_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
interface JsCliSpec {
  shortValue: Set<string>;
  longValue: Set<string>;
}
const JS_CLI_SPECS: Record<string, JsCliSpec> = {
  npm: {
    shortValue: new Set(["-C", "-w"]),
    longValue: new Set([
      "--prefix",
      "--userconfig",
      "--registry",
      "--workspace",
      "--tag",
      "--location",
      "--loglevel",
    ]),
  },
  pnpm: {
    shortValue: new Set(["-C", "-F"]),
    longValue: new Set(["--dir", "--filter", "--registry"]),
  },
  yarn: {
    shortValue: new Set(),
    longValue: new Set(["--cwd", "--cache-folder", "--modules-folder", "--registry"]),
  },
  bun: {
    shortValue: new Set(),
    longValue: new Set(["--cwd", "--config", "--filter", "--env-file"]),
  },
};

/** JS のパッケージマネージャの、値を取るオプションを読み飛ばした最初の位置引数(verb)と global 指定 */
function parseJsCli(
  name: string,
  words: string[],
): { verb?: string; verbNext?: string; global: boolean } {
  const spec = JS_CLI_SPECS[name] as JsCliSpec;
  let verb: string | undefined;
  let verbNext: string | undefined;
  let global = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (w === "--") break;
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const key = eq >= 0 ? w.slice(0, eq) : w;
      const value = eq >= 0 ? w.slice(eq + 1) : undefined;
      if (key === "--global") global = true;
      if (key === "--location") {
        const location = value ?? (spec.longValue.has(key) ? words[i + 1] : undefined);
        if (location === "global") global = true;
      }
      if (eq >= 0) continue;
      if (spec.longValue.has(key)) i++;
      continue;
    }
    if (w.startsWith("-") && w.length > 1) {
      if (w === "-g") global = true;
      if (spec.shortValue.has(w)) {
        i++;
        continue;
      }
      // `-C./app` のように値がくっついている形は、次の語を読み飛ばさない
      if ([...spec.shortValue].some((s) => w.startsWith(s) && w.length > s.length)) continue;
      continue;
    }
    if (verb === undefined) verb = w;
    else if (verbNext === undefined) verbNext = w;
  }
  if (verb === "global") global = true;
  return { verb, verbNext, global };
}

const JS_INSTALL_VERBS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "un",
  "update",
  "upgrade",
  "link",
  "ln",
  "unlink",
]);
const NIX_PROFILE_VERBS = new Set([
  "install",
  "add",
  "remove",
  "upgrade",
  "rollback",
  "wipe-history",
]);

const permanent = (what: string) =>
  `${what} は、プロジェクトの外に恒久的な影響が出るため実行できません。`;

export function checkInstall(inv: Invocation): Verdict {
  const name = inv.name;
  const words = inv.args.map((w) => w.value);
  const has = (...f: string[]) => f.some((x) => words.includes(x));
  const firstVerb = words.find((w) => !w.startsWith("-"));

  if (ROOT_ESCALATION.has(name)) {
    return block(
      `\`${name}\` は実行できません。管理者権限が必要な場合は、実行してほしいコマンドをユーザーに示して、依頼してください。`,
    );
  }
  if (SYSTEM_PACKAGE_MANAGERS.has(name)) {
    const readOnly = [
      "list",
      "search",
      "show",
      "info",
      "policy",
      "depends",
      "rdepends",
      "download",
      "update",
    ].includes(firstVerb ?? "");
    return readOnly ? ALLOW : blockWithHandoff(permanent(`\`${name} ${firstVerb ?? ""}\``));
  }
  if (name === "dpkg") {
    return has("-i", "--install", "-r", "--remove", "-P", "--purge")
      ? blockWithHandoff(permanent("`dpkg`"))
      : ALLOW;
  }
  if (JS_MANAGERS.has(name)) {
    const { verb, verbNext, global } = parseJsCli(name, words);
    if (
      name === "yarn" &&
      verb === "global" &&
      (verbNext === "list" || verbNext === "dir" || verbNext === "bin")
    ) {
      return ALLOW;
    }
    if (global && (verb === "global" || JS_INSTALL_VERBS.has(verb ?? ""))) {
      return blockWithHandoff(permanent(`\`${name} ${verb} -g\`(グローバルへのインストール)`));
    }
    if (verb === "link" || verb === "ln") return blockWithHandoff(permanent(`\`${name} link\``));
    return ALLOW;
  }
  if (name === "corepack" && (firstVerb === "enable" || firstVerb === "install")) {
    return blockWithHandoff(permanent("`corepack enable`"));
  }
  if (name === "pip" || name === "pip3" || name === "python" || name === "python3") {
    const isPip = name.startsWith("pip") || (words[0] === "-m" && words[1] === "pip");
    if (isPip && has("install") && has("--user", "--break-system-packages")) {
      return blockWithHandoff(permanent("`pip install --user`"));
    }
    return ALLOW;
  }
  if (
    name === "pipx" &&
    firstVerb &&
    ["install", "inject", "upgrade", "upgrade-all", "uninstall"].includes(firstVerb)
  ) {
    return blockWithHandoff(permanent("`pipx install`"));
  }
  if (name === "uv") {
    if (firstVerb === "tool" && has("install", "upgrade", "uninstall"))
      return blockWithHandoff(permanent("`uv tool install`"));
    if (firstVerb === "pip" && has("--system", "--break-system-packages"))
      return blockWithHandoff(permanent("`uv pip install --system`"));
    return ALLOW;
  }
  if (["cargo", "go", "gem"].includes(name) && firstVerb === "install")
    return blockWithHandoff(permanent(`\`${name} install\``));
  if (
    name === "brew" &&
    firstVerb &&
    ["install", "upgrade", "uninstall", "reinstall", "tap", "untap"].includes(firstVerb)
  ) {
    return blockWithHandoff(permanent("`brew`"));
  }
  if (name === "brew" && firstVerb === "bundle") {
    // `brew bundle`（`install` を含む）は Brewfile の内容をインストールする。check・list・dump は読み取り
    // 値を取るオプション（`--file <path>`。brew bundle --help で確認）を読み飛ばす
    const after = words.slice(words.indexOf("bundle") + 1);
    const positional: string[] = [];
    for (let i = 0; i < after.length; i++) {
      const w = after[i] as string;
      if (w === "--file") i++;
      else if (!w.startsWith("-")) positional.push(w);
    }
    const sub = positional[0];
    if (!["check", "list", "dump"].includes(sub ?? "")) {
      return blockWithHandoff(permanent("`brew bundle`"));
    }
    return ALLOW;
  }
  if (name === "nix") {
    const profileIdx = words.indexOf("profile");
    if (profileIdx >= 0 && words.slice(profileIdx + 1).some((w) => NIX_PROFILE_VERBS.has(w))) {
      return blockWithHandoff(permanent("`nix profile`"));
    }
  }
  if (
    name === "nix-env" &&
    words.some(
      (w) =>
        /^-[A-Za-z]*[ieu]/.test(w) ||
        [
          "--install",
          "--uninstall",
          "--upgrade",
          "--set",
          "--rollback",
          "--switch-generation",
        ].includes(w),
    )
  ) {
    return blockWithHandoff(permanent("`nix-env`"));
  }
  if (
    name === "nix-channel" &&
    words.some((w) => ["--add", "--remove", "--update", "--rollback"].includes(w))
  ) {
    return blockWithHandoff(permanent("`nix-channel`"));
  }
  if (
    name === "home-manager" &&
    words.some((w) =>
      ["switch", "uninstall", "expire-generations", "remove-generations"].includes(w),
    )
  ) {
    return blockWithHandoff(
      "`home-manager switch` は、グローバル環境（home-manager）を変更するため実行できません。",
    );
  }
  if (name === "darwin-rebuild") {
    // 変更系（switch・activate・rollback・edit と、--rollback・--switch-generation）だけ拒否。build・check は許可
    const mutating = ["switch", "activate", "rollback", "edit"];
    const flags = ["--rollback", "--switch-generation"];
    if (words.some((w) => mutating.includes(w) || flags.includes(w))) {
      return blockWithHandoff(
        "`darwin-rebuild` はシステム全体（nix-darwin）を変更するため実行できません。",
      );
    }
    return ALLOW;
  }
  if (name === "nixos-rebuild")
    return blockWithHandoff("`nixos-rebuild` はシステム全体を変更するため実行できません。");
  return ALLOW;
}

const FETCH_COMMANDS = new Set(["curl", "wget", "fetch"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const STDIN_INTERPRETERS = new Set([
  ...SHELL_INTERPRETERS,
  "python",
  "python3",
  "node",
  "perl",
  "ruby",
]);
const CODE_FLAGS: Record<string, Set<string>> = {
  shell: new Set(["c"]),
  python: new Set(["c", "m"]),
  node: new Set(["e", "p", "c"]),
  perl: new Set(["e", "E", "c"]),
  ruby: new Set(["e", "c"]),
};

function codeFlagsFor(name: string): Set<string> {
  if (SHELL_INTERPRETERS.has(name)) return CODE_FLAGS.shell as Set<string>;
  if (name === "python" || name === "python3") return CODE_FLAGS.python as Set<string>;
  return (CODE_FLAGS[name] ?? CODE_FLAGS.ruby) as Set<string>;
}

/** インタプリタが標準入力のスクリプトを実行するか（`--version` やスクリプトファイル指定は除く） */
function interpreterRunsStdin(inv: Invocation): boolean {
  if (!STDIN_INTERPRETERS.has(inv.name)) return false;
  const codeFlags = codeFlagsFor(inv.name);
  const args = inv.args.map((w) => w.value);
  // `-c` / `-e` / `-m` などのコード実行フラグがあれば、`-s` や `-` より優先して標準入力実行とみなさない
  for (const a of args) {
    if (a === "--") break;
    if (a.startsWith("--")) {
      if (/^--(eval|print|module)(=|$)/.test(a)) return false;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const flags = a.slice(1);
      if ([...flags].some((f) => codeFlags.has(f))) return false;
    }
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      // `--` の後ろに位置引数があればスクリプトファイル
      return args.slice(i + 1).length === 0;
    }
    if (
      a === "--version" ||
      a === "--help" ||
      a === "-V" ||
      a === "-h" ||
      (inv.name === "node" && a === "-v")
    ) {
      return false;
    }
    if (a.startsWith("--")) {
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const flags = a.slice(1);
      // シェルの `-s`（`-es` のような結合を含む）は、後ろに位置引数があっても標準入力実行
      if (SHELL_INTERPRETERS.has(inv.name) && flags.includes("s")) return true;
      continue;
    }
    // `-` はどのインタプリタでも標準入力実行
    if (a === "-") return true;
    // 位置引数(スクリプトファイル)
    return false;
  }
  return true;
}

/** コマンド全体を見る検査(`curl ... | sh` のように、コマンドの組み合わせで判断するもの) */
export function checkInstallAll(parsed: ParseResult, invs: Invocation[]): Verdict {
  const groups = new Map<number, Invocation[]>();
  for (const inv of invs) {
    if (inv.pipelineId === undefined) continue;
    const group = groups.get(inv.pipelineId);
    if (group) group.push(inv);
    else groups.set(inv.pipelineId, [inv]);
  }
  const fetchPipedToInterpreter = [...groups.values()].some(
    (group) =>
      group.some((i) => FETCH_COMMANDS.has(i.name)) && group.some((i) => interpreterRunsStdin(i)),
  );
  if (fetchPipedToInterpreter) {
    return blockWithHandoff(
      "ネットワークから取得したスクリプトを、そのまま実行しようとしています(`curl ... | sh`)。内容を確認できないため実行できません。",
    );
  }
  if (parsed.opaque && invs.some((i) => ["apt", "apt-get", "snap", "sudo"].includes(i.name))) {
    return block("中身を判定できない形で、パッケージの導入や権限の昇格を行わないでください。");
  }
  return ALLOW;
}

const MUTATORS = new Set([
  "rm",
  "mv",
  "cp",
  "tee",
  "ln",
  "touch",
  "mkdir",
  "chmod",
  "chown",
  "install",
  "truncate",
  "dd",
  "rsync",
  "sed",
  "perl",
  "git",
  "npm",
]);

/**
 * 開発中に変更させない場所(グローバル環境、ハーネス自身と認証情報)への書き込み。
 * cwd がその場所の内側にあるとき(その場所自体を開発しているとき)は許す。
 */
export function checkProtectedWrite(abs: string, input: GuardInput): Verdict {
  const raw = path.resolve(abs);
  const resolved = input.fs.resolve(abs);
  const cwdRaw = path.resolve(input.sessionCwd ?? input.env.cwd);
  const cwdResolved = input.fs.resolve(input.sessionCwd ?? input.env.cwd);
  const inside = (
    targetRaw: string,
    targetResolved: string,
    rootRaw: string,
    rootResolved: string,
  ) => isInsideOrEqual(targetRaw, rootRaw) || isInsideOrEqual(targetResolved, rootResolved);
  const cwdInside = (rootRaw: string, rootResolved: string) =>
    isInsideOrEqual(cwdRaw, rootRaw) || isInsideOrEqual(cwdResolved, rootResolved);
  const rootRawOf = (p: string) =>
    path.resolve(p.startsWith("~/") ? `${input.env.home}${p.slice(1)}` : p);
  for (const protectedPath of input.config.protectedGlobalPaths) {
    const rootRaw = rootRawOf(protectedPath);
    const rootResolved = input.fs.resolve(protectedPath);
    if (inside(raw, resolved, rootRaw, rootResolved) && !cwdInside(rootRaw, rootResolved)) {
      return blockWithHandoff(`${protectedPath} はグローバル環境です。開発中に変更しません。`);
    }
  }
  for (const protectedPath of input.config.protectedHarnessPaths) {
    const rootRaw = rootRawOf(protectedPath);
    const rootResolved = input.fs.resolve(protectedPath);
    if (inside(raw, resolved, rootRaw, rootResolved) && !cwdInside(rootRaw, rootResolved)) {
      return blockWithHandoff(
        `${protectedPath} は Pi のハーネスと認証情報の置き場所です。設定を変更するときは、設定リポジトリのほうを編集してください。`,
      );
    }
  }
  return ALLOW;
}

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
  "remote",
  "config",
  "fetch",
  "show-branch",
  "name-rev",
  "check-ignore",
  "check-attr",
]);
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);

/** git のサブコマンドが読み取り専用か（前置オプションとその値を読み飛ばして判定） */
function gitReadOnlySubcommand(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]?.value ?? "";
    if (GIT_GLOBAL_WITH_VALUE.has(v)) {
      i++;
      continue;
    }
    if (v.startsWith("-")) continue;
    return READ_ONLY_GIT_SUBS.has(v);
  }
  return false;
}

/** bash の、保護された場所への書き込み(リダイレクト先と、書き込み系コマンド・削除系コマンドの引数) */
export function checkProtectedBash(inv: Invocation, input: GuardInput): Verdict {
  const verdicts: Verdict[] = [];
  const dynamicMessage =
    "変数やコマンド置換で組み立てたパスへの書き込みは判定できないため禁止です。具体的なパスを書いてください。";
  const checkWord = (w: Word): void => {
    const t = wordToAbsolute(w, input);
    if (!t) verdicts.push(block(dynamicMessage));
    else if (t.abs.startsWith("/")) verdicts.push(checkProtectedWrite(t.abs, input));
  };
  const checkPathArgs = (words: Word[], skipFlags = true): void => {
    for (const w of words) {
      if (skipFlags && w.value.startsWith("-") && w.value !== "-") continue;
      checkWord(w);
    }
  };
  for (const r of inv.redirects) {
    if (r.op.startsWith("<")) continue;
    const t = wordToAbsolute(r.target, input);
    if (!t) verdicts.push(block(dynamicMessage));
    else verdicts.push(checkProtectedWrite(t.abs, input));
  }
  if (inv.name === "tar" || inv.name === "unzip") {
    let extracting = false;
    let dest: Word | undefined;
    const args = inv.args;
    if (inv.name === "tar") {
      // 古い形式（`tar xCf dir archive`・`tar xfC archive dir` など）の先頭のオプション束も見る
      let start = 0;
      const first = args[0]?.value ?? "";
      if (first && !first.startsWith("-") && /^[A-Za-z]+$/.test(first)) {
        let pos = 1;
        for (const c of first) {
          if (c === "x") extracting = true;
          else if (c === "C") {
            dest = args[pos];
            pos++;
          } else if ("fTXb".includes(c)) {
            pos++;
          }
        }
        start = pos;
      }
      for (let i = start; i < args.length; i++) {
        const w = args[i] as Word;
        const v = w.value;
        if (v === "--") break;
        if (v.startsWith("--")) {
          if (v === "--extract" || v === "--get") extracting = true;
          else if (v === "--directory") dest = args[++i];
          else if (v.startsWith("--directory=")) {
            dest = { ...w, value: v.slice("--directory=".length) };
          }
        } else if (v.startsWith("-") && v !== "-") {
          const letters = v.slice(1);
          for (let j = 0; j < letters.length; j++) {
            const c = letters[j];
            if (c === "x") extracting = true;
            if (c === "C") {
              const rest = letters.slice(j + 1);
              dest = rest ? { ...w, value: rest } : args[++i];
              break;
            }
          }
        }
      }
    } else {
      let listOnly = false;
      for (let i = 0; i < args.length; i++) {
        const w = args[i] as Word;
        const v = w.value;
        if (v === "--") break;
        if (v.startsWith("-") && v !== "-" && !v.startsWith("--")) {
          const letters = v.slice(1);
          for (let j = 0; j < letters.length; j++) {
            const c = letters[j];
            if (c && "ltpcZ".includes(c)) listOnly = true;
            if (c === "d") {
              const rest = letters.slice(j + 1);
              dest = rest ? { ...w, value: rest } : args[++i];
              break;
            }
          }
        }
      }
      extracting = !listOnly;
    }
    if (extracting) checkWord(dest ?? { value: ".", dynamic: false, glob: false });
  }
  if (DELETERS.has(inv.name)) {
    checkPathArgs(inv.args);
  }
  if (inv.name === "find") {
    const values = inv.args.map((w) => w.value);
    let deleting = values.includes("-delete");
    for (let j = 0; j < values.length && !deleting; j++) {
      const v = values[j] as string;
      if (v !== "-exec" && v !== "-execdir" && v !== "-ok" && v !== "-okdir") continue;
      const target = values[j + 1];
      if (target !== undefined && DELETERS.has(target.split("/").pop() ?? "")) deleting = true;
    }
    if (deleting) {
      const starts: Word[] = [];
      let i = 0;
      while (i < inv.args.length) {
        const v = inv.args[i]?.value ?? "";
        if (v === "-H" || v === "-L" || v === "-P" || v.startsWith("-O")) {
          i++;
          continue;
        }
        if (v === "-D") {
          i += 2;
          continue;
        }
        break;
      }
      for (; i < inv.args.length; i++) {
        const w = inv.args[i] as Word;
        if (w.value.startsWith("-") || w.value === "(" || w.value === "!") break;
        starts.push(w);
      }
      if (starts.length === 0) starts.push({ value: ".", dynamic: false, glob: false });
      for (const w of starts) {
        const t = wordToAbsolute(w, input);
        if (!t) {
          verdicts.push(block(dynamicMessage));
          continue;
        }
        verdicts.push(checkProtectedWrite(t.abs, input));
        // 開始ディレクトリが保護パスの親なら、内部の保護パスを消しうる
        for (const root of [
          ...input.config.protectedGlobalPaths,
          ...input.config.protectedHarnessPaths,
        ]) {
          if (isInsideOrEqual(root, t.abs)) verdicts.push(checkProtectedWrite(root, input));
        }
      }
    }
  }
  if (MUTATORS.has(inv.name)) {
    if (inv.name === "npm") {
      let skipNext = false;
      for (const w of inv.args) {
        if (skipNext) {
          skipNext = false;
          checkWord(w);
          continue;
        }
        if (["--prefix", "-C", "--userconfig", "--cache", "--modules-folder"].includes(w.value)) {
          skipNext = true;
          continue;
        }
        if (
          ["--prefix=", "-C=", "--userconfig=", "--cache=", "--modules-folder="].some((opt) =>
            w.value.startsWith(opt),
          )
        ) {
          checkWord({ ...w, value: w.value.slice(w.value.indexOf("=") + 1) });
        }
      }
    } else if (inv.name === "sed" || inv.name === "perl") {
      const hasExprOption = inv.args.some((w) =>
        inv.name === "sed"
          ? w.value === "-e" ||
            w.value === "--expression" ||
            w.value === "-f" ||
            w.value === "--file" ||
            w.value.startsWith("--expression=") ||
            w.value.startsWith("--file=") ||
            /^-[a-zA-Z]*[ef]/.test(w.value)
          : w.value === "-e" ||
            w.value === "-E" ||
            w.value.startsWith("-e") ||
            w.value.startsWith("-E"),
      );
      let skipNext = false;
      let skipScript = !hasExprOption;
      for (const w of inv.args) {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (w.value.startsWith("-")) {
          if (
            inv.name === "sed"
              ? ["-e", "--expression", "-f", "--file"].includes(w.value)
              : ["-e", "-E"].includes(w.value)
          ) {
            skipNext = true;
          }
          continue;
        }
        if (skipScript) {
          skipScript = false;
          continue;
        }
        checkWord(w);
      }
    } else if (inv.name === "git" && gitReadOnlySubcommand(inv.args)) {
      // 読み取り専用のサブコマンドは、変数で組み立てたリビジョンなどを書き込み先と誤認しない
    } else {
      let skipGitValue = false;
      for (const w of inv.args) {
        if (inv.name === "dd") {
          // `dd` は `of=` だけが書き込み先。`if=` は読み取り元なので保護パスの書き込み判定には使わない
          const m = /^of=(.*)$/.exec(w.value);
          if (!m) continue;
          checkWord({ ...w, value: m[1] ?? "" });
          continue;
        }
        if (inv.name === "git") {
          // commit メッセージや検索語などの値はパスではない
          if (skipGitValue) {
            skipGitValue = false;
            continue;
          }
          if (
            /^(-[A-Za-z]*[mF]|--message|--file|--grep|--grep-reflog|--author|--committer|--format|--pretty|--date|--since|--until|--encoding|--max-count|--skip|--git-dir|--work-tree|--namespace|--super-prefix|--exec-path|--config-env|-C|-c)$/.test(
              w.value,
            )
          ) {
            skipGitValue = true;
            continue;
          }
          if (/^--(message|file)=/.test(w.value)) continue;
        }
        if (w.value.startsWith("-")) continue;
        checkWord(w);
      }
    }
  }
  return combine(verdicts);
}
