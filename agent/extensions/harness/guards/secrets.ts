import { spawnSync } from "node:child_process";
import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { type Invocation, type ParseResult, toInvocation, type Word } from "../lib/shell.ts";
import type { GuardInput } from "../lib/types.ts";
import { ALLOW, block, combine, type Verdict } from "../lib/verdict.ts";
import { gitReadOnlySubcommand, gitSubcommand } from "./git.ts";
import { normalizeToolPath, wordToAbsolute } from "./paths.ts";

const EXAMPLE_SUFFIX = /\.(example|sample|template|dist|defaults|schema)$/i;
const SECRET_BASENAMES = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks|ppk)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.(npmrc|netrc|pgpass|git-credentials|pypirc|dockercfg)$/i,
  /^credentials(\.json)?$/i,
  /^service[-_]account.*\.json$/i,
  /^secrets?\.(ya?ml|json|toml|env)$/i,
  /\.tfvars$/i,
  /^auth\.json$/i,
];
const SECRET_PATH_PARTS = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.config\/gh\/hosts\.yml$/,
  /(^|\/)\.config\/gcloud(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.kube\/config$/,
  /(^|\/)\.pi\/agent\/auth\.json$/,
  /^\/proc\/[^/]+\/environ$/,
];

/** 秘密情報を含みうるファイルか。`.env.example` などのテンプレートは除く */
export function isSecretPath(p: string): boolean {
  const normalized = p.split(path.sep).join("/");
  const base = path.posix.basename(normalized);
  if (EXAMPLE_SUFFIX.test(base)) return false;
  if (SECRET_PATH_PARTS.some((re) => re.test(normalized))) return true;
  return SECRET_BASENAMES.some((re) => re.test(base));
}

const SECRET_MESSAGE =
  "秘密情報(.env、秘密鍵、トークン、API キーなど)の読み取り・出力・変更は禁止です。設定の例は `.env.example` のようなテンプレートを使ってください。";
const RECURSIVE_SECRET_MESSAGE =
  "対象のディレクトリ以下に秘密ファイルがあるため止めました。`src/` など秘密ファイルを含まない対象のディレクトリを絞るか、ファイルを個別に指定してください。";
const SCAN_OVERFLOW_MESSAGE =
  "対象のディレクトリが大きすぎて秘密ファイルの有無を確認できないため止めました。ディレクトリを絞るか、ファイルを個別に指定してください。";

/** read / write / edit / grep / find / ls ツールのパス引数 */
export function checkSecretToolPath(rawPath: string, input: GuardInput): Verdict {
  const normalized = normalizeToolPath(rawPath);
  const abs = path.isAbsolute(normalized)
    ? normalized
    : path.resolve(input.env.cwd, normalized.replace(/^~(?=\/|$)/, input.env.home));
  return isSecretPath(input.fs.resolve(abs)) ? block(SECRET_MESSAGE) : ALLOW;
}

const SECRET_VAR = /\$\{?[A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*/;
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
const READ_LIKE = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "bat",
  "nl",
  "tac",
  "strings",
  "xxd",
  "od",
  "hexdump",
  "base64",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "awk",
  "sed",
  "cut",
  "sort",
  "uniq",
  "diff",
  "cmp",
  "cp",
  "mv",
  "scp",
  "rsync",
  "tar",
  "zip",
  "source",
  ".",
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "trash",
  "gio-trash",
  "ln",
  "vi",
  "vim",
  "nano",
  "code",
  "xargs",
  "jq",
  "yq",
  "wc",
  "file",
  "stat",
  "open",
  "tee",
  "touch",
  "truncate",
  "install",
  "chmod",
  "chown",
]);

/** glob が展開されうる名前の候補(`.env*` なら `.env`、`.env.x`)。秘密のファイル名を狙っているかの判定に使う */
function globCandidates(pattern: string): string[] {
  return [
    pattern.replace(/[*?]/g, ""),
    pattern.replace(/\*/g, ".x").replace(/\?/g, "x"),
    pattern.replace(/\*/g, "x").replace(/\?/g, "x"),
  ];
}

/** grep ツールの `glob` 引数など、glob パターンが秘密ファイル名を狙っているか */
export function checkSecretGlob(pattern: string): Verdict {
  return globCandidates(pattern).some((c) => isSecretPath(c)) ? block(SECRET_MESSAGE) : ALLOW;
}

const MAX_SCAN_ENTRIES = 50_000;
/** 秘密ファイルの走査で辿らない、ビルド生成物・依存のディレクトリ */
const SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  ".direnv",
  ".turbo",
  ".cache",
  "target",
]);
type SecretScan = "clean" | "found" | "overflow";

