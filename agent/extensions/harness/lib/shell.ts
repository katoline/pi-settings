/**
 * シェルコマンドの解析(ガード用の、保守的な字句解析)。
 *
 * 目的は「実行してよいか」の判定に必要な情報を取り出すこと。完全なシェルの再現ではない。
 * 解析できない・判定できない場合は、呼び出し側が安全側に倒せるよう、`ok: false` や
 * `dynamic: true`(変数・コマンド置換で組み立てられた語)として報告する。
 *
 * 注意: これはサンドボックスの代わりにならない。`python -c` やスクリプト経由の間接実行は
 * 解析できない。サンドボックスは使わず（決定 014）、間接実行を判定できないことは既知の制約とする。
 */

export interface Word {
  /** クォートを外した値。変数・コマンド置換は元の文字列のまま残す */
  value: string;
  /** 変数展開・コマンド置換・ANSI-C クォートを含む(実行時まで値が決まらない) */
  dynamic: boolean;
  /** クォートされていない glob / ブレース展開の文字を含む */
  glob: boolean;
}

export interface Redirect {
  op: string;
  target: Word;
}

export interface SimpleCommand {
  words: Word[];
  redirects: Redirect[];
  /** `$(...)`、バッククォート、`sh -c '...'` の内側から取り出したコマンド */
  nested: boolean;
  /** コマンド置換・バッククォートごとの識別子（cwd の変更が外側に漏れないサブシェル） */
  subshellId?: number;
  /** 入れ子のコマンド置換のとき、外側のサブシェルの識別子 */
  parentSubshellId?: number;
  /** 同じスコープ（外側または同じサブシェル・その親）の、より前のコマンドで `cd` / `pushd` / `popd` が使われた */
  afterCd: boolean;
  /** 同じパイプライン（単独の `|` / `|&` でつながれたコマンド）で共有する id */
  pipelineId?: number;
  /** 単独の `|` / `|&` の直後のコマンド（標準入力をパイプから受け取る） */
  pipedFrom?: boolean;
}

export interface ParseResult {
  commands: SimpleCommand[];
  /** false: クォートの閉じ忘れなど、解析できなかった */
  ok: boolean;
  /** `eval` や `sh -c "$VAR"` のように、中身を静的に判定できない実行を含む */
  opaque: boolean;
}

const RESERVED_SEPARATORS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "{",
  "}",
  "!",
  "case",
  "esac",
]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const CD_COMMANDS = new Set(["cd", "pushd", "popd"]);

interface Builder {
  value: string;
  dynamic: boolean;
  glob: boolean;
  started: boolean;
  /** クォート・エスケープ・展開を含まない、素の語か（`{` / `}` の予約語判定に使う） */
  bare: boolean;
}

function newBuilder(): Builder {
  return { value: "", dynamic: false, glob: false, started: false, bare: true };
}

