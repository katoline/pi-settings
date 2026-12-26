import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import exitExtension from "../agent/extensions/exit/index.ts";

type Command = { handler: (args: string, ctx: object) => Promise<void> };

function setup() {
  const commands = new Map<string, Command>();
  exitExtension({
    registerCommand: (name: string, c: Command) => commands.set(name, c),
  } as unknown as ExtensionAPI);
  const calls: string[] = [];
  const ctx = {
    shutdown: () => {
      calls.push("shutdown");
    },
  };
  return { command: commands.get("exit") as Command, ctx, calls };
}

test("/exit: 終了処理として ctx.shutdown() を呼ぶ", async () => {
  const s = setup();
  await s.command.handler("", s.ctx);
  assert.deepEqual(s.calls, ["shutdown"]);
});