/** ディレクトリ以下に秘密ファイルがあるか。生成物・依存のディレクトリとシンボリックリンクは辿らない */
function directorySecretScan(dir: string, skipSecret?: (file: string) => boolean): SecretScan {
  try {
    if (!statSync(dir).isDirectory()) return "clean";
  } catch {
    return "clean";
  }
  const queue = [dir];
  let seen = 0;
  while (queue.length > 0) {
    const current = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen++;
      // 走査の上限を超えたら「秘密なし」とは判定せず、判定できないものとして扱う
      if (seen > MAX_SCAN_ENTRIES) return "overflow";
      if (SCAN_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (isSecretPath(child)) {
        if (skipSecret?.(child)) continue;
        return "found";
      }
      if (entry.isDirectory()) queue.push(child);
    }
  }
  return "clean";
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** cwd が属する git リポジトリのルート。リポジトリの外（または git 失敗）なら null */
function gitRepoRoot(cwd: string): string | null {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const root = r.stdout.trim();
  return root ? root : null;
}

/**
 * git add のディレクトリ走査で、未追跡かつ ignored の秘密ファイルならスキップしてよいか。
 * リポジトリ外・ignored でない・追跡済み・git コマンドの失敗はスキップしない（従来どおり拒否）
 */
function isIgnoredUntrackedSecret(file: string, repoRoot: string | null): boolean {
  if (!repoRoot) return false;
  const rel = path.relative(realpathOrSelf(repoRoot), realpathOrSelf(file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const relPath = rel.split(path.sep).join("/");
  const ignored = spawnSync("git", ["-C", repoRoot, "check-ignore", "-q", "--", relPath], {
    stdio: "ignore",
  });
  if (ignored.status !== 0) return false;
  // 追跡済み（ls-files が成功）や git の失敗はスキップしない
  const tracked = spawnSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", "--", relPath], {
    stdio: "ignore",
  });
  return tracked.status === 1;
}

/** ディレクトリ以下に秘密ファイルを含むかを検査する（grep ツール用） */
export function checkSecretDirectory(abs: string): Verdict {
  const state = directorySecretScan(abs);
  if (state === "found") return block(RECURSIVE_SECRET_MESSAGE);
  if (state === "overflow") return block(SCAN_OVERFLOW_MESSAGE);
  return ALLOW;
}

interface ArgSpec {
  shortValue: Set<string>;
  longValue: Set<string>;
  shortPattern: Set<string>;
  longPattern: Set<string>;
  /** 値がファイルパスになるオプション(秘密パスの検査対象にする) */
  shortPathValue?: Set<string>;
  longPathValue?: Set<string>;
  /** 2 語の値を取り、どちらも値(名前と値)として読み飛ばすオプション */
  longTwoValue?: Set<string>;
  /** 2 語の値を取り、1 語目(名前)を読み飛ばして 2 語目のファイルパスを検査するオプション */
  longTwoValueFile?: Set<string>;
  recursiveShort?: Set<string>;
  recursiveLong?: Set<string>;
}

const charSet = (chars: string) => new Set(chars.split(""));

const GREP_ARG_SPEC: ArgSpec = {
  shortValue: charSet("efmABCdD"),
  longValue: new Set([
    "--regexp",
    "--file",
    "--max-count",
    "--after-context",
    "--before-context",
    "--context",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--exclude-from",
    "--label",
    "--devices",
    "--directories",
    "--binary-files",
  ]),
  shortPattern: charSet("ef"),
  longPattern: new Set(["--regexp", "--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--file", "--exclude-from"]),
  recursiveShort: charSet("rR"),
  recursiveLong: new Set(["--recursive", "--dereference-recursive"]),
};
const RG_ARG_SPEC: ArgSpec = {
  shortValue: charSet("efgtTmdABCjEMr"),
  longValue: new Set([
    "--regexp",
    "--file",
    "--glob",
    "--iglob",
    "--type",
    "--type-not",
    "--type-add",
    "--type-clear",
    "--max-count",
    "--max-depth",
    "--max-filesize",
    "--after-context",
    "--before-context",
    "--context",
    "--replace",
    "--sort",
    "--sortr",
    "--threads",
    "--encoding",
    "--engine",
    "--pre",
    "--pre-glob",
    "--path-separator",
    "--context-separator",
    "--field-context-separator",
    "--field-match-separator",
    "--color",
    "--colors",
    "--ignore-file",
    "--max-columns",
  ]),
  shortPattern: charSet("ef"),
  longPattern: new Set(["--regexp", "--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--file", "--ignore-file"]),
};
const AG_ARG_SPEC: ArgSpec = {
  shortValue: charSet("egGmABC"),
  longValue: new Set([
    "--regexp",
    "--file",
    "--file-search-regex",
    "--filename-pattern",
    "--max-count",
    "--after",
    "--before",
    "--context",
    "--depth",
    "--ignore",
    "--ignore-dir",
    "--path-to-ignore",
    "--pager",
    "--workers",
    "--width",
  ]),
  shortPattern: charSet("e"),
  longPattern: new Set(["--regexp", "--file"]),
  shortPathValue: charSet(""),
  longPathValue: new Set(["--file"]),
};
const JQ_ARG_SPEC: ArgSpec = {
  shortValue: charSet("fL"),
  longValue: new Set(["--from-file", "--file", "--indent"]),
  shortPattern: charSet("f"),
  longPattern: new Set(["--from-file", "--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--from-file", "--file"]),
  longTwoValue: new Set(["--arg", "--argjson"]),
  longTwoValueFile: new Set(["--slurpfile", "--rawfile", "--argfile"]),
};
const YQ_ARG_SPEC: ArgSpec = {
  shortValue: charSet("opf"),
  longValue: new Set(["--from-file", "--file", "--indent", "--output-format", "--input-format"]),
  shortPattern: charSet("f"),
  longPattern: new Set(["--from-file", "--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--from-file", "--file"]),
  longTwoValue: new Set(["--arg", "--argjson"]),
  longTwoValueFile: new Set(["--slurpfile", "--rawfile", "--argfile"]),
};
const SED_ARG_SPEC: ArgSpec = {
  shortValue: charSet("efl"),
  longValue: new Set(["--expression", "--file", "--line-length"]),
  shortPattern: charSet("ef"),
  longPattern: new Set(["--expression", "--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--file"]),
};
const AWK_ARG_SPEC: ArgSpec = {
  shortValue: charSet("Fvf"),
  longValue: new Set(["--field-separator", "--assign", "--file"]),
  shortPattern: charSet("f"),
  longPattern: new Set(["--file"]),
  shortPathValue: charSet("f"),
  longPathValue: new Set(["--file"]),
};

const ARG_SPECS: Record<string, ArgSpec> = {
  grep: GREP_ARG_SPEC,
  egrep: GREP_ARG_SPEC,
  fgrep: GREP_ARG_SPEC,
  rg: RG_ARG_SPEC,
  ag: AG_ARG_SPEC,
  jq: JQ_ARG_SPEC,
  yq: YQ_ARG_SPEC,
  sed: SED_ARG_SPEC,
  awk: AWK_ARG_SPEC,
};
const GREP_FAMILY = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);
const RECURSIVE_BY_DEFAULT = new Set(["rg", "ag"]);

