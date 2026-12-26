import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFs } from "../agent/extensions/harness/guards/fs.ts";
import { combine, type Verdict } from "../agent/extensions/harness/lib/verdict.ts";
import { HOME, input, inv, macFs } from "./harness-helpers.ts";

type Over = Parameters<typeof input>[0];
const run = (cmd: string, over: Over = {}): Verdict =>
  combine(inv(cmd).map((i) => checkFs(i, input(over))));
const kind = (v: Verdict) => v.kind;

test("作業ルートと一時領域の内側の削除は許可", () => {
  assert.equal(kind(run(`rm -rf ${HOME}/Dev/seino914/app/dist`)), "allow");
  assert.equal(kind(run("rm -rf dist build")), "allow"); // cwd は作業ルートの内側
  assert.equal(kind(run("rm -f /tmp/a.txt")), "allow");
  assert.equal(kind(run("rm -rf /tmp/claude-1000/x")), "allow");
  assert.equal(kind(run("rm -rf ~/Dev/hobby/game/out")), "allow");
  assert.equal(kind(run("rm -rf ~/Dev/humanoid/robot/build")), "allow");
  assert.equal(kind(run("rm -rf $TMPDIR/x")), "allow");
});

test("Mac の一時領域（/tmp は /private/tmp へのリンク）は、実体のパスでも削除できる", () => {
  const i = input({});
  i.fs = macFs;
  i.env.tmpdir = "/var/folders/zz/abc/T"; // Mac の $TMPDIR。/tmp 全体を許可しないようにする
  const rm = (cmd: string): Verdict => combine(inv(cmd).map((x) => checkFs(x, i)));
  // /tmp/claude-* と /tmp/pi-*（pi の一時領域。ui-compare スキルの出力先）は、どちらの書き方でも許可
  for (const cmd of [
    "rm -rf /tmp/claude-501/a/b",
    "rm -rf /private/tmp/claude-501/a/b",
    "rm -rf /tmp/pi-501/ui-compare/out",
    "rm -rf /private/tmp/pi-501/ui-compare/out",
  ]) {
    assert.equal(kind(rm(cmd)), "allow", cmd);
  }
  // 一時領域のルート自身や、パターンに合わない /tmp 直下は拒否
  for (const cmd of [
    "rm -rf /private/tmp/pi-501",
    "rm -rf /private/tmp",
    "rm -rf /private/tmp/other/x",
    "rm -rf /tmp/other/x",
    "rm -rf /private/var/x",
  ]) {
    assert.equal(kind(rm(cmd)), "block", cmd);
  }
});

test("実際の /tmp（Mac では /private/tmp）でも、一時領域の判定が通る", async (t) => {
  const { realFs } = await import("../agent/extensions/harness/lib/runtime.ts");
  if (process.platform !== "darwin") return t.skip("Mac 以外では /tmp がリンクではない");
  const i = input({});
  i.fs = realFs;
  const rm = (cmd: string): Verdict => combine(inv(cmd).map((x) => checkFs(x, i)));
  assert.equal(kind(rm("rm -rf /tmp/pi-501/ui-compare/out")), "allow");
  assert.equal(kind(rm("rm -rf /private/tmp/pi-501/ui-compare/out")), "allow");
  assert.equal(kind(rm("rm -rf /private/tmp/claude-501/x/y")), "allow");
});

test("外側の削除は拒否", () => {
  for (const cmd of [
    "rm -rf /",
    "rm -rf ~",
    "rm -rf ~/Documents",
    "rm -rf /etc/hosts",
    "rm -rf ../../..",
    "rm -rf ~/Dev/kaishi",
    "rm -rf ~/Dev/kaishi/*",
    "rmdir /var/tmp/x",
    "rm --no-preserve-root -rf /tmp/x",
  ]) {
    assert.equal(kind(run(cmd)), "block", cmd);
  }
});

test("変数やコマンド置換で組み立てたパスの削除は拒否", () => {
  assert.equal(kind(run('rm -rf "$DIR"')), "block");
  assert.equal(kind(run("rm -rf $(pwd)/x")), "block");
  assert.equal(kind(run("rm -rf `echo /tmp/x`")), "block");
  assert.equal(kind(run("rm -rf ${HOME}/Documents")), "block");
});

test("xargs 経由の削除は拒否", () => {
  assert.equal(kind(run("find /tmp/x -name '*.o' | xargs rm")), "block");
});

test("sh -c や置換の中の削除も検査する", () => {
  assert.equal(kind(run("sh -c 'rm -rf /etc'")), "block");
  assert.equal(kind(run("echo $(rm -rf /etc)")), "block");
});

