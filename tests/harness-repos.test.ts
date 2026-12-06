import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { chooseRepo, findReposUnder } from "../agent/extensions/harness/lib/repos.ts";

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "harness-repos-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

/** `.git` ディレクトリを持つディレクトリ（リポジトリのつもり。git init はしない） */
function makeRepo(dir: string): string {
  mkdirSync(path.join(dir, ".git"), { recursive: true });
  return dir;
}

test("findReposUnder: 深さ 1〜3 のリポジトリを返し、深さ 4・node_modules・隠しディレクトリ・入れ子・リンク先は見ない", () => {
  const root = mkdtempSync(path.join(tmpRoot, "tree-"));
  const d1 = makeRepo(path.join(root, "d1"));
  const d2 = makeRepo(path.join(root, "x", "d2"));
  const d3 = makeRepo(path.join(root, "x", "y", "d3"));
  // 深さ 4 は既定の深さ 3 では見つからない
  makeRepo(path.join(root, "p", "q", "r", "d4"));
  // node_modules と、名前が . で始まるディレクトリは見ない
  makeRepo(path.join(root, "node_modules", "nm"));
  makeRepo(path.join(root, "x", "node_modules", "nm2"));
  makeRepo(path.join(root, ".hidden", "h"));
  // リポジトリの内側の入れ子は、外側だけ返す
  makeRepo(path.join(d1, "inner"));
  // シンボリックリンクのディレクトリは降りない
  const external = mkdtempSync(path.join(tmpRoot, "external-"));
  makeRepo(path.join(external, "symrepo"));
  symlinkSync(external, path.join(root, "link"));

  assert.deepEqual(findReposUnder(root), [d1, d2, d3]);

  // depth を明示すると、その階層までだけを見る
  assert.deepEqual(findReposUnder(root, 1), [d1]);
  assert.deepEqual(findReposUnder(root, 0), []);
});

test("findReposUnder: リポジトリが無ければ空", () => {
  const root = mkdtempSync(path.join(tmpRoot, "empty-"));
  mkdirSync(path.join(root, "a", "b"), { recursive: true });
  assert.deepEqual(findReposUnder(root), []);
  // 存在しないディレクトリでも例外は投げない
  assert.deepEqual(findReposUnder(path.join(root, "nope")), []);
});

/** `dir` → ルートの対応表で toplevel を差し替える */
function toplevelOf(map: Record<string, string>) {
  const calls: string[] = [];
  const fn = async (dir: string): Promise<string | null> => {
    calls.push(dir);
    return map[dir] ?? null;
  };
  return { fn, calls };
}

/** 呼ばれたらテストを失敗させる findRepos */
function noFindRepos(): (dir: string) => string[] {
  return (dir) => {
    throw new Error(`findRepos を呼んではいけない: ${dir}`);
  };
}

test("chooseRepo: path の指定（cwd 相対・`~` 展開・絶対）でルートが決まり、配下は探さない", async () => {
  const options = { cwd: "/work", home: "/home/u", findRepos: noFindRepos() };

  const relative = toplevelOf({ "/work/proj": "/work/proj" });
  assert.deepEqual(await chooseRepo({ ...options, path: "proj", toplevel: relative.fn }), {
    root: "/work/proj",
    candidates: [],
    reason: null,
  });
  assert.deepEqual(relative.calls, ["/work/proj"]);

  const home = toplevelOf({ "/home/u/dev/app": "/home/u/dev/app" });
  assert.deepEqual(await chooseRepo({ ...options, path: "~/dev/app", toplevel: home.fn }), {
    root: "/home/u/dev/app",
    candidates: [],
    reason: null,
  });

  const absolute = toplevelOf({ "/abs/app/src": "/abs/app" });
  assert.deepEqual(await chooseRepo({ ...options, path: "/abs/app/src", toplevel: absolute.fn }), {
    // リポジトリの内側を指定しても、ルートが返る
    root: "/abs/app",
    candidates: [],
    reason: null,
  });
});

test("chooseRepo: path がリポジトリでなければ、展開後のパスと直し方を理由にする", async () => {
  const { fn } = toplevelOf({});
  const choice = await chooseRepo({
    cwd: "/work",
    path: "~/nope",
    home: "/home/u",
    toplevel: fn,
    findRepos: noFindRepos(),
  });
  assert.deepEqual(choice.candidates, []);
  assert.equal(choice.root, null);
  assert.ok(choice.reason?.includes("/home/u/nope"), choice.reason ?? "");
  assert.ok(choice.reason?.includes("git のリポジトリの中ではありません"), choice.reason ?? "");
  assert.ok(choice.reason?.includes("path には"), choice.reason ?? "");
});