interface ParsedCommandArgs {
  positionals: Word[];
  optionPaths: Word[];
  recursive: boolean;
  patternProvided: boolean;
}

function parseCommandArgs(name: string, args: Word[]): ParsedCommandArgs {
  const spec = ARG_SPECS[name] as ArgSpec;
  const positionals: Word[] = [];
  const optionPaths: Word[] = [];
  let recursive = false;
  let patternProvided = false;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as Word;
    const v = w.value;
    if (endOfOptions) {
      positionals.push(w);
      continue;
    }
    if (v === "--") {
      endOfOptions = true;
      continue;
    }
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const key = eq >= 0 ? v.slice(0, eq) : v;
      if (spec.recursiveLong?.has(key)) recursive = true;
      if (spec.longPattern.has(key)) patternProvided = true;
      if (eq >= 0) {
        if (spec.longPathValue?.has(key)) optionPaths.push({ ...w, value: v.slice(eq + 1) });
        continue;
      }
      if (spec.longTwoValue?.has(key)) {
        i += 2;
        continue;
      }
      if (spec.longTwoValueFile?.has(key)) {
        const file = args[i + 2];
        if (file) optionPaths.push(file);
        i += 2;
        continue;
      }
      if (spec.longValue.has(key)) {
        const value = args[i + 1];
        if (value && spec.longPathValue?.has(key)) optionPaths.push(value);
        i++;
      }
      continue;
    }
    if (v.startsWith("-") && v.length > 1) {
      for (let j = 1; j < v.length; j++) {
        const ch = v[j] as string;
        if (name === "sed" && ch === "i") {
          // 残りは in-place の拡張子。直後の空文字は macOS の `sed -i ''` の拡張子
          if (j === v.length - 1) {
            const next = args[i + 1];
            if (next && next.value === "") i++;
          }
          break;
        }
        if (spec.recursiveShort?.has(ch)) recursive = true;
        const takesValue = spec.shortValue.has(ch);
        if (spec.shortPattern.has(ch)) patternProvided = true;
        if (!takesValue) continue;
        const isPath = spec.shortPathValue?.has(ch) ?? false;
        if (j === v.length - 1) {
          const value = args[i + 1];
          if (value && isPath) optionPaths.push(value);
          i++;
        } else if (isPath) {
          optionPaths.push({ ...w, value: v.slice(j + 1) });
        }
        break;
      }
      continue;
    }
    positionals.push(w);
  }
  return { positionals, optionPaths, recursive, patternProvided };
}

