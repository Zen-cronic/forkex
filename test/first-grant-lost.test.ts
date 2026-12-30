// A copy that lost the grant of the very first claim. That claim names no epoch, so sent again it begins an epoch of the
// copy's own, with no parent. The copy then remembers nothing of what the machines it was made from did with that grant.
// The random test found these three histories. It draws others now, so they are played by hand here, one test each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadMemoryOf, loadUndoneIn, type Told } from "./memory-of.ts";
import { World } from "./world.ts";

let fresh = 0;
/** A has sent its first claim. The grant has arrived, and nobody has read it. */
async function firstClaim(): Promise<{ w: World; grant: number }> {
  const w = new World();
  const grant = await w.claim("A");
  w.reach("A", grant);
  return { w, grant };
}
/** A point whose memory has the grant, still unread. */
async function pointWith(w: World, machine: string, unread: number) {
  const process = w.processes.get(machine)!;
  const memory = await process.copy(() => `value-of-a-copy-${++fresh}`, false, (one) => process.pending.get(unread) === one);
  return { ...await w.point(machine), memory };
}
async function reads(w: World, machine: string, grant: number, answer: string): Promise<void> {
  await w.hear(machine, grant);
  await w.finish(machine, answer);
}
/** Its connection is reset before it has read the grant, so it sends the claim again. */
async function loses(w: World, machine: string, grant: number, answer: string): Promise<void> {
  await w.processes.get(machine)!.take({ end: grant, value: undefined, failed: true });
  await w.run(machine);
  await w.finish(machine, answer);
  const own = w.ledger.report("r").epochs.filter((epoch) => epoch.machine === machine);
  assert.deepEqual(own.map(({ parent }) => parent), [null], `control: ${machine} began an epoch of its own`);
}
const answers = (operations: readonly { response: string | null }[]): string => operations.map(({ response }) => response).sort().join(" ");
async function assertLists(w: World, count: number, undoneInRun: string, expected: Record<string, [remembered: string, undone: string | null]>): Promise<void> {
  await w.close(...Object.keys(expected));
  const [memoryOf, undoneIn] = [await loadMemoryOf(), await loadUndoneIn()];
  const report = w.ledger.report("r") as Told;
  assert.deepEqual([report.verdict, report.problems, report.count], ["VERIFIED", [], count]);
  for (const [machine, lists] of Object.entries(expected)) {
    const said = memoryOf(report, machine);
    assert.ok(said.sure, `${machine}: ${said.sure ? "" : said.why}`);
    assert.deepEqual([answers(said.remembered), said.undone && answers(said.undone)], lists, machine);
  }
  const run = undoneIn(report);
  assert.ok(run.sure, run.sure ? "" : run.why);
  assert.equal(answers(run.undone), undoneInRun);
}

test("a replacement that lost the first grant does not remember the call that its source did with it", async () => {
  const { w, grant } = await firstClaim();
  await w.from(await pointWith(w, "A", grant), "B");
  await w.from(await pointWith(w, "B", grant), "C");
  const p = await pointWith(w, "C", grant);
  await reads(w, "A", grant, "a1");
  await reads(w, "B", grant, "b1");
  await reads(w, "C", grant, "c1");
  await w.from(p, "D", "C");
  await loses(w, "D", grant, "d1");
  await assertLists(w, 4, "c1", { A: ["a1", null], B: ["b1", null], C: ["c1", null], D: ["d1", "c1"] });
});

test("nor does a machine that was made from such a replacement", async () => {
  const { w, grant } = await firstClaim();
  await w.from(await pointWith(w, "A", grant), "B");
  const p = await pointWith(w, "B", grant);
  await reads(w, "A", grant, "a1");
  await reads(w, "B", grant, "b1");
  await w.from(p, "C", "A");
  await loses(w, "C", grant, "c1");
  await w.from(await w.point("C"), "D", "B");
  await w.work("D", "d1");
  await assertLists(w, 4, "a1 b1", { A: ["a1", null], B: ["b1", null], C: ["c1", "a1"], D: ["c1 d1", "b1"] });
});

test("nor does one that replaced another machine than its source, which still stands", async () => {
  const { w, grant } = await firstClaim();
  const p = await pointWith(w, "A", grant);
  await reads(w, "A", grant, "a1");
  await w.from(p, "B");
  await w.from(p, "C");
  await w.from(await pointWith(w, "B", grant), "D", "C");
  await reads(w, "B", grant, "b1");
  await reads(w, "C", grant, "c1");
  await loses(w, "D", grant, "d1");
  await assertLists(w, 4, "c1", { A: ["a1", null], B: ["b1", null], C: ["c1", null], D: ["d1", "c1"] });
});
