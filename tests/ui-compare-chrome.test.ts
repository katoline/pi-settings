import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { chromeCandidates, resolveChrome } from "../agent/skills/ui-compare/lib.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** テスト用のホーム（またはキャッシュ）ディレクトリを作り、指定の相対パスに空のファイルを置く */
function homeWith(files: string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ui-compare-chrome-"));
  dirs.push(dir);
  for (const rel of files) {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, "");
  }
  return dir;
}

const MAC_EXE = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

test("macOS の候補は、Playwright のキャッシュ → /Applications の順（従来と同じ）", () => {
  const home = homeWith([`Library/Caches/ms-playwright/chromium-9000/chrome-mac-arm64/${MAC_EXE}`]);
  const candidates = chromeCandidates({ platform: "darwin", home, env: {} });
  assert.equal(
    candidates[0],
    path.join(home, "Library/Caches/ms-playwright/chromium-9000/chrome-mac-arm64", MAC_EXE),
  );
  const applications = candidates.indexOf(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
  assert.ok(applications > 0);
  // システムの Chrome より Playwright のキャッシュを先に見る
  assert.ok(!candidates.slice(0, applications).some((p) => p.startsWith("/usr/bin/")));
  assert.equal(resolveChrome(candidates), candidates[0]);
});

test("macOS の Playwright のキャッシュは、chromium の番号の降順に見る", () => {
  const home = homeWith([
    `Library/Caches/ms-playwright/chromium-9000/chrome-mac-arm64/${MAC_EXE}`,
    `Library/Caches/ms-playwright/chromium-9001/chrome-mac/${MAC_EXE}`,
  ]);
  const picked = resolveChrome(chromeCandidates({ platform: "darwin", home, env: {} }));
  assert.ok(picked.includes("chromium-9001"));
});

test("Linux の候補は、Playwright のキャッシュ → /usr/bin などの順", () => {
  // chrome-linux64 が無く、chrome-linux 側に入っている場合も見る
  const home = homeWith([".cache/ms-playwright/chromium-9000/chrome-linux/chrome"]);
  const cached = path.join(home, ".cache/ms-playwright/chromium-9000/chrome-linux/chrome");
  const candidates = chromeCandidates({ platform: "linux", home, env: {} });
  assert.ok(candidates.includes(cached));
  assert.ok(candidates.indexOf("/usr/bin/google-chrome") > candidates.indexOf(cached));
  assert.equal(resolveChrome(candidates), cached);
});

test("Linux は XDG_CACHE_HOME があればそこの Playwright のキャッシュを見る", () => {
  const home = homeWith([]);
  const cache = homeWith(["ms-playwright/chromium-9000/chrome-linux64/chrome"]);
  const candidates = chromeCandidates({ platform: "linux", home, env: { XDG_CACHE_HOME: cache } });
  assert.equal(
    candidates[0],
    path.join(cache, "ms-playwright/chromium-9000/chrome-linux64/chrome"),
  );
  assert.equal(resolveChrome(candidates), candidates[0]);
});

test("UI_COMPARE_CHROME の指定は、候補より優先する", () => {
  assert.equal(resolveChrome(["/nope", "/nope2"], "/custom/chrome"), "/custom/chrome");
});

test("候補がどれも無ければ、UI_COMPARE_CHROME で指定するよう案内するエラーになる", () => {
  assert.throws(() => resolveChrome([]), /UI_COMPARE_CHROME/);
});
