import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "agent/skills/git-pull/pull.sh");
const dirs: string[] = [];
// 手元の git 設定（init.defaultBranch・署名など）に結果を左右されないようにする
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "git-pull-test-"));
  dirs.push(dir);
  return dir;
}

function gitIn(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function runPull(cwd: string, home: string) {
  return spawnSync("bash", [script], {
    cwd,
    env: { ...env, HOME: home },
    encoding: "utf8",
  });
}

const rejected = /ホームディレクトリやその上位では実行しない/;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("ホームディレクトリ自身が git リポジトリでも拒否する", () => {
  const home = tempDir();
  gitIn(home, "init", "-q", "-b", "main");
  gitIn(home, "commit", "-q", "--allow-empty", "-m", "init");
  const r = runPull(home, home);
  assert.equal(r.status, 1);
  assert.match(r.stdout, rejected);
  // update_repo に進まない（ブランチ名などの結果を出さない）
  assert.doesNotMatch(r.stdout, /^[-=✓] /m);
});

test("ホームディレクトリの上位（git リポジトリでも）は拒否する", () => {
  const parent = tempDir();
  gitIn(parent, "init", "-q", "-b", "main");
  gitIn(parent, "commit", "-q", "--allow-empty", "-m", "init");
  const home = path.join(parent, "home");
  mkdirSync(home);
  const r = runPull(parent, home);
  assert.equal(r.status, 1);
  assert.match(r.stdout, rejected);
  assert.doesNotMatch(r.stdout, /^[-=✓] /m);
});

test("ホームディレクトリの内側のリポジトリは拒否せずに更新する", () => {
  const home = tempDir();
  const remote = path.join(home, "origin.git");
  const work = path.join(home, "projects", "app");
  const seed = tempDir();

  // origin（bare）を作り、初期コミットを push する
  gitIn(seed, "init", "-q", "-b", "main");
  gitIn(seed, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(remote);
  gitIn(remote, "init", "-q", "--bare", "-b", "main");
  gitIn(seed, "remote", "add", "origin", remote);
  gitIn(seed, "push", "-q", "-u", "origin", "main");

  // ホームの内側に clone する
  mkdirSync(path.dirname(work), { recursive: true });
  const clone = spawnSync("git", ["clone", "-q", remote, work], { env, encoding: "utf8" });
  assert.equal(clone.status, 0, clone.stderr);

  const r = runPull(work, home);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, rejected);
  assert.match(r.stdout, /= app: main は既に最新/);
});

test("fetch に失敗したリポジトリがあると終了コード 1 になる", () => {
  const home = tempDir();
  const remote = path.join(home, "origin.git");
  const work = path.join(home, "projects", "app");
  const seed = tempDir();
  gitIn(seed, "init", "-q", "-b", "main");
  gitIn(seed, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(remote);
  gitIn(remote, "init", "-q", "--bare", "-b", "main");
  gitIn(seed, "remote", "add", "origin", remote);
  gitIn(seed, "push", "-q", "-u", "origin", "main");
  mkdirSync(path.dirname(work), { recursive: true });
  const clone = spawnSync("git", ["clone", "-q", remote, work], { env, encoding: "utf8" });
  assert.equal(clone.status, 0, clone.stderr);
  gitIn(work, "remote", "set-url", "origin", path.join(home, "missing.git"));
  const r = runPull(work, home);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /失敗/);
});