const CURL_SHORT_PATH_VALUE = charSet("bcDEKoT");
const CURL_SHORT_OPTION_VALUE = charSet("ACdFeHmPQrtuUwxXyYz");
const CURL_CERT_PATH_OPTIONS = new Set(["--cert", "--proxy-cert"]);
const CURL_LONG_PATH_VALUE = new Set([
  "--output",
  "--upload-file",
  "--cookie",
  "--cookie-jar",
  "--dump-header",
  "--config",
  "--cert",
  "--key",
  "--cacert",
  "--capath",
  "--crlfile",
  "--netrc-file",
  "--trace",
  "--trace-ascii",
  "--trace-config",
  "--stderr",
  "--output-dir",
  "--libcurl",
  "--proxy-cert",
  "--proxy-key",
  "--proxy-cacert",
  "--proxy-capath",
  "--proxy-crlfile",
  "--etag-save",
  "--hsts",
  "--alt-svc",
  "--random-file",
  "--egd-file",
  "--unix-socket",
  "--abstract-unix-socket",
]);
const CURL_LONG_OPTION_VALUE = new Set([
  "--header",
  "--data",
  "--data-ascii",
  "--data-binary",
  "--data-raw",
  "--data-urlencode",
  "--json",
  "--form",
  "--form-string",
  "--request",
  "--user",
  "--user-agent",
  "--referer",
  "--write-out",
  "--max-time",
  "--connect-timeout",
  "--proxy",
  "--proxy-user",
  "--proxy-header",
  "--range",
  "--continue-at",
  "--time-cond",
  "--speed-limit",
  "--speed-time",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--max-redirs",
  "--limit-rate",
  "--max-filesize",
  "--resolve",
  "--connect-to",
  "--interface",
  "--local-port",
  "--dns-servers",
  "--dns-interface",
  "--dns-ipv4-addr",
  "--dns-ipv6-addr",
  "--ciphers",
  "--tls-max",
  "--tls13-ciphers",
  "--cert-type",
  "--key-type",
  "--pass",
  "--pinnedpubkey",
  "--oauth2-bearer",
  "--login-options",
  "--sasl-authzid",
  "--service-name",
  "--socks4",
  "--socks4a",
  "--socks5",
  "--socks5-hostname",
  "--preproxy",
  "--mail-from",
  "--mail-rcpt",
  "--mail-auth",
  "--ftp-account",
  "--ftp-method",
  "--ftp-port",
  "--quote",
  "--telnet-option",
  "--tftp-blksize",
  "--url",
  "--variable",
  "--expand-header",
  "--expand-data",
  "--expand-url",
  "--aws-sigv4",
  "--keepalive-time",
  "--expect100-timeout",
  "--proto",
  "--proto-redir",
  "--proto-default",
  "--hostpubmd5",
  "--hostpubsha256",
  "--pubkey",
  "--krb",
  "--delegation",
  "--engine",
  "--proxy-service-name",
  "--proxy-tlsauthtype",
  "--proxy-tlsuser",
  "--proxy-tlspassword",
  "--proxy-cert-type",
  "--proxy-key-type",
  "--proxy-pass",
  "--proxy-ciphers",
  "--proxy-tls13-ciphers",
  "--proxy-tls-max",
  "--tlsauthtype",
  "--tlsuser",
  "--tlspassword",
  "--happy-eyeballs-timeout-ms",
]);
const WGET_SHORT_PATH_VALUE = charSet("OoaiP");
const WGET_SHORT_OPTION_VALUE = charSet("AeBDtTwQlRUIX");
const WGET_LONG_PATH_VALUE = new Set([
  "--output-document",
  "--output-file",
  "--append-output",
  "--input-file",
  "--directory-prefix",
  "--load-cookies",
  "--save-cookies",
  "--post-file",
  "--body-file",
  "--certificate",
  "--private-key",
  "--ca-certificate",
  "--ca-directory",
  "--crl-file",
  "--warc-file",
  "--warc-dedup",
  "--warc-tempdir",
  "--hsts-file",
  "--rejected-log",
  "--random-file",
  "--egd-file",
  "--config",
  "--default-page",
]);
const WGET_LONG_OPTION_VALUE = new Set([
  "--tries",
  "--timeout",
  "--wait",
  "--waitretry",
  "--quota",
  "--level",
  "--accept",
  "--reject",
  "--domains",
  "--exclude-directories",
  "--include-directories",
  "--accept-regex",
  "--reject-regex",
  "--regex-type",
  "--user-agent",
  "--execute",
  "--base",
  "--header",
  "--user",
  "--password",
  "--http-user",
  "--http-password",
  "--ftp-user",
  "--ftp-password",
  "--proxy-user",
  "--proxy-password",
  "--referer",
  "--post-data",
  "--body-data",
  "--method",
  "--limit-rate",
  "--bind-address",
  "--dns-timeout",
  "--connect-timeout",
  "--read-timeout",
  "--local-encoding",
  "--remote-encoding",
  "--restrict-file-names",
  "--secure-protocol",
  "--ciphers",
  "--certificate-type",
  "--private-key-type",
  "--warc-max-size",
  "--warc-header",
  "--progress",
  "--prefer-family",
  "--use-askpass",
]);

