// ui-compare の共通処理（Playwright の読み込み・Chrome の場所）
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** コメント（// と /* *\/）を除いた JSONC を JSON として読む */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

/**
 * 対象リポジトリの node_modules から playwright-core（無ければ playwright）を読む。
 * どれも無ければ nixpkgs の playwright-driver（中身は playwright-core そのもの）を
 * ストアに取得して使う。プロジェクトにもグローバル環境にも何も入れない
 */
export function loadChromium(repo) {
  const require = createRequire(join(repo, "package.json"));
  for (const name of ["playwright-core", "playwright", "@playwright/test"]) {
    try {
      return require(name).chromium;
    } catch {
      // 次の候補を試す（見つからなければ Nix から取る）
    }
  }
  let storePath;
  try {
    storePath = execFileSync(
      "nix",
      ["build", "nixpkgs#playwright-driver", "--no-link", "--print-out-paths"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    )
      .trim()
      .split("\n")
      .pop();
  } catch (e) {
    throw new Error(
      `${repo} に playwright-core / playwright が無く、Nix からの取得（nix build nixpkgs#playwright-driver）にも失敗しました: ${e.message}`,
    );
  }
  return require(storePath).chromium;
}

/**
 * Playwright のキャッシュにある Chromium の実行ファイルの候補。
 * chromium-<N> を番号の降順に並べ、それぞれの sub を順に見る（キャッシュが無ければ空）
 */
function playwrightChromes(cache, subs, exe) {
  if (!existsSync(cache)) return [];
  const dirs = readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  const paths = [];
  for (const d of dirs) {
    for (const sub of subs) paths.push(join(cache, d, sub, exe));
  }
  return paths;
}

/**
 * Chrome の実行ファイルの候補を、プラットフォームごとの順に組み立てる。
 * platform・home・env はテストから差し替えられる（macOS の並びは従来と同じ）
 */
export function chromeCandidates({ platform, home, env = {} }) {
  if (platform === "linux") {
    // Playwright のキャッシュ（XDG_CACHE_HOME → ~/.cache）→ システムの Chrome
    const cache = join(env.XDG_CACHE_HOME || join(home, ".cache"), "ms-playwright");
    return [
      ...playwrightChromes(cache, ["chrome-linux64", "chrome-linux"], "chrome"),
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    ];
  }
  // macOS（それ以外のプラットフォームも従来どおり macOS のパスを見る）
  const cache = join(home, "Library/Caches/ms-playwright");
  return [
    ...playwrightChromes(
      cache,
      ["chrome-mac-arm64", "chrome-mac"],
      "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
}

/** 候補のうち最初に存在するものを返す。UI_COMPARE_CHROME の指定があればそれを優先する */
export function resolveChrome(candidates, override = "") {
  if (override) return override;
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("Chrome が見つかりません（UI_COMPARE_CHROME で指定できます）");
}

/** Chrome の実行ファイル。UI_COMPARE_CHROME → Playwright の Chromium → システムの Chrome の順 */
export function chromePath() {
  return resolveChrome(
    chromeCandidates({
      platform: process.platform,
      home: process.env.HOME ?? "",
      env: process.env,
    }),
    process.env.UI_COMPARE_CHROME ?? "",
  );
}