test("symlink を辿った先が外側なら拒否する", () => {
  const i = input({});
  i.fs = { resolve: (p: string) => (p.includes("link") ? "/etc/secret" : p) };
  const [rm] = inv(`rm -rf ${HOME}/Dev/seino914/app/link`);
  assert.equal(checkFs(rm as NonNullable<typeof rm>, i).kind, "block");
});

test("glob は、glob の手前のディレクトリで判定する", () => {
  assert.equal(kind(run(`rm ${HOME}/Dev/seino914/app/*.tmp`)), "allow");
  assert.equal(kind(run("rm /etc/*.conf")), "block");
});

test("find の削除は、開始パスで判定する", () => {
  assert.equal(kind(run("find /tmp/x -name '*.o' -delete")), "allow");
  assert.equal(kind(run("find / -name '*.o' -delete")), "block");
  assert.equal(kind(run("find ~ -exec rm {} ;")), "block");
  assert.equal(kind(run("find . -name '*.ts'")), "allow");
  assert.equal(kind(run("find -L /etc -name '*.conf' -delete")), "block");
  assert.equal(kind(run("find -H /tmp/x -name '*.o' -delete")), "allow");
  assert.equal(kind(run("find -D search /etc -delete")), "block");
  assert.equal(kind(run("find -O2 /etc -name '*.conf' -delete")), "block");
});

test("rsync --delete は拒否", () => {
  assert.equal(kind(run("rsync -a --delete a/ b/")), "block");
});

test("pkill と killall は拒否", () => {
  assert.equal(kind(run("pkill node")), "block");
  assert.equal(kind(run("killall -9 node")), "block");
  assert.equal(kind(run("fuser -k 3000/tcp")), "block");
});

test("kill は、PID 指定か、kill $(lsof -ti :ポート -sTCP:LISTEN) だけ許可", () => {
  assert.equal(kind(run("kill 1234")), "allow");
  assert.equal(kind(run("kill -9 1234 5678")), "allow");
  assert.equal(kind(run("kill -TERM 1234")), "allow");
  assert.equal(kind(run("kill -s KILL 1234")), "allow");
  assert.equal(kind(run("kill $(lsof -ti :3000 -sTCP:LISTEN)")), "allow");
  assert.equal(kind(run("kill $(lsof -sTCP:LISTEN -ti :3000)")), "allow");
  assert.equal(kind(run('kill -9 "$(lsof -ti :3000 -sTCP:LISTEN)"')), "allow");
  assert.equal(kind(run("kill `lsof -ti :3000 -sTCP:LISTEN`")), "allow");
  assert.equal(kind(run("kill `lsof -sTCP:LISTEN -ti :3000`")), "allow");
  // 接続中のクライアントも含む旧形式は理由を添えて拒否する
  for (const cmd of [
    "kill $(lsof -ti :3000)",
    'kill -9 "$(lsof -ti :3000)"',
    "kill `lsof -ti :3000`",
  ]) {
    const v = run(cmd);
    assert.equal(kind(v), "block", cmd);
    assert.match((v as { reason: string }).reason, /接続中のクライアント/, cmd);
  }
  assert.equal(kind(run("kill $(pgrep node)")), "block");
  assert.equal(kind(run("kill $PID")), "block");
  assert.equal(kind(run("lsof -ti :3000 | xargs kill")), "block");
});

test("kill -l はシグナルの一覧表示なので許可する", () => {
  assert.equal(kind(run("kill -l")), "allow");
  assert.equal(kind(run("kill -l 9")), "allow");
  assert.equal(kind(run("kill -L")), "allow");
});

test("kill -9 -1 や kill 0、kill 1 は拒否(全プロセスの停止)", () => {
  assert.equal(kind(run("kill -9 -1")), "block");
  assert.equal(kind(run("kill -- -1")), "block");
  assert.equal(kind(run("kill 0")), "block");
  assert.equal(kind(run("kill 1")), "block");
  assert.equal(kind(run("kill -9 -123")), "block");
});

test("find に -exec が複数あっても、後ろの削除コマンドを検査する", () => {
  assert.equal(
    kind(run(`find ${HOME}/Documents -name '*.log' -exec grep -q foo {} \\; -exec rm {} \\;`)),
    "block",
  );
  assert.equal(
    kind(run(`find ${HOME}/Dev/hobby/app -name '*.log' -exec grep -q foo {} \\; -exec rm {} \\;`)),
    "allow",
  );
});