export function checkSecretsBash(inv: Invocation, input: GuardInput): Verdict {
  const verdicts: Verdict[] = [];
  const dynamicMessage =
    "変数やコマンド置換で組み立てたパスは判定できないため、秘密ファイルの検査で拒否します。具体的なパスを書いてください。";
  for (const r of inv.redirects) {
    // here-string `<<<` の右辺は標準入力に渡す文字列で、ファイルパスではない
    // （`<<< "$(cat .env)"` の内側のコマンド置換は別のコマンドとして従来どおり検査される）
    if (r.op === "<<<") continue;
    const t = wordToAbsolute(r.target, input);
    if (!t) verdicts.push(block(dynamicMessage));
    else if (isSecretPath(input.fs.resolve(t.abs))) verdicts.push(block(SECRET_MESSAGE));
  }
  const secretPathVerdict = (w: Word): Verdict | null => {
    const raw =
      w.value.includes("=") && w.value.startsWith("-") ? (w.value.split("=")[1] ?? "") : w.value;
    if (!raw) return null;
    const t = wordToAbsolute({ ...w, value: raw }, input);
    if (!t) return block(dynamicMessage);
    if (isSecretPath(input.fs.resolve(t.abs))) return block(SECRET_MESSAGE);
    // glob(`cat .env*`)は、glob の手前までしか分からない。パターン自体が秘密のファイル名を狙っていれば拒否
    if (w.glob && globCandidates(raw).some((c) => isSecretPath(c))) return block(SECRET_MESSAGE);
    return null;
  };
  if (inv.name === "git") {
    const gitSecretPathVerdict = (w: Word): Verdict | null => {
      const direct = secretPathVerdict(w);
      if (direct) return direct;
      // `HEAD:.env` のような `<rev>:<path>` 形式は、後ろのパス部分も検査する
      const colon = w.value.indexOf(":");
      if (colon > 0 && colon < w.value.length - 1) {
        return secretPathVerdict({ ...w, value: w.value.slice(colon + 1) });
      }
      return null;
    };
    const call = gitSubcommand(inv);
    if (call) {
      // サブコマンドより後ろの引数だけを見る（`git -C <dir>` などの前置オプションはパスではない）
      const args = inv.args.slice(inv.args.length - call.args.length);
      if (call.sub === "add") {
        // `git add .` / `-A` やディレクトリ指定で秘密ファイルを巻き込まないよう、
        // 対象のディレクトリに秘密ファイルがあれば拒否する
        const paths = args.filter((w) => !w.value.startsWith("-") && w.value !== "--");
        // `-A`、`--all`、および `-Av` / `-vA` のようなショートオプションの結合
        const all = args.some(
          (w) =>
            w.value === "--all" ||
            (w.value.startsWith("-") &&
              !w.value.startsWith("--") &&
              w.value.slice(1).includes("A")),
        );
        const force = args.some(
          (w) =>
            w.value === "-f" || w.value === "--force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(w.value),
        );
        let repoRoot: string | null | undefined;
        const getRepoRoot = (): string | null => {
          if (repoRoot === undefined) repoRoot = gitRepoRoot(input.env.cwd);
          return repoRoot;
        };
        const targets =
          paths.length > 0
            ? paths
            : all
              ? [{ value: getRepoRoot() ?? ".", dynamic: false, glob: false }]
              : [];
        const skipSecret = (file: string): boolean => {
          if (force) return false;
          return isIgnoredUntrackedSecret(file, getRepoRoot());
        };
        for (const w of targets) {
          const t = wordToAbsolute(w, input);
          if (!t) {
            verdicts.push(block(dynamicMessage));
            break;
          }
          const abs = input.fs.resolve(t.abs);
          try {
            if (statSync(abs).isDirectory()) {
              const scan = directorySecretScan(abs, skipSecret);
              if (scan === "found") {
                verdicts.push(
                  block(
                    "秘密ファイルが含まれるディレクトリは git add できません。ファイルを個別に指定してください。",
                  ),
                );
                break;
              }
              if (scan === "overflow") {
                verdicts.push(block(SCAN_OVERFLOW_MESSAGE));
                break;
              }
            }
          } catch {
            // 存在しないパスは git 自身がエラーにする
          }
        }
        // `.env` を直接指定した場合は、パスそのものも検査する
        for (const w of args) {
          if (w.value.startsWith("-")) continue;
          const v = gitSecretPathVerdict(w);
          if (v) {
            verdicts.push(v);
            break;
          }
        }
      } else if (call.sub === "check-ignore") {
        // どのパスが無視されるかの確認で、中身は読まない（リダイレクト先は共通で検査済み）
      } else if (call.sub === "grep") {
        // `git grep` のパターンはパスではない（grep と同じ扱い）
        const parsed = parseCommandArgs("grep", args);
        const positionalPaths = parsed.patternProvided
          ? parsed.positionals
          : parsed.positionals.slice(1);
        for (const w of [...positionalPaths, ...parsed.optionPaths]) {
          const v = gitSecretPathVerdict(w);
          if (v) {
            verdicts.push(v);
            break;
          }
        }
      } else {
        const readOnly = gitReadOnlySubcommand(inv.args);
        let skipValue = false;
        for (const w of args) {
          // commit メッセージや検索語（-S など）の値は、パスではない
          if (skipValue) {
            skipValue = false;
            continue;
          }
          if (
            /^(-[A-Za-z]*[mFSG]|--(?:message|file|grep|grep-reflog|author|committer))$/.test(
              w.value,
            )
          ) {
            skipValue = true;
            continue;
          }
          if (/^--(?:message|file|grep|grep-reflog|author|committer)=/.test(w.value)) continue;
          if (w.value.startsWith("-") && !w.value.includes("=")) continue;
          if (readOnly && w.dynamic) {
            // 読み取り専用 git の動的な引数は原則許可する。`<rev>:<path>` の静的なパス部分が
            // 秘密ファイルを指すときだけ拒否する
            const colon = w.value.indexOf(":");
            if (colon > 0 && colon < w.value.length - 1) {
              const suffix = w.value.slice(colon + 1);
              if (!/[$`]/.test(suffix)) {
                const v = secretPathVerdict({ value: suffix, dynamic: false, glob: w.glob });
                if (v) {
                  verdicts.push(v);
                  break;
                }
              }
            }
            continue;
          }
          const v = gitSecretPathVerdict(w);
          if (v) {
            verdicts.push(v);
            break;
          }
        }
      }
    }
  } else if (ARG_SPECS[inv.name]) {
    const parsed = parseCommandArgs(inv.name, inv.args);
    const positionalPaths = parsed.patternProvided
      ? parsed.positionals
      : parsed.positionals.slice(1);
    const optionPaths = parsed.optionPaths;
    const paths = [...positionalPaths, ...optionPaths];
    let blocked = false;
    for (const w of paths) {
      const v = secretPathVerdict(w);
      if (v) {
        verdicts.push(v);
        blocked = true;
        break;
      }
    }
    if (
      !blocked &&
      GREP_FAMILY.has(inv.name) &&
      (RECURSIVE_BY_DEFAULT.has(inv.name) || parsed.recursive)
    ) {
      // パイプの右側の rg / ag が検索対象のパスを指定していなければ、標準入力を読むのでディレクトリを走査しない
      const readsStdin =
        RECURSIVE_BY_DEFAULT.has(inv.name) &&
        inv.pipedFrom === true &&
        !inv.viaXargs &&
        positionalPaths.length === 0;
      if (!readsStdin) {
        const targets: Word[] =
          positionalPaths.length > 0
            ? positionalPaths
            : [{ value: ".", dynamic: false, glob: false }];
        for (const w of targets) {
          const t = wordToAbsolute(w, input);
          if (!t) {
            verdicts.push(block(dynamicMessage));
            break;
          }
          const scan = directorySecretScan(input.fs.resolve(t.abs));
          if (scan !== "clean") {
            verdicts.push(
              block(scan === "found" ? RECURSIVE_SECRET_MESSAGE : SCAN_OVERFLOW_MESSAGE),
            );
            break;
          }
        }
      }
    }
  } else if (inv.name === "curl" || inv.name === "wget") {
    // curl の `-O` は値を取らないフラグ（リモート名で保存）なので、次の URL を出力先にしない。
    // 値付きオプションは結合したショートオプションと `--name=value` も解析し、
    // パスのオプションの値だけを検査する（ヘッダーやデータなどの値はパスではない）。
    const isCurl = inv.name === "curl";
    const shortPathValue = isCurl ? CURL_SHORT_PATH_VALUE : WGET_SHORT_PATH_VALUE;
    const shortOptionValue = isCurl ? CURL_SHORT_OPTION_VALUE : WGET_SHORT_OPTION_VALUE;
    const longPathValue = isCurl ? CURL_LONG_PATH_VALUE : WGET_LONG_PATH_VALUE;
    const longOptionValue = isCurl ? CURL_LONG_OPTION_VALUE : WGET_LONG_OPTION_VALUE;
    const pathVerdict = (w: Word, rawValue: string | undefined, cert = false): Verdict | null => {
      const value = rawValue ?? w.value;
      const direct = secretPathVerdict(rawValue === undefined ? w : { ...w, value });
      if (direct) return direct;
      if (cert) {
        // `--cert path:password` / `-E path:password` 形式のパス部分を検査する
        const colon = value.indexOf(":");
        if (colon > 0) {
          return secretPathVerdict({ ...w, value: value.slice(0, colon) });
        }
      }
      return null;
    };
    const pushPath = (v: Verdict | null) => {
      if (v) verdicts.push(v);
    };
    // curl の `-b` / `--cookie` は値に `=` があれば cookie 文字列で、ファイルを読まない。
    // 普通の cookie 文字列（`session=$SID` など）を動的パスとして拒否しないよう、
    // `=` を含む値はパス検査をしない。ただし `.env` のような秘密パスを含む値は安全側で拒否する
    const cookieVerdict = (w: Word, rawValue: string | undefined): Verdict | null => {
      const value = rawValue ?? w.value;
      if (!value.includes("=")) return pathVerdict(w, rawValue);
      for (const part of value.split("=")) {
        if (!part) continue;
        if (/[$`]/.test(part)) {
          if (isSecretPath(part) || (w.glob && globCandidates(part).some((c) => isSecretPath(c)))) {
            return block(SECRET_MESSAGE);
          }
          continue;
        }
        const v = secretPathVerdict({ ...w, value: part, dynamic: false });
        if (v) return v;
      }
      return null;
    };
    // curl のフォーム `-F` / `--form` は `name=@file;type=...` や `name=<file` でファイルを読む。
    // `@` / `<` の後ろの `;` 以降のパラメータを除いたパス部分を検査する
    const formVerdict = (w: Word, rawValue: string | undefined): Verdict | null => {
      const value = rawValue ?? w.value;
      const eq = value.indexOf("=");
      const content = eq >= 0 ? value.slice(eq + 1) : value;
      if (!content.startsWith("@") && !content.startsWith("<")) return null;
      const rest = content.slice(1);
      const semi = rest.indexOf(";");
      const file = semi >= 0 ? rest.slice(0, semi) : rest;
      return secretPathVerdict({ ...w, value: file });
    };
    // curl の `--data-urlencode` は `name@file`（`=` を含まない形）でもファイルを読む。
    // `name=content` の content に `@` があるだけの普通の値（`email=user@example.com`）はパスと誤認しない
    const dataUrlencodeVerdict = (w: Word, rawValue: string | undefined): Verdict | null => {
      const value = rawValue ?? w.value;
      if (value.includes("=")) return null;
      const at = value.indexOf("@");
      if (at < 0) return null;
      return secretPathVerdict({ ...w, value: value.slice(at + 1) });
    };
    for (let i = 0; i < inv.args.length; i++) {
      const w = inv.args[i] as Word;
      const value = w.value;
      if (value === "--") break;
      if (value.startsWith("--")) {
        const eq = value.indexOf("=");
        const key = eq >= 0 ? value.slice(0, eq) : value;
        if (longPathValue.has(key)) {
          const cert = CURL_CERT_PATH_OPTIONS.has(key);
          const isCookie = isCurl && key === "--cookie";
          const check = (target: Word, raw: string | undefined) =>
            pushPath(isCookie ? cookieVerdict(target, raw) : pathVerdict(target, raw, cert));
          if (eq >= 0) {
            check(w, value.slice(eq + 1));
          } else {
            const next = inv.args[i + 1];
            if (next) {
              check(next, undefined);
              i++;
            }
          }
        } else if (isCurl && (key === "--form" || key === "--data-urlencode")) {
          const check = key === "--form" ? formVerdict : dataUrlencodeVerdict;
          if (eq >= 0) {
            pushPath(check(w, value.slice(eq + 1)));
          } else {
            const next = inv.args[i + 1];
            if (next) {
              pushPath(check(next, undefined));
              i++;
            }
          }
        } else if (longOptionValue.has(key) && eq < 0) {
          i++;
        }
        continue;
      }
      if (value.startsWith("-") && value.length > 1) {
        for (let j = 1; j < value.length; j++) {
          const ch = value[j] as string;
          if (shortPathValue.has(ch)) {
            const cert = isCurl && ch === "E";
            const isCookie = isCurl && ch === "b";
            const check = (target: Word, raw: string | undefined) =>
              pushPath(isCookie ? cookieVerdict(target, raw) : pathVerdict(target, raw, cert));
            const attached = value.slice(j + 1);
            if (attached.length > 0) {
              check(w, attached);
            } else {
              const next = inv.args[i + 1];
              if (next) {
                check(next, undefined);
                i++;
              }
            }
            break;
          }
          if (shortOptionValue.has(ch)) {
            // 非パスの値付きオプションでも、`-d@.env` のように添付値が `@` で始まる場合は
            // ファイルを読むので、`@` を除いたパスを検査する
            const attached = value.slice(j + 1);
            if (attached.length > 0) {
              if (attached.startsWith("@")) {
                pushPath(secretPathVerdict({ ...w, value: attached.slice(1) }));
              }
              if (isCurl && ch === "F") {
                pushPath(formVerdict(w, attached));
              }
            } else {
              // 残りを添付値として読み飛ばす（末尾なら次の語）
              const next = inv.args[i + 1];
              if (isCurl && ch === "F" && next) {
                pushPath(formVerdict(next, undefined));
              }
              i++;
            }
            break;
          }
        }
      }
    }
    // `@` / `=@` で指定したファイルは、値付きオプションの値でも検査する（分離形の `-d @.env` など）
    for (const w of inv.args) {
      let local: string | undefined;
      if (w.value.startsWith("@")) local = w.value.slice(1);
      else {
        const m = /=@(.*)$/.exec(w.value);
        if (m) local = m[1];
      }
      if (local !== undefined) {
        const v = secretPathVerdict({ ...w, value: local });
        if (v) verdicts.push(v);
      }
    }
  } else if (inv.name === "dd") {
    for (const w of inv.args) {
      const m = /^(?:if|of)=(.*)$/.exec(w.value);
      if (!m) continue;
      const v = secretPathVerdict({ ...w, value: m[1] ?? "" });
      if (v) {
        verdicts.push(v);
        break;
      }
    }
  } else if (READ_LIKE.has(inv.name)) {
    const skipOptions: Record<string, string[]> = {
      tar: ["--exclude", "--exclude-from", "--include", "--include-from"],
      rsync: [
        "--exclude",
        "--exclude-from",
        "--include",
        "--include-from",
        "--filter",
        "-f",
        "--exclude-dir",
      ],
      zip: ["-x", "-i"],
    };
    const skips = skipOptions[inv.name] ?? [];
    let skipNext = false;
    for (const w of inv.args) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (skips.some((opt) => w.value === opt)) {
        skipNext = true;
        continue;
      }
      if (skips.some((opt) => w.value.startsWith(`${opt}=`))) continue;
      if (w.value.startsWith("-") && !w.value.includes("=")) continue;
      const v = secretPathVerdict(w);
      if (v) {
        verdicts.push(v);
        break;
      }
    }
  }
  if (inv.name === "printenv") {
    const named = inv.args.filter((w) => !w.value.startsWith("-"));
    if (named.length === 0 || named.some((w) => SECRET_NAME.test(w.value))) {
      verdicts.push(block("環境変数の一覧や、秘密の値の出力は禁止です。"));
    }
  }
  if (
    (inv.name === "echo" || inv.name === "printf") &&
    inv.args.some((w) => SECRET_VAR.test(w.value))
  ) {
    verdicts.push(block("秘密の値を持つ環境変数の出力は禁止です。"));
  }
  return combine(verdicts);
}

const ENV_DUMP_MESSAGE = "環境変数の一覧の出力は禁止です(トークンや API キーが含まれます)。";

const isAssignmentWord = (value: string) => /^[A-Za-z_][A-Za-z_0-9]*=/.test(value);

/** 先頭の代入詞だけを飛ばす（`export FOO=1` の `FOO=1` は引数なので残す） */
function stripLeadingAssignments(words: Word[]): Word[] {
  let i = 0;
  while (i < words.length && isAssignmentWord((words[i] as Word).value)) i++;
  return words.slice(i);
}

/** 引数が空、またはすべて `-` で始まるフラグか */
const onlyFlags = (rest: string[]) => rest.every((r) => r.startsWith("-"));

/** 短いオプションに `p` が含まれるか（`-p`、`-px` など）。`--print` のような長いフラグは含めない */
const hasShortPFlag = (rest: string[]) =>
  rest.some((r) => r.startsWith("-") && !r.startsWith("--") && r.slice(1).includes("p"));

const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

/** `env` の引数が、実行するコマンドを持たず環境変数の一覧を出力するものか */
function envDump(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (ENV_OPTIONS_WITH_VALUE.has(a)) i++;
      continue;
    }
    if (isAssignmentWord(a)) continue;
    return false;
  }
  return true;
}

