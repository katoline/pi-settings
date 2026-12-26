import { spawn } from "node:child_process";
import { capOutput } from "../lib/utf8.ts";
import { type AgentDef, isReadOnlyAgent } from "./agents.ts";
import {
  type ChildResult,
  type ChildSpec,
  emptyUsage,
  OUTPUT_CAP,
  type RunOptions,
} from "./child.ts";

/** Antigravity CLI。`-p` でヘッドレスに動き、最終応答のテキストだけを stdout に出す */
export const AGY_COMMAND = "agy";

/** `agy` に渡すモデル。役割の `agy_model` → `model` の順(どちらも無ければ undefined) */
export function agyModel(agent: Pick<AgentDef, "agyModel" | "model">): string | undefined {
  return agent.agyModel ?? agent.model;
}

/** `agy` に渡すモデル。役割の指定が無ければ、`/subagent-model` で選んだモデルを使う */
export function agyModelId(spec: Pick<ChildSpec, "agent" | "model">): string {
  return agyModel(spec.agent) ?? spec.model;
}

/** 表示用のモデル名。pi の子(`provider/id`)と区別する */
export function agyLabel(model: string): string {
  return `agy/${model}`;
}

/**
 * `agy` の起動引数。
 * - プロンプトは、役割の指示と依頼を 1 つの引数で渡す(標準入力は閉じるので、ユーザーに質問できない)
 * - 出力は最終応答のテキストだけ(`--output-format text`)にする
 */
export function buildAgyArgs(spec: Pick<ChildSpec, "agent" | "task" | "model">): string[] {
  const prompt = `${spec.agent.instructions}\n\n## 依頼\n${spec.task}`;
  return ["-p", prompt, "--model", agyModelId(spec), "--output-format", "text"];
}

/** `agy` を動かす前の、空の結果 */
export function initialAgyResult(spec: Pick<ChildSpec, "agent" | "title" | "model">): ChildResult {
  return {
    agent: spec.agent.name,
    title: spec.title,
    model: agyLabel(agyModelId(spec)),
    output: "",
    exitCode: 0,
    stderr: "",
    // `agy` は使用量を返さない
    usage: emptyUsage(),
    aborted: false,
    timedOut: false,
    writable: !isReadOnlyAgent(spec.agent),
  };
}

/**
 * `agy` の子を動かして、`runChild` と同じ形の結果を返す。
 * ヘッドレスでは書き込み系のツールは自動で拒否されるので、`writable` は役割の `tools` だけで決める。
 */
export function runAgyChild(spec: ChildSpec, options: RunOptions): Promise<ChildResult> {
  const result = initialAgyResult(spec);
  return new Promise((resolve) => {
    const proc = spawn(
      options.invocation.command,
      [...options.invocation.prefix, ...buildAgyArgs(spec)],
      {
        cwd: spec.cwd,
        env: options.baseEnv ?? process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (data: string) => {
      stdout += data;
    });
    proc.stderr.on("data", (data: string) => {
      if (result.stderr.length < 20000) result.stderr += data;
    });

    const kill = () => {
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }, 5000).unref();
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      kill();
    }, options.timeoutMs);
    const onAbort = () => {
      result.aborted = true;
      kill();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    proc.on("error", (error) => {
      clearTimeout(timer);
      result.exitCode = 1;
      result.stderr += String(error);
      resolve(result);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      result.exitCode = code ?? 1;
      result.output = capOutput(
        stdout.trim(),
        OUTPUT_CAP,
        `出力が上限(${OUTPUT_CAP / 1024}KB=${OUTPUT_CAP} バイト)を超えたため、途中で切りました`,
      );
      resolve(result);
    });
  });
}