/** `(` から対応する `)` までを返す(クォートと入れ子を考慮)。見つからなければ -1 */
function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  // 読み取り中のヒアドキュメント（本体の引用符や括弧は構文ではないので読み飛ばす）
  const heredocs: { delimiter: string; strip: boolean }[] = [];
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n" && heredocs.length > 0) {
      i++;
      while (heredocs.length > 0) {
        const doc = heredocs.shift() as { delimiter: string; strip: boolean };
        while (i < text.length) {
          const eol = text.indexOf("\n", i);
          const line = eol < 0 ? text.slice(i) : text.slice(i, eol);
          i = eol < 0 ? text.length : eol + 1;
          if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
        }
      }
      continue;
    }
    if (ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      let j = i + 2;
      const strip = text[j] === "-";
      if (strip) j++;
      while (text[j] === " " || text[j] === "\t") j++;
      let delimiter = "";
      while (j < text.length && !/[\s;&|()<>]/.test(text[j] as string)) {
        const c = text[j] as string;
        if (c === "'" || c === '"') {
          const end = text.indexOf(c, j + 1);
          if (end < 0) break;
          delimiter += text.slice(j + 1, end);
          j = end + 1;
        } else if (c === "\\") {
          delimiter += text[j + 1] ?? "";
          j += 2;
        } else {
          delimiter += c;
          j++;
        }
      }
      if (delimiter) heredocs.push({ delimiter, strip });
      i = j;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findClosingBrace(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface PipelineCounter {
  next: number;
  nextSubshell: number;
}

export function parseShell(input: string): ParseResult {
  return parseWithCounter(input, { next: 1, nextSubshell: 1 });
}

function parseWithCounter(input: string, counter: PipelineCounter): ParseResult {
  const result: ParseResult = { commands: [], ok: true, opaque: false };
  parseInto(input, result, false, counter, undefined, undefined);
  expandShellInvocations(result, counter);
  markAfterCd(result);
  return result;
}

function parseInto(
  input: string,
  out: ParseResult,
  nested: boolean,
  counter: PipelineCounter,
  subshellId: number | undefined,
  parentSubshellId: number | undefined,
): void {
  let words: Word[] = [];
  let redirects: Redirect[] = [];
  let cur = newBuilder();
  let pendingRedirect: { op: string } | null = null;
  let pipelineId: number | undefined;
  // `|` の直後で、次のコマンドがまだ始まっていない間は改行をまたいでも pipelineId を続ける
  let pipeContinuation = false;
  // `|` の直後のコマンドに付ける印（改行をまたいでも保つ）
  let pipedFrom = false;
  const heredocs: { delimiter: string; strip: boolean; quoted: boolean }[] = [];
  // `( ... )` の内側はサブシェル。cd を外側へ漏らさない
  let scopeSubshellId = subshellId;
  let scopeParentSubshellId = parentSubshellId;
  // 現在の AND-OR リスト（単独の `&` でまとめてバックグラウンドにするコマンド群）の先頭
  let listStart = out.commands.length;
  // `&&` / `||` の直後の改行では AND-OR リストを切らない
  let andOrContinuation = false;
  const parenStack: {
    subshellId: number | undefined;
    parentSubshellId: number | undefined;
    listStart: number;
    commandStart: number;
  }[] = [];
  // `{ ... }` は語として解析されるので、開始位置を別に追う
  const braceGroupStarts: number[] = [];
  // 直後の `|` とパイプラインを共有する `{ ... }` の、終端の語を出すコマンドの確定待ち
  let pendingBraceGroup: { start: number; linkId: number } | undefined;
  let i = 0;
  const n = input.length;

  // リダイレクトのターゲット語を、クォートとエスケープを考慮して読み飛ばす。読めなければ -1
  const skipRedirectTarget = (start: number): number => {
    let j = start;
    let any = false;
    while (j < n) {
      const c = input[j] as string;
      if (c === " " || c === "\t" || c === "\n") break;
      if (c === "|" || c === "&" || c === ";" || c === "(" || c === ")" || c === "<" || c === ">") {
        break;
      }
      if (c === "\\") {
        any = true;
        j += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        any = true;
        const quote = c;
        j++;
        while (j < n && input[j] !== quote) {
          if (quote === '"' && input[j] === "\\") j++;
          j++;
        }
        if (j >= n) return -1;
        j++;
        continue;
      }
      any = true;
      j++;
    }
    return any ? j : -1;
  };

  // 現在位置から空白・タブとリダイレクトを飛ばした先が単独の `|`（`||` ではない）か。
  // `( ... ) 2>/dev/null | sh` や `{ ...; } 2>/dev/null | sh` でもグループと後続を関連付ける
  const hasSinglePipeAfter = (from: number): boolean => {
    let j = from;
    for (;;) {
      while (input[j] === " " || input[j] === "\t") j++;
      if (input[j] === "|") return input[j + 1] !== "|";
      const digitsStart = j;
      while (j < n && /[0-9]/.test(input[j] as string)) j++;
      const c = input[j];
      let opLen = 0;
      if (c === ">" || c === "<") {
        const next = input[j + 1];
        if (c === ">" && (next === ">" || next === "|" || next === "&")) opLen = 2;
        else if (c === "<" && next === "<") {
          const third = input[j + 2];
          opLen = third === "<" || third === "-" ? 3 : 2;
        } else if (c === "<" && (next === "&" || next === ">")) opLen = 2;
        else opLen = 1;
      } else if (c === "&" && input[j + 1] === ">" && j === digitsStart) {
        opLen = input[j + 2] === ">" ? 3 : 2;
      }
      if (opLen === 0) return false;
      j += opLen;
      while (input[j] === " " || input[j] === "\t") j++;
      const targetEnd = skipRedirectTarget(j);
      if (targetEnd < 0) return false;
      j = targetEnd;
    }
  };

  const endWord = () => {
    if (!cur.started) return;
    const word: Word = { value: cur.value, dynamic: cur.dynamic, glob: cur.glob };
    const bare = cur.bare;
    cur = newBuilder();
    if (
      !pendingRedirect &&
      !word.dynamic &&
      bare &&
      word.value === "{" &&
      words.every(
        (w) =>
          RESERVED_SEPARATORS.has(w.value) ||
          isAssignment(w) ||
          SIMPLE_WRAPPERS.has(w.value) ||
          w.value.startsWith("-"),
      )
    ) {
      braceGroupStarts.push(out.commands.length);
    } else if (
      !pendingRedirect &&
      !word.dynamic &&
      bare &&
      word.value === "}" &&
      braceGroupStarts.length > 0 &&
      words.every((w) => RESERVED_SEPARATORS.has(w.value) || isAssignment(w))
    ) {
      const braceStart = braceGroupStarts.pop() as number;
      if (hasSinglePipeAfter(i)) {
        pendingBraceGroup = { start: braceStart, linkId: counter.next++ };
      }
    }
    if (pendingRedirect) {
      redirects.push({ op: pendingRedirect.op, target: word });
      pendingRedirect = null;
    } else {
      words.push(word);
    }
  };

  const endCommand = () => {
    endWord();
    if (pendingRedirect) pendingRedirect = null;
    if (words.length > 0 || redirects.length > 0) {
      pipelineId ??= counter.next++;
      const sid = scopeSubshellId;
      const pid = scopeParentSubshellId;
      const command: SimpleCommand = {
        words,
        redirects,
        nested,
        ...(sid !== undefined ? { subshellId: sid } : {}),
        ...(pid !== undefined ? { parentSubshellId: pid } : {}),
        afterCd: false,
        pipelineId,
        ...(pipedFrom ? { pipedFrom: true } : {}),
      };
      out.commands.push(command);
      if (pendingBraceGroup) {
        const { start, linkId } = pendingBraceGroup;
        pendingBraceGroup = undefined;
        for (let k = start; k < out.commands.length; k++) {
          (out.commands[k] as SimpleCommand).pipelineId = linkId;
        }
        pipelineId = linkId;
      }
      pipeContinuation = false;
      pipedFrom = false;
      andOrContinuation = false;
    }
    words = [];
    redirects = [];
  };

  const addSubstitution = (inner: string, raw: string) => {
    cur.started = true;
    cur.dynamic = true;
    cur.bare = false;
    cur.value += raw;
    const id = counter.nextSubshell++;
    parseInto(inner, out, true, counter, id, scopeSubshellId);
  };

  while (i < n) {
    const ch = input[i] as string;

    if (ch === " " || ch === "\t") {
      endWord();
      i++;
      continue;
    }

    if ((ch === "<" || ch === ">") && input[i + 1] === "(") {
      // プロセス置換（`bash <(curl ...)` など）は静的に判定できない
      out.opaque = true;
      i += 2;
      continue;
    }

    if (ch === "\n") {
      endCommand();
      if (!pipeContinuation) pipelineId = undefined;
      if (!pipeContinuation && !andOrContinuation) listStart = out.commands.length;
      i++;
      // ヒアドキュメントの本体を読み飛ばす
      while (heredocs.length > 0) {
        const doc = heredocs.shift() as { delimiter: string; strip: boolean; quoted: boolean };
        let found = false;
        while (i < n) {
          const eol = input.indexOf("\n", i);
          const line = eol < 0 ? input.slice(i) : input.slice(i, eol);
          i = eol < 0 ? n : eol + 1;
          const cmp = doc.strip ? line.replace(/^\t+/, "") : line;
          if (cmp === doc.delimiter) {
            found = true;
            break;
          }
        }
        if (!found) out.ok = false;
      }
      continue;
    }

    if (ch === "\\") {
      if (input[i + 1] === "\n") {
        i += 2;
        continue;
      }
      cur.started = true;
      cur.bare = false;
      cur.value += input[i + 1] ?? "";
      i += 2;
      continue;
    }

    if (ch === "#" && !cur.started) {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }

    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      if (end < 0) {
        out.ok = false;
        return;
      }
      cur.started = true;
      cur.bare = false;
      cur.value += input.slice(i + 1, end);
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      cur.started = true;
      cur.bare = false;
      i++;
      let closed = false;
      while (i < n) {
        const c = input[i] as string;
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        if (c === "\\") {
          const next = input[i + 1] ?? "";
          if (next === "$" || next === "`" || next === '"' || next === "\\") {
            cur.value += next;
          } else if (next === "\n") {
            // 継続行
          } else {
            cur.value += c + next;
          }
          i += 2;
          continue;
        }
        if (c === "$" && input[i + 1] === "(") {
          const close = findClosingParen(input, i + 1);
          if (close < 0) {
            out.ok = false;
            return;
          }
          addSubstitution(input.slice(i + 2, close), input.slice(i, close + 1));
          i = close + 1;
          continue;
        }
        if (c === "`") {
          const close = input.indexOf("`", i + 1);
          if (close < 0) {
            out.ok = false;
            return;
          }
          addSubstitution(input.slice(i + 1, close), input.slice(i, close + 1));
          i = close + 1;
          continue;
        }
        if (c === "$" && /[A-Za-z_{0-9@*#?!-]/.test(input[i + 1] ?? "")) {
          cur.dynamic = true;
          if (input[i + 1] === "{") {
            const close = findClosingBrace(input, i + 1);
            if (close < 0) {
              out.ok = false;
              return;
            }
            cur.value += input.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        cur.value += c;
        i++;
      }
      if (!closed) {
        out.ok = false;
        return;
      }
      continue;
    }

    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      if (close < 0) {
        out.ok = false;
        return;
      }
      addSubstitution(input.slice(i + 1, close), input.slice(i, close + 1));
      i = close + 1;
      continue;
    }

    if (ch === "$") {
      const next = input[i + 1] ?? "";
      if (next === "(") {
        const close = findClosingParen(input, i + 1);
        if (close < 0) {
          out.ok = false;
          return;
        }
        addSubstitution(input.slice(i + 2, close), input.slice(i, close + 1));
        i = close + 1;
        continue;
      }
      if (next === "{") {
        const close = findClosingBrace(input, i + 1);
        if (close < 0) {
          out.ok = false;
          return;
        }
        cur.started = true;
        cur.dynamic = true;
        cur.value += input.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      if (next === "'") {
        const end = input.indexOf("'", i + 2);
        if (end < 0) {
          out.ok = false;
          return;
        }
        cur.started = true;
        cur.dynamic = true;
        cur.value += input.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      if (/[A-Za-z_0-9@*#?!-]/.test(next)) {
        cur.started = true;
        cur.dynamic = true;
        let j = i + 1;
        if (/[A-Za-z_]/.test(next)) {
          while (j < n && /[A-Za-z_0-9]/.test(input[j] as string)) j++;
        } else {
          j = i + 2;
        }
        cur.value += input.slice(i, j);
        i = j;
        continue;
      }
      cur.started = true;
      cur.value += "$";
      i++;
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      // `&>` と `>&` はリダイレクトとして扱う
      if (ch === "&" && input[i + 1] === ">") {
        endWord();
        let op = "&>";
        i += 2;
        if (input[i] === ">") {
          op = "&>>";
          i++;
        }
        pendingRedirect = { op };
        continue;
      }
      if (ch === "(") {
        endCommand();
        pipelineId = undefined;
        pipeContinuation = false;
        pipedFrom = false;
        const groupStart = out.commands.length;
        parenStack.push({
          subshellId: scopeSubshellId,
          parentSubshellId: scopeParentSubshellId,
          listStart,
          commandStart: groupStart,
        });
        const parent = scopeSubshellId;
        scopeSubshellId = counter.nextSubshell++;
        scopeParentSubshellId = parent;
        listStart = groupStart;
        andOrContinuation = false;
        i++;
        continue;
      }
      if (ch === ")") {
        endCommand();
        pipelineId = undefined;
        pipeContinuation = false;
        pipedFrom = false;
        const prev = parenStack.pop();
        const groupStart = prev?.commandStart ?? out.commands.length;
        if (prev) {
          scopeSubshellId = prev.subshellId;
          scopeParentSubshellId = prev.parentSubshellId;
          listStart = prev.listStart;
        }
        // `( ... )` は右辺のコマンドなので、グループの後ろで AND-OR リストを続けない
        andOrContinuation = false;
        if (hasSinglePipeAfter(i + 1)) {
          const linkId = counter.next++;
          for (let k = groupStart; k < out.commands.length; k++) {
            (out.commands[k] as SimpleCommand).pipelineId = linkId;
          }
          pipelineId = linkId;
        }
        i++;
        continue;
      }
      if (ch === "&" && input[i + 1] !== "&") {
        // `cmd &` は AND-OR リスト全体をサブシェルで動かす。リスト内の cd を外側へ漏らさない
        const bgId = counter.nextSubshell++;
        const bgParent = scopeSubshellId;
        endCommand();
        for (let k = listStart; k < out.commands.length; k++) {
          const c = out.commands[k] as SimpleCommand;
          if (c.subshellId === scopeSubshellId) {
            // このスコープの直接のコマンドは、バックグラウンドのサブシェルへ移す
            c.subshellId = bgId;
            if (bgParent !== undefined) c.parentSubshellId = bgParent;
            else delete c.parentSubshellId;
          } else if (c.parentSubshellId === scopeSubshellId) {
            // このスコープ内で作られた入れ子の `( )` / `$( )` は、親だけをバックグラウンドへ付け替える
            c.parentSubshellId = bgId;
          }
        }
        listStart = out.commands.length;
        andOrContinuation = false;
        pipelineId = undefined;
        pipeContinuation = false;
        pipedFrom = false;
        i++;
        continue;
      }
      const isPipe = ch === "|" && input[i + 1] !== "|";
      const isAndOr = (ch === "&" && input[i + 1] === "&") || (ch === "|" && input[i + 1] === "|");
      endCommand();
      i++;
      if ((ch === "&" || ch === "|") && input[i] === ch) i++;
      else if (ch === "|" && input[i] === "&") i++;
      else if (ch === ";" && input[i] === ";") i++;
      if (isPipe) {
        pipeContinuation = true;
        pipedFrom = true;
        andOrContinuation = false;
      } else {
        pipelineId = undefined;
        pipeContinuation = false;
        pipedFrom = false;
        if (isAndOr) {
          andOrContinuation = true;
        } else {
          listStart = out.commands.length;
          andOrContinuation = false;
        }
      }
      continue;
    }

    if (ch === ">" || ch === "<") {
      // 直前の語が数字だけなら、ファイル記述子の指定として捨てる
      if (cur.started && /^[0-9]+$/.test(cur.value) && !cur.dynamic) cur = newBuilder();
      else endWord();
      let op = ch;
      i++;
      if (ch === ">" && (input[i] === ">" || input[i] === "|" || input[i] === "&")) {
        op += input[i];
        i++;
      } else if (ch === "<" && input[i] === "<") {
        op += "<";
        i++;
        if (input[i] === "<") {
          op += "<";
          i++;
        } else if (input[i] === "-") {
          op += "-";
          i++;
        }
      } else if (ch === "<" && input[i] === "&") {
        op += "&";
        i++;
      }
      if (op === "<<" || op === "<<-") {
        // 区切り語を読む
        while (input[i] === " " || input[i] === "\t") i++;
        let delimiter = "";
        let quoted = false;
        while (i < n && !/[\s;&|()<>]/.test(input[i] as string)) {
          const c = input[i] as string;
          if (c === "'" || c === '"') {
            quoted = true;
            const end = input.indexOf(c, i + 1);
            if (end < 0) {
              out.ok = false;
              return;
            }
            delimiter += input.slice(i + 1, end);
            i = end + 1;
            continue;
          }
          if (c === "\\") {
            quoted = true;
            delimiter += input[i + 1] ?? "";
            i += 2;
            continue;
          }
          delimiter += c;
          i++;
        }
        heredocs.push({ delimiter, strip: op === "<<-", quoted });
        continue;
      }
      if (op === ">&" || op === "<&") {
        // `2>&1` のような複製。対象は読み取り・書き込みの先ではない
        while (input[i] === " " || input[i] === "\t") i++;
        while (i < n && /[0-9-]/.test(input[i] as string)) i++;
        continue;
      }
      pendingRedirect = { op };
      continue;
    }

    // 通常の文字
    cur.started = true;
    if (ch === "*" || ch === "?" || ch === "[") cur.glob = true;
    if (ch === "{" && /\{[^}]*[,.][^}]*\}/.test(input.slice(i))) cur.glob = true;
    cur.value += ch;
    i++;
  }
  if (heredocs.length > 0) out.ok = false;
  endCommand();
}

/** 先頭の予約語・代入を除いた、実際のコマンド名と引数 */
export interface Invocation {
  name: string;
  args: Word[];
  redirects: Redirect[];
  nested: boolean;
  /** コマンド置換・バッククォートごとの識別子（cwd の変更が外側に漏れないサブシェル） */
  subshellId?: number;
  /** 入れ子のコマンド置換のとき、外側のサブシェルの識別子 */
  parentSubshellId?: number;
  afterCd: boolean;
  /** `xargs` などを経由した(引数が実行時に決まる) */
  viaXargs: boolean;
  /** 同じパイプライン（単独の `|` / `|&` でつながれたコマンド）で共有する id */
  pipelineId?: number;
  /** 単独の `|` / `|&` の直後のコマンド（標準入力をパイプから受け取る） */
  pipedFrom?: boolean;
  /** `env -C <dir>` / `env --chdir=<dir>` の移動先（そのコマンドだけの cwd） */
  cwdWord?: Word;
}

const WRAPPERS_WITH_OPTIONS: Record<string, { optionsWithValue: string[] }> = {
  env: { optionsWithValue: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"] },
  nice: { optionsWithValue: ["-n", "--adjustment"] },
  ionice: { optionsWithValue: ["-c", "-n", "-p"] },
  timeout: { optionsWithValue: ["-s", "--signal", "-k", "--kill-after"] },
  stdbuf: { optionsWithValue: ["-i", "-o", "-e"] },
};
const SIMPLE_WRAPPERS = new Set([
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "setsid",
  "unbuffer",
]);

function isAssignment(word: Word): boolean {
  return /^[A-Za-z_][A-Za-z_0-9]*=/.test(word.value) && !word.value.startsWith("=");
}

/** 1 つのコマンドから、ラッパー(env、nohup、time、xargs など)を外した呼び出しを求める */
export function toInvocation(cmd: SimpleCommand): Invocation | null {
  let words = cmd.words;
  let viaXargs = false;
  let cwdWord: Word | undefined;
  for (let guard = 0; guard < 12; guard++) {
    // 先頭の代入と予約語
    while (
      words.length > 0 &&
      (isAssignment(words[0] as Word) || RESERVED_SEPARATORS.has((words[0] as Word).value))
    ) {
      words = words.slice(1);
    }
    if (words.length === 0) {
      if (cmd.redirects.length === 0) return null;
      // `{ ...; } > file` や `> file` のようなリダイレクトだけのコマンドも、
      // リダイレクト先を検査できるように空の名前で返す
      return {
        name: "",
        args: [],
        redirects: cmd.redirects,
        nested: cmd.nested,
        ...(cmd.subshellId !== undefined ? { subshellId: cmd.subshellId } : {}),
        ...(cmd.parentSubshellId !== undefined ? { parentSubshellId: cmd.parentSubshellId } : {}),
        afterCd: cmd.afterCd,
        viaXargs,
        pipelineId: cmd.pipelineId,
        pipedFrom: cmd.pipedFrom,
      };
    }
    const first = words[0] as Word;
    const name = first.value;
    if (SIMPLE_WRAPPERS.has(name)) {
      words = words.slice(1);
      // `command -v` / `-V` はコマンドの存在確認だけで、後ろの語を実行しない
      if (name === "command") {
        const opt = (words[0] as Word | undefined)?.value ?? "";
        if (/^-[A-Za-z]*[vV][A-Za-z]*$/.test(opt)) return null;
      }
      // `time -p`、`command -p` のようなオプションを読み飛ばす
      while (words.length > 0 && (words[0] as Word).value.startsWith("-")) words = words.slice(1);
      continue;
    }
    if (name === "xargs") {
      viaXargs = true;
      words = words.slice(1);
      while (words.length > 0 && (words[0] as Word).value.startsWith("-")) {
        const opt = (words[0] as Word).value;
        words = words.slice(["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a"].includes(opt) ? 2 : 1);
      }
      continue;
    }
    const spec = WRAPPERS_WITH_OPTIONS[name];
    if (spec) {
      words = words.slice(1);
      while (words.length > 0) {
        const w = (words[0] as Word).value;
        if (name === "env" && (w === "-C" || w === "--chdir")) {
          if (words[1]) cwdWord = words[1];
          words = words.slice(2);
        } else if (name === "env" && w.startsWith("--chdir=")) {
          cwdWord = { ...(words[0] as Word), value: w.slice("--chdir=".length) };
          words = words.slice(1);
        } else if (w.startsWith("-") && w !== "-") {
          words = words.slice(spec.optionsWithValue.includes(w) ? 2 : 1);
        } else if (isAssignment(words[0] as Word)) {
          words = words.slice(1);
        } else if (name === "timeout" && /^[0-9.]+[smhd]?$/.test(w)) {
          words = words.slice(1);
          break;
        } else if (name === "nice" || name === "ionice") {
          break;
        } else {
          break;
        }
      }
      continue;
    }
    if (name === "nix") {
      // `nix --option value develop -c <cmd>` / `nix shell <pkg> -c <cmd>` の内側を解析する
      const subIdx = words.findIndex(
        (w, i) => i > 0 && (w.value === "develop" || w.value === "shell"),
      );
      if (subIdx > 0) {
        const commandIdx = words.findIndex(
          (w, i) => i > subIdx && (w.value === "-c" || w.value === "--command"),
        );
        if (commandIdx > subIdx && commandIdx < words.length - 1) {
          words = words.slice(commandIdx + 1);
          continue;
        }
      }
    }
    if (name === "direnv") {
      // `direnv exec <dir> <cmd>` の内側を解析する
      if (words[1]?.value === "exec" && words.length > 3) {
        words = words.slice(3);
        continue;
      }
    }
    // パスつきの呼び出し(/usr/bin/rm)は、基本名で見る
    const base = name.includes("/") ? (name.split("/").pop() as string) : name;
    return {
      name: base,
      args: words.slice(1),
      redirects: cmd.redirects,
      nested: cmd.nested,
      ...(cmd.subshellId !== undefined ? { subshellId: cmd.subshellId } : {}),
      ...(cmd.parentSubshellId !== undefined ? { parentSubshellId: cmd.parentSubshellId } : {}),
      afterCd: cmd.afterCd,
      viaXargs,
      pipelineId: cmd.pipelineId,
      pipedFrom: cmd.pipedFrom,
      ...(cwdWord ? { cwdWord } : {}),
    };
  }
  return null;
}

export function invocations(parsed: ParseResult): Invocation[] {
  const out: Invocation[] = [];
  for (const cmd of parsed.commands) {
    const inv = toInvocation(cmd);
    if (inv) out.push(inv);
  }
  return out;
}

/** `bash -c '...'` と `eval` の中身を、元のコマンドの位置に展開する */
function expandShellInvocations(parsed: ParseResult, counter: PipelineCounter): void {
  const expandInner = (
    inner: ParseResult,
    owner: SimpleCommand,
    isolateShell = false,
  ): SimpleCommand[] => {
    if (!inner.ok) parsed.ok = false;
    if (inner.opaque) parsed.opaque = true;
    const ownerSubshellId = owner.subshellId;
    // `sh -c` は子プロセスなので、内側の cd を外側へ漏らさないよう新しいサブシェルにする
    const scopeSubshellId = isolateShell ? counter.nextSubshell++ : ownerSubshellId;
    // eval は現在のサブシェルを引き継ぐので、親も元のコマンドと同じにする（自己参照にしない）
    const directParentSubshellId = isolateShell ? ownerSubshellId : owner.parentSubshellId;
    const mapped = inner.commands.map((c) => {
      if (c.subshellId === undefined) {
        if (scopeSubshellId === undefined) return { ...c, nested: true };
        return {
          ...c,
          nested: true,
          subshellId: scopeSubshellId,
          ...(directParentSubshellId !== undefined
            ? { parentSubshellId: directParentSubshellId }
            : {}),
        };
      }
      // 内側で新しく作られたコマンド置換は、展開元のサブシェルを親にする
      return {
        ...c,
        nested: true,
        ...(c.parentSubshellId === undefined && scopeSubshellId !== undefined
          ? { parentSubshellId: scopeSubshellId }
          : {}),
      };
    });
    // 中身が空、または外側にリダイレクトがあるときは、元のコマンドを残して
    // リダイレクト先を checkSecretsBash / checkProtectedBash に検査させる
    if (mapped.length === 0) return [owner];
    if (owner.redirects.length > 0) return [owner, ...mapped];
    return mapped;
  };
  const expanded: SimpleCommand[] = [];
  for (const cmd of parsed.commands) {
    const inv = toInvocation(cmd);
    if (!inv) {
      expanded.push(cmd);
      continue;
    }
    if (inv.name === "eval") {
      // 引数に動的な語が含まれるときだけ中身を判定できない。静的な eval は中身を再帰的に解析する
      const args = inv.args[0]?.value === "--" ? inv.args.slice(1) : inv.args;
      if (args.some((w) => w.dynamic)) {
        parsed.opaque = true;
        expanded.push(cmd);
        continue;
      }
      const text = args.map((w) => w.value).join(" ");
      expanded.push(...expandInner(parseWithCounter(text, counter), cmd));
      continue;
    }
    if (SHELLS.has(inv.name)) {
      const idx = inv.args.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
      if (idx < 0) {
        expanded.push(cmd);
        continue;
      }
      let body = inv.args[idx + 1];
      if (body?.value === "--") body = inv.args[idx + 2];
      if (!body) {
        expanded.push(cmd);
        continue;
      }
      if (body.dynamic) {
        parsed.opaque = true;
        expanded.push(cmd);
        continue;
      }
      expanded.push(...expandInner(parseWithCounter(body.value, counter), cmd, true));
      continue;
    }
    expanded.push(cmd);
  }
  parsed.commands = expanded;
}

function markAfterCd(parsed: ParseResult): void {
  const parentOf = new Map<number, number | undefined>();
  for (const cmd of parsed.commands) {
    if (cmd.subshellId !== undefined && !parentOf.has(cmd.subshellId)) {
      parentOf.set(cmd.subshellId, cmd.parentSubshellId);
    }
  }
  const seen = new Map<number, boolean>();
  let outerSeen = false;
  const seenFor = (id: number | undefined): boolean => {
    if (id === undefined) return outerSeen;
    if (seen.has(id)) return seen.get(id) as boolean;
    const parent = parentOf.get(id);
    const value = parent === undefined ? outerSeen : seenFor(parent);
    seen.set(id, value);
    return value;
  };
  for (const cmd of parsed.commands) {
    const id = cmd.subshellId;
    const inherited = seenFor(id);
    cmd.afterCd = cmd.afterCd || inherited;
    const inv = toInvocation(cmd);
    if (inv && CD_COMMANDS.has(inv.name)) {
      if (id === undefined) outerSeen = true;
      else seen.set(id, true);
    } else if (id !== undefined) {
      seen.set(id, inherited);
    }
  }
}

/** 語の値を、`~` と既知の環境変数だけ展開して返す。展開できない動的な語は null */
export function expandWord(word: Word, env: { home: string; tmpdir: string }): string | null {
  let value = word.value;
  if (word.dynamic) {
    // `$TMPDIR`、`${TMPDIR}`、`$HOME`、`${HOME}` だけは、先頭にある場合に限って許可する
    const m = /^\$(\{)?(TMPDIR|HOME)(\})?(\/.*)?$/.exec(value);
    if (!m || Boolean(m[1]) !== Boolean(m[3])) return null;
    const base = m[2] === "HOME" ? env.home : env.tmpdir;
    value = base + (m[4] ?? "");
    if (/[$`]/.test(value)) return null;
  }
  if (value === "~") return env.home;
  if (value.startsWith("~/")) return env.home + value.slice(1);
  if (value.startsWith("~")) return null; // ~user は判定できない
  return value;
}