/** コマンド名と引数が、環境変数の一覧を出力するものか */
function isEnvDump(first: string | undefined, rest: string[]): boolean {
  return (
    (first === "env" && envDump(rest)) ||
    ((first === "export" || first === "declare" || first === "typeset") &&
      (onlyFlags(rest) || hasShortPFlag(rest))) ||
    (first === "set" && rest.length === 0) ||
    (first === "compgen" && rest.includes("-e"))
  );
}

/** `env` は toInvocation がラッパーとして剥がすため、名前として残すための目印 */
const ENV_MARKER = "__harness_env_dump_check__";

/** コマンドの先頭が、引数なしの `env` / `export -p` / `declare -p` / `set` で環境変数を一覧する */
export function checkEnvDump(parsed: ParseResult): Verdict {
  for (const cmd of parsed.commands) {
    // 生の語での検査(`env` 単体など、ラッパーを剥がすと空になるもの)
    const words = stripLeadingAssignments(cmd.words);
    if (
      isEnvDump(
        words[0]?.value,
        words.slice(1).map((w) => w.value),
      )
    ) {
      return block(ENV_DUMP_MESSAGE);
    }
    // ラッパー(nix develop -c、direnv exec、env FOO=1 など)を剥がした後のコマンド
    const inv = toInvocation(cmd);
    if (inv) {
      const args = inv.args.map((w) => w.value);
      if (isEnvDump(inv.name, args)) return block(ENV_DUMP_MESSAGE);
    }
    // `env` 単体やラッパーの後ろの `env` は toInvocation では剥がれて null になるため、
    // `env` を目印に置き換えて、ラッパーの後ろに env が残るかを確かめる
    const kept = toInvocation({
      ...cmd,
      words: cmd.words.map((w) => (w.value === "env" ? { ...w, value: ENV_MARKER } : w)),
    });
    if (kept?.name === ENV_MARKER) {
      const args = kept.args.map((w) => w.value);
      if (envDump(args)) return block(ENV_DUMP_MESSAGE);
    }
  }
  return ALLOW;
}

