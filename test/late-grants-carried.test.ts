// L1 and L1b: a machine reads a grant that its source lost after the source had learned its own epoch. The number that the
// source came with stays too low then, and only what the machine carried tells that its memory reached the call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadMemoryOf, loadUndoneIn, type Told } from "./memory-of.ts";
import type { Pending } from "./process.ts";
import { World } from "./world.ts";

let fresh = 0;
/** A point whose memory has the answer to this request, though nobody has read it yet. */
async function pointWith(w: World, machine: string, unread: number) {
  const process = w.processes.get(machine)!;
  const memory = await process.copy(() => `value-of-a-copy-${++fresh}`, false, (one) => process.pending.get(unread) === one);
  return { ...await w.point(machine), memory };
}
const answers = (operations: readonly { response: string | null }[]): string => operations.map(({ response }) => response).sort().join(" ");

test("L1: a machine remembers the call of a grant that its source lost in an epoch of its own", async () => {
  const w = new World();
  await w.work("A", "a1");
  const grant = await w.claim("A");
  w.reach("A", grant);
  const p = await pointWith(w, "A", grant);
  await w.run("A");
  await w.finish("A", "a2");
  await w.from(p, "B");
  // B learns its own epoch by another call, and has not read the grant.
  const others = (one: Pending): boolean => w.processes.get("B")!.pending.get(grant) !== one;
  await w.claim("B");
  await w.run("B", others);
  const [call] = w.waiting("B", ({ kind }) => kind === "call");
  await w.processes.get("B")!.take({ end: call!, value: "b1", failed: false });
  await w.run("B", others);
  const q = await pointWith(w, "B", grant);
  // B's connection is reset, so it sends the claim again. C, made before that, reads the grant.
  await w.processes.get("B")!.take({ end: grant, value: undefined, failed: true });
  await w.run("B");
  await w.finish("B", "b2");
  await w.from(q, "C", "B");
  await w.hear("C", grant);
  await w.finish("C", "c1");
  await w.close("A", "B", "C");

  const report = w.ledger.report("r") as Told;
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 5]);
  const [a, b, c] = ["A", "B", "C"].map((machine) => report.epochs.filter((epoch) => epoch.machine === machine));
  assert.deepEqual([b!.length, b![0]!.parent, b![0]!.at, b![0]!.lacks], [1, a![0]!.id, 1, [2]], "control: B's number does not reach the call");
  assert.deepEqual([c!.length, c![0]!.parent], [1, b![0]!.id], "control: C comes from B's own epoch");

  const [memoryOf, undoneIn] = [await loadMemoryOf(), await loadUndoneIn()];
  for (const [machine, remembered, undone] of [["A", "a1 a2", null], ["B", "a1 b1 b2", null], ["C", "a1 b1 c1", "b2"]] as const) {
    const said = memoryOf(report, machine);
    assert.ok(said.sure, machine);
    assert.deepEqual([answers(said.remembered), said.undone && answers(said.undone)], [remembered, undone], machine);
  }
  const run = undoneIn(report);
  assert.ok(run.sure);
  assert.equal(answers(run.undone), "b2");
});
