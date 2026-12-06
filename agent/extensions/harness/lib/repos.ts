import type { Dirent } from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { resolveDir } from "../guards/paths.ts";

/** 決まったリポジトリ */
export interface RepoChoice {
  /** 決まったリポジトリのルート（絶対パス）。決められなければ null */
  root: string | null;
  /** 配下で見つかったリポジトリ（決められなかったときに候補として見せる） */
  candidates: string[];
  /** 決められなかった理由（利用者向けの 1 文。直し方を含める） */
  reason: string | null;
}

/** dir 自身がリポジトリのルートか（`.git` を持つか） */
function hasGitDir(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

/** 探索で見ない名前か（`node_modules` と、名前が `.` で始まるもの） */
function isSkippedName(name: string): boolean {
  return name === "node_modules" || name.startsWith(".");
}

/**
 * dir の配下（最大 depth 階層まで）の、`.git` を持つディレクトリを返す（絶対パス、辞書順）。
 * dir 自身は含めない。見つけたリポジトリの内側には降りない（入れ子は見ない）。
 * シンボリックリンクのディレクトリは降りない。depth の既定は 3（dir の直下を 1 とする）。
 */
export function findReposUnder(dir: string, depth = 3): string[] {
  const found: string[] = [];
  /** current の子（level 階層目）を見る。level は dir の直下を 1 とする */
  const walk = (current: string, level: number) => {
    if (level > depth) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      // 読めないディレクトリ（権限が無い・消えた等）は見ない
      return;
    }
    for (const entry of entries) {
      // シンボリックリンクは isDirectory() が false なので、降りずに飛ばす
      if (!entry.isDirectory() || isSkippedName(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (hasGitDir(full)) {
        // リポジトリの内側（入れ子）は見ない
        found.push(full);
        continue;
      }
      walk(full, level + 1);
    }
  };
  walk(dir, 1);
  return found.sort();
}

export interface ChooseRepoOptions {
  /** セッションの cwd */
  cwd: string;
  /** ツールの引数 path（未指定は undefined。空文字は未指定と同じ扱い） */
  path?: string | undefined;
  home: string;
  /** dir のリポジトリのルート（git rev-parse --show-toplevel）。リポジトリの外・存在しないディレクトリは null */
  toplevel: (dir: string) => Promise<string | null>;
  /** 配下のリポジトリの探索（テストで差し替えられるよう注入する。既定は findReposUnder） */
  findRepos?: (dir: string) => string[];
}

/** 対象リポジトリのルートを決める。決められないときは、理由と候補を返す（例外は投げない） */
export async function chooseRepo(o: ChooseRepoOptions): Promise<RepoChoice> {
  const findRepos = o.findRepos ?? ((dir: string) => findReposUnder(dir));
  /** toplevel は失敗（例外）を null として扱う */
  const toplevel = async (dir: string): Promise<string | null> => {
    try {
      return (await o.toplevel(dir)) || null;
    } catch {
      return null;
    }
  };

  // 1. path があれば、そのディレクトリ（`~` 展開・cwd 相対）を対象にする
  const raw = o.path;
  if (raw !== undefined && raw !== "") {
    const dir = resolveDir(o.cwd, raw, o.home);
    const root = await toplevel(dir);
    if (root) return { root, candidates: [], reason: null };
    return {
      root: null,
      candidates: [],
      reason:
        `指定したパス(${dir})は git のリポジトリの中ではありません。` +
        "path には、リポジトリのルートか、その内側のディレクトリを指定してください。",
    };
  }

  // 2. path が無く、cwd がリポジトリの中なら、そのルート
  const cwdRoot = await toplevel(o.cwd);
  if (cwdRoot) return { root: cwdRoot, candidates: [], reason: null };

  // 3. cwd の配下から探す
  let repos: string[];
  try {
    repos = findRepos(o.cwd);
  } catch {
    // 探索に失敗しても落とさない（見つからなかったものとして扱う）
    repos = [];
  }
  repos = [...repos].sort();

  const only = repos[0];
  if (repos.length === 1 && only !== undefined) {
    return { root: only, candidates: [], reason: null };
  }
  if (repos.length === 0) {
    return {
      root: null,
      candidates: [],
      reason:
        `git のリポジトリの外です。cwd(${o.cwd}) の配下にもリポジトリが見つかりませんでした。` +
        "リポジトリのディレクトリで pi を起動するか、path で対象のリポジトリを指定してください。",
    };
  }
  return {
    root: null,
    candidates: repos,
    reason:
      `cwd(${o.cwd}) の配下に複数のリポジトリがあります。path で対象を指定してください` +
      "（path にはリポジトリのルートか、その内側のディレクトリを指定します）。候補:\n" +
      repos.map((repo) => `- ${repo}`).join("\n"),
  };
}