test("chooseRepo: path が空文字なら未指定と同じ（cwd の配下を探す）", async () => {
  const { fn, calls } = toplevelOf({});
  const choice = await chooseRepo({
    cwd: "/work",
    path: "",
    home: "/home/u",
    toplevel: fn,
    findRepos: () => ["/work/a"],
  });
  assert.equal(choice.root, "/work/a");
  assert.equal(choice.candidates.length, 0);
  assert.deepEqual(calls, ["/work"]);
});

test("chooseRepo: cwd がリポジトリの中なら、そのルート", async () => {
  const { fn } = toplevelOf({ "/work/proj/src": "/work/proj" });
  const choice = await chooseRepo({
    cwd: "/work/proj/src",
    home: "/home/u",
    toplevel: fn,
    findRepos: noFindRepos(),
  });
  assert.deepEqual(choice, { root: "/work/proj", candidates: [], reason: null });
});

test("chooseRepo: cwd がリポジトリでなく、配下に 1 件だけあればそのルート", async () => {
  const { fn, calls } = toplevelOf({});
  const choice = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: fn,
    findRepos: (dir) => {
      assert.equal(dir, "/work");
      return ["/work/repo"];
    },
  });
  assert.deepEqual(choice, { root: "/work/repo", candidates: [], reason: null });
  assert.deepEqual(calls, ["/work"]);
});

test("chooseRepo: 配下にリポジトリが無ければ、cwd と直し方を理由にする", async () => {
  const { fn } = toplevelOf({});
  const choice = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: fn,
    findRepos: () => [],
  });
  assert.equal(choice.root, null);
  assert.deepEqual(choice.candidates, []);
  assert.ok(choice.reason?.includes("git のリポジトリの外です"), choice.reason ?? "");
  assert.ok(choice.reason?.includes("cwd(/work)"), choice.reason ?? "");
  assert.ok(choice.reason?.includes("見つかりませんでした"), choice.reason ?? "");
});

test("chooseRepo: 配下に複数あれば、辞書順の候補と理由を返す", async () => {
  const { fn } = toplevelOf({});
  const choice = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: fn,
    // 順序を入れ替えて渡しても、辞書順にそろえる
    findRepos: () => ["/work/b", "/work/a"],
  });
  assert.equal(choice.root, null);
  assert.deepEqual(choice.candidates, ["/work/a", "/work/b"]);
  assert.ok(choice.reason?.includes("複数のリポジトリがあります"), choice.reason ?? "");
  assert.ok(choice.reason?.includes("候補:\n- /work/a\n- /work/b"), choice.reason ?? "");
});

test("chooseRepo: toplevel が例外・空文字を返しても落ちない（null と同じ扱い）", async () => {
  const thrown = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: async () => {
      throw new Error("git が無い");
    },
    findRepos: () => ["/work/a", "/work/b"],
  });
  assert.equal(thrown.root, null);
  assert.deepEqual(thrown.candidates, ["/work/a", "/work/b"]);

  const empty = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: async () => "",
    findRepos: () => [],
  });
  assert.equal(empty.root, null);
  assert.ok(empty.reason !== null);
});

test("chooseRepo: 探索が例外を投げても、見つからなかったものとして理由を返す", async () => {
  const choice = await chooseRepo({
    cwd: "/work",
    home: "/home/u",
    toplevel: async () => null,
    findRepos: () => {
      throw new Error("読めない");
    },
  });
  assert.equal(choice.root, null);
  assert.deepEqual(choice.candidates, []);
  assert.ok(choice.reason?.includes("cwd(/work)"), choice.reason ?? "");
});

test("chooseRepo: findRepos を省くと既定の探索で配下のリポジトリを見つける", async () => {
  const dir = mkdtempSync(path.join(tmpRoot, "choose-"));
  const repo = makeRepo(path.join(dir, "proj"));
  const choice = await chooseRepo({
    cwd: dir,
    home: "/home/u",
    toplevel: async () => null,
  });
  assert.deepEqual(choice, { root: repo, candidates: [], reason: null });
});
