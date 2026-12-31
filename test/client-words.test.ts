// What the client says of calls that did not end or were refused: one call, or several calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Forkex } from "../src/client/index.ts";

/** The problems told by a close, with so many calls that were refused and so many that go on. */
async function saidOf(refused: number, going: number): Promise<string[]> {
  const said: string[] = [];
  let seq = 0;
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => said.push((error as Error).message) }, {
    send: async (path) => (path.endsWith("/settle") ? { status: 400, text: '{"error":"no"}' } : { status: 200, text: JSON.stringify(path.endsWith("/claim") ? { granted: { epoch: "e", seq: ++seq } } : { epoch: "e" }) }),
    random: () => `random-value-${Math.random()}`,
    wait: (ms) => sleep(ms, undefined, { ref: false }),
  });
  for (let nth = 0; nth < refused; nth++) await forkex.operation("chat", async () => "answer");
  const ends: (() => void)[] = [], work = Array.from({ length: going }, () => forkex.operation("chat", () => new Promise<void>((resolve) => ends.push(resolve))));
  while (ends.length < going) await sleep(1);
  said.length = 0;
  const alive = setInterval(() => {}, 1_000);
  await forkex.close({ within: 50 });
  clearInterval(alive);
  const told = [...said];
  for (const end of ends) end();
  await Promise.all(work);
  return told;
}

for (const [count, calls] of [[1, "1 call"], [2, "2 calls"]] as const) test(`a close that leaves ${calls} behind says so`, async () => {
  assert.deepEqual(await saidOf(0, count), [`this machine was not closed within 50 ms, with ${calls} under way`]);
  assert.ok((await saidOf(count, 0)).includes(`forkex refused to settle ${calls} of this machine, so the run stays unverified`));
});