// ---- 出力の秘匿(tool_result) ----
const MASK = "[秘匿]";
const REDACTIONS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, MASK],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, MASK],
  // OpenAI の今の形（sk-proj-・sk-svcacct-・sk-admin-）は途中にハイフンと _ を含む
  [/\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bsk-[A-Za-z0-9]{32,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MASK],
  // 改行をまたがない（行末の "Bearer" の次の行を秘匿しないため）
  [/(Bearer[ \t]+)[A-Za-z0-9._~+/-]{16,}=*/gi, `$1${MASK}`],
  // URL 内のパスワード。`${VAR}`・`<password>`・`{pass}` などのプレースホルダーは実際の値ではないので残す
  [/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)(?![$<{])((?:(?!\$\{)[^\s@/])+)@/gi, `$1${MASK}@`],
];

/**
 * 秘匿するのは形の決まったトークンだけ。`password=hunter2` のような形の決まらない秘密は、
 * 「名前=値」から推測せず秘匿しない（ソースコードを書き換えないため。秘密ファイルの読み取り自体は別のガードが止める）
 */
export function redact(text: string): string {
  let out = text;
  for (const [re, replacement] of REDACTIONS) out = out.replace(re, replacement);
  return out;
}

/** JSON の値を走査して、文字列だけを秘匿する（JSON 文字列に対する置換は、値の中の `\` や引用符で壊れうるため使わない） */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}
