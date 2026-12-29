// L1, L2 and L4: what a machine remembers when a grant was still unread at the capture, when a settlement is sent again,
// and when a run is large. L1 is played with the real client and by hand on the ledger.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Ledger, type ClaimRequest, type Expected, type PresentRequest } from "../src/core/ledger.ts";
import { loadMemoryOf, named, type Told } from "./memory-of.ts";
import type { Pending, Process } from "./process.ts";
import { World } from "./world.ts";

const told = (ledger: Ledger): Told => ledger.report("r") as Told;
const epochOf = (ledger: Ledger, machine: string) => told(ledger).epochs.find((epoch) => epoch.machine === machine)!;
const names = (operations: { machine: string; seq: number }[]): string => operations.map(({ machine, seq }) => `${machine}${seq}`).sort().join(" ");
/** What each machine remembers and has undone, by the names of spec G: B1 is the first in B's epoch. */
async function assertRemembers(ledger: Ledger, expected: Record<string, [remembered: string, undone: string | null]>): Promise<void> {
  const memoryOf = await loadMemoryOf();
  const report = told(ledger);
  assert.deepEqual([report.verdict, report.problems], ["VERIFIED", []]);
  for (const [machine, lists] of Object.entries(expected)) {
    const said = memoryOf(report, machine);
    assert.ok(said.sure, `${machine}: ${said.sure ? "" : said.why}`);
    assert.deepEqual([names(said.remembered), said.undone && names(said.undone)], lists, machine);
  }
}

// L1, with the real client

type Point = Awaited<ReturnType<World["point"]>>;
let fresh = 0;
/** A point whose memory has the answers to these requests, though nobody has read them yet. */
async function pointWith(w: World, machine: string, ...unread: number[]): Promise<Point> {
  const process: Process = w.processes.get(machine)!;
  const memory = await process.copy(() => `value-of-a-copy-${++fresh}`, false, (one) => unread.some((n) => process.pending.get(n) === one));
  return { ...await w.point(machine), memory };
}
const calls = (w: World, machine: string): number[] => w.waiting(machine, ({ kind }) => kind === "call");
/** All that the machine has on its way, but for these answers, which nobody reads yet. */
const but = (w: World, machine: string, ...unread: number[]) => (one: Pending): boolean => !unread.some((n) => w.processes.get(machine)!.pending.get(n) === one);
/** The machine does a call from start to end, and leaves these answers unread. */
async function workBeside(w: World, machine: string, answer: string, ...unread: number[]): Promise<void> {
  await w.claim(machine);
  await w.run(machine, but(w, machine, ...unread));
  const [call] = calls(w, machine);
  await w.processes.get(machine)!.take({ end: call!, value: answer, failed: false });
  await w.run(machine, but(w, machine, ...unread));
}
/** It reads a grant, whose call is then under way. */
async function read(w: World, machine: string, grant: number): Promise<number> {
  const before = calls(w, machine);
  await w.hear(machine, grant);
  const call = calls(w, machine).find((n) => !before.includes(n));
  assert.ok(call !== undefined, "control: the call of the grant is under way");
  return call;
}
/** A1 is done, and the grant of A2 is unread at the point. A goes on and gets a2. B is made from the point, and replaces A. */
async function unreadAtThePoint(): Promise<{ w: World; p: Point; grant: number }> {
  const w = new World();
  await w.work("A", "a1");
  const grant = await w.claim("A");
  w.reach("A", grant);
  const p = await pointWith(w, "A", grant);
  await w.run("A");
  await w.finish("A", "a2");
  await w.from(p, "B", "A");
  return { w, p, grant };
}

test("L1: a call whose grant was unread at the point is remembered with the replacement's own answer", async () => {
  const { w, grant } = await unreadAtThePoint();
  await workBeside(w, "B", "b1", grant);
  assert.equal(epochOf(w.ledger, "B").at, 1, "control: it has learned its epoch, and not read the grant");
  await w.end("B", await read(w, "B", grant), "b2");
  assert.equal(epochOf(w.ledger, "B").at, 2);
  await w.close("A", "B");
  assert.equal(told(w.ledger).count, 4);
  await assertRemembers(w.ledger, { A: ["A1 A2", null], B: ["A1 B1 B2", "A2"] });
});

test("L1: with the same answer as its source, it remembers its source's call", async () => {
  const { w, grant } = await unreadAtThePoint();
  await workBeside(w, "B", "b1", grant);
  await w.end("B", await read(w, "B", grant), "a2");
  await w.close("A", "B");
  await assertRemembers(w.ledger, { B: ["A1 A2 B1", ""] });
});

test("L1: a grant read before the machine has learned its epoch counts too", async () => {
  const { w, grant } = await unreadAtThePoint();
  await w.end("B", await read(w, "B", grant), "b2");
  await w.work("B", "b1");
  await w.close("A", "B");
  assert.equal(epochOf(w.ledger, "B").at, 2);
  await assertRemembers(w.ledger, { B: ["A1 B1 B2", "A2"] });
});

for (const [what, value, failed] of [["ended in an error", undefined, true], ["has no answer id", null, false]] as const) {
  test(`L1: a call from an unread grant that ${what} proves that the memory reached it`, async () => {
    const { w, grant } = await unreadAtThePoint();
    await workBeside(w, "B", "b1", grant);
    await w.processes.get("B")!.take({ end: await read(w, "B", grant), value, failed });
    assert.equal(epochOf(w.ledger, "B").at, 1, "control: nothing of it is sent yet");
    await w.run("B");
    assert.equal(epochOf(w.ledger, "B").at, 2);
  });
}

test("L1: a call from an unread grant that is carried as open proves it, before it has ended", async () => {
  const { w, grant } = await unreadAtThePoint();
  await workBeside(w, "B", "b1", grant);
  const call = await read(w, "B", grant);
  assert.equal(epochOf(w.ledger, "B").at, 1, "control: nobody was told of it");
  await w.claim("B");
  await w.run("B");
  const { open } = w.sent.filter(({ machine, path }) => machine === "B" && path.endsWith("/claim")).at(-1)!.body as ClaimRequest;
  assert.deepEqual(open, [`${epochOf(w.ledger, "A").id}#2`], "control: the new claim says that it is open");
  assert.equal(epochOf(w.ledger, "B").at, 2);
  await w.end("B", call, "b2");
  await w.end("B", calls(w, "B")[0]!, "b3");
  await w.close("A", "B");
  await assertRemembers(w.ledger, { B: ["A1 B1 B2 B3", "A2"] });
});

test("L1: a lower number whose claim is sent again is still lacking", async () => {
  const w = new World();
  await w.work("A", "a1");
  const [second, third] = [await w.claim("A"), await w.claim("A")];
  for (const n of [second, third]) w.reach("A", n);
  const p = await pointWith(w, "A", third);
  await w.run("A");
  await w.finish("A", "a2", "a3");
  await w.from(p, "B", "A");
  // The connection of the second claim is dead, so B sends it again, and learns its epoch by that.
  await w.run("B", but(w, "B", third));
  await w.processes.get("B")!.take({ end: calls(w, "B")[0]!, value: "b1", failed: false });
  await w.run("B", but(w, "B", third));
  await w.end("B", await read(w, "B", third), "b2");
  await w.close("A", "B");
  assert.deepEqual([epochOf(w.ledger, "B").at, epochOf(w.ledger, "B").lacks], [3, [2]]);
  await assertRemembers(w.ledger, { A: ["A1 A2 A3", null], B: ["A1 B1 B2", "A2 A3"] });
});

test("L1: of two unread grants, the lower one read last lowers nothing", async () => {
  const w = new World();
  await w.work("A", "a1");
  const [second, third] = [await w.claim("A"), await w.claim("A")];
  for (const n of [second, third]) w.reach("A", n);
  const p = await pointWith(w, "A", second, third);
  await w.run("A");
  await w.finish("A", "a2", "a3");
  await w.from(p, "B", "A");
  await workBeside(w, "B", "b1", second, third);
  await w.processes.get("B")!.take({ end: await read(w, "B", third), value: "b2", failed: false });
  await w.run("B", but(w, "B", second));
  assert.equal(epochOf(w.ledger, "B").at, 3);
  await w.end("B", await read(w, "B", second), "b3");
  assert.equal(epochOf(w.ledger, "B").at, 3);
  await w.close("A", "B");
  await assertRemembers(w.ledger, { B: ["A1 B1 B2 B3", "A2 A3"] });
});

test("L1: over two levels, the grant that the first machine never read is remembered by each with its own answer", async () => {
  const { w, grant } = await unreadAtThePoint();
  await workBeside(w, "B", "b1", grant);
  const q = await pointWith(w, "B", grant);
  await w.end("B", await read(w, "B", grant), "b2");
  await w.from(q, "C", "B");
  await workBeside(w, "C", "c1", grant);
  await w.end("C", await read(w, "C", grant), "c2");
  await w.close("A", "B", "C");
  assert.deepEqual([epochOf(w.ledger, "B").at, epochOf(w.ledger, "C").at], [2, 1], "the number is one of A's epoch, and says nothing of B's");
  await assertRemembers(w.ledger, { A: ["A1 A2", null], B: ["A1 B1 B2", "A2"], C: ["A1 B1 C1 C2", "A2 B2"] });
});

test("L1: a machine made from the replacement before that had learned its epoch reaches back to the first one", async () => {
  const { w, grant } = await unreadAtThePoint();
  const q = await pointWith(w, "B", grant);
  await workBeside(w, "B", "b1", grant);
  await w.end("B", await read(w, "B", grant), "b2");
  await w.from(q, "C", "B");
  await workBeside(w, "C", "c1", grant);
  await w.end("C", await read(w, "C", grant), "c2");
  await w.close("A", "B", "C");
  await assertRemembers(w.ledger, { B: ["A1 B1 B2", "A2"], C: ["A1 C1 C2", "A2 B1 B2"] });
});

test("L1: a machine made after the grant was read has the replacement's answer", async () => {
  const { w, grant } = await unreadAtThePoint();
  await workBeside(w, "B", "b1", grant);
  await w.end("B", await read(w, "B", grant), "b2");
  await w.from(await w.point("B"), "C", "B");
  await w.work("C", "c1");
  await w.close("A", "B", "C");
  await assertRemembers(w.ledger, { C: ["A1 B1 B2 C1", "A2"] });
});

test("L1 (derived): a machine that reads the answer to its source's repeated claim lacks what its source lacks", async () => {
  const w = new World();
  await w.work("A", "a1");
  const [second, third] = [await w.claim("A"), await w.claim("A")];
  for (const n of [second, third]) w.reach("A", n);
  await w.hear("A", third);
  await w.processes.get("A")!.take({ end: calls(w, "A")[0]!, value: "a3", failed: false });
  await w.run("A", ({ path }) => path.endsWith("/settle"));
  const p = await w.point("A");
  await w.run("A");
  await w.finish("A", "a2");
  await w.from(p, "B");
  // B sends the second claim again, and is told that it has forked. The point of B has that answer, unread.
  await w.hear("B", second);
  const [pause] = w.waiting("B", ({ kind }) => kind === "wait");
  await w.processes.get("B")!.take({ end: pause!, value: undefined, failed: false });
  const [again] = w.waiting("B", ({ path }) => path.endsWith("/claim"));
  w.reach("B", again!);
  const q = await pointWith(w, "B", again!);
  await w.run("B");
  await w.finish("B", "b1");
  await w.from(q, "C", "B");
  await workBeside(w, "C", "c1", again!);
  await w.run("C");
  await w.finish("C", "c2");
  await w.close("A", "B", "C");
  assert.equal(w.sent.filter(({ machine, path, body }) => machine === "C" && path.endsWith("/claim") && (body as ClaimRequest).nonce === w.sent.find((one) => one.path.endsWith("/claim") && one.answer.granted?.seq === 2)!.body.nonce).length, 0, "control: C never sent that claim itself");
  await assertRemembers(w.ledger, { A: ["A1 A2 A3", null], B: ["A1 A3 B1", null], C: ["A1 A3 C1 C2", "B1"] });
});

test("L1 (derived): a machine that reads the grant which its source lost does not lack it, though its source does", async () => {
  const w = new World();
  await w.work("A", "a1");
  const grant = await w.claim("A");
  w.reach("A", grant);
  const p = await pointWith(w, "A", grant);
  await w.run("A");
  await w.finish("A", "a2");
  await w.from(p, "B");
  await w.from(await pointWith(w, "B", grant), "C", "B");
  // B's connection is reset before it has read the grant, so B sends the claim again.
  await w.processes.get("B")!.take({ end: grant, value: undefined, failed: true });
  await w.run("B");
  await w.finish("B", "b1");
  await workBeside(w, "C", "c1", grant);
  await w.end("C", await read(w, "C", grant), "c2");
  await w.close("A", "B", "C");
  assert.deepEqual([epochOf(w.ledger, "B").lacks, epochOf(w.ledger, "C").lacks], [[2], []]);
  await assertRemembers(w.ledger, { A: ["A1 A2", null], B: ["A1 B1", null], C: ["A1 C1 C2", "B1"] });
});

// By hand

let drawn = 0;
const nonce = (): string => `nonce-of-this-test-${++drawn}`;
interface At { epoch: string; seq: number }
const claim = (ledger: Ledger, machine: string, epoch: string | null, last: number, one = nonce(), open: string[] = []) =>
  ledger.claim(machine, { run: "r", epoch, last, nonce: one, name: "chat", input: "h", missed: 0, open }) as { granted?: At; forked?: { epoch: string } };
const settle = (ledger: Ledger, machine: string, at: At, response: string | null, current = at.epoch, last = at.seq, one = nonce(), outcome: "ok" | "error" = "ok"): string =>
  ledger.settle(machine, { run: "r", ...at, current, last, nonce: one, outcome, response }).settled;
const present = (ledger: Ledger, machine: string, epoch: string, last: number, came: { epoch: string; last: number } | null = null, open: string[] = []): void =>
  void ledger.present(machine, { run: "r", epoch, last, nonce: nonce(), missed: 0, open, came } as PresentRequest);
/** A has done A1 and A2. B, its replacement, came with a memory that says A1, has its own epoch, and has done B1. */
const parted = () => {
  const ledger = new Ledger(":memory:");
  const first = claim(ledger, "A", null, 0).granted!;
  settle(ledger, "A", first, "a1");
  const second = claim(ledger, "A", first.epoch, 1).granted!;
  settle(ledger, "A", second, "a2");
  ledger.expect("r", [{ machine: "A", from: null }]);
  ledger.expect("r", [{ machine: "B", from: "A", at: Date.now(), replaces: "A" }]);
  const own = claim(ledger, "B", first.epoch, 1).forked!.epoch;
  settle(ledger, "B", claim(ledger, "B", own, 0).granted!, "b1");
  assert.equal(epochOf(ledger, "B").at, 1, "control");
  return { ledger, epoch: first.epoch, second, own };
};
const closeBoth = ({ ledger, epoch, own }: ReturnType<typeof parted>): void => {
  present(ledger, "A", epoch, 2);
  present(ledger, "B", own, 2, { epoch, last: 1 });
};

for (const [what, answer, remembered, undone] of [["its own answer", "b2", "A1 B1 B2", "A2"], ["the same answer", "a2", "A1 A2 B1", ""]] as const) {
  test(`L1: by hand, a settlement of the operation with ${what} raises what the epoch came with`, async () => {
    const all = parted();
    settle(all.ledger, "B", all.second, answer, all.own, 1);
    assert.equal(epochOf(all.ledger, "B").at, 2);
    closeBoth(all);
    assert.equal(epochOf(all.ledger, "B").at, 2, "a close that says less lowers nothing");
    await assertRemembers(all.ledger, { A: ["A1 A2", null], B: [remembered, undone] });
  });
}

for (const [what, answer, outcome] of [["an error", null, "error"], ["an error with an answer id", "b2", "error"], ["no answer id", null, "ok"]] as const) {
  test(`L1: by hand, a settlement with ${what} raises it too`, () => {
    const { ledger, second, own } = parted();
    settle(ledger, "B", second, answer, own, 1, nonce(), outcome);
    assert.equal(epochOf(ledger, "B").at, 2);
  });
}

for (const [what, carry] of [
  ["a claim", ({ ledger, own }, open) => void claim(ledger, "B", own, 1, nonce(), open)],
  ["a close", ({ ledger, own }, open) => present(ledger, "B", own, 1, null, open)],
] as [string, (all: ReturnType<typeof parted>, open: string[]) => void][]) {
  test(`L1: by hand, ${what} that carries the operation as open raises it`, () => {
    const all = parted();
    carry(all, [named(all.second)]);
    assert.equal(epochOf(all.ledger, "B").at, 2);
  });

  test(`L1 (derived): by hand, ${what} that carries a number nobody claimed raises it no further than those claimed`, () => {
    const all = parted();
    try {
      carry(all, [`${all.epoch}#99`]);
    } catch {
      // A refusal is as good.
    }
    assert.ok(epochOf(all.ledger, "B").at! <= 2, `it is ${epochOf(all.ledger, "B").at}`);
  });
}

test("L1: by hand, what one machine settles raises nothing for its source or for another machine", () => {
  const { ledger, epoch, second, own } = parted();
  ledger.expect("r", [{ machine: "C", from: "A", at: Date.now() }]);
  claim(ledger, "C", epoch, 1);
  settle(ledger, "B", second, "b2", own, 1);
  assert.deepEqual([epochOf(ledger, "A").at, epochOf(ledger, "B").at, epochOf(ledger, "C").at], [null, 2, 1]);
});

// L2

test("L2: a settlement sent again leaves the whole report as it was", () => {
  for (const [answer, outcome] of [["y", "ok"], ["a2", "ok"], [null, "ok"], [null, "error"]] as const) {
    const { ledger, second, own } = parted();
    const same = nonce();
    settle(ledger, "B", second, answer, own, 1, same, outcome);
    const before = told(ledger);
    for (let n = 0; n < 2; n++) settle(ledger, "B", second, answer, own, 1, same, outcome);
    assert.deepEqual(told(ledger), before, `${answer}, ${outcome}`);
  }
});

test("L2: with two answers of one machine and one of another, none of them sent again changes the report, in any order", () => {
  const { ledger, epoch, second, own } = parted();
  ledger.expect("r", [{ machine: "C", from: "A", at: Date.now() }]);
  const other = claim(ledger, "C", epoch, 1).forked!.epoch;
  const [first, later, third] = [nonce(), nonce(), nonce()];
  const again = [
    () => settle(ledger, "B", second, "y", own, 1, first), () => settle(ledger, "C", second, "w", other, 0, third), () => settle(ledger, "B", second, "z", own, 1, later),
  ];
  for (const send of again) send();
  const before = told(ledger);
  for (const order of [[0], [1], [2], [0, 2, 1], [2, 0], [1, 0]]) {
    for (const index of order) again[index]!();
    assert.deepEqual(told(ledger), before, `after ${order.join(", ")}`);
  }
});

/** B gives two answers to A2. C is made from B after that, and D replaces B though it is made from A. E is a plain fork of A. */
const twoAnswers = (answers: readonly string[]): Ledger => {
  const all = parted();
  const { ledger, epoch, second, own } = all;
  for (const answer of answers) settle(ledger, "B", second, answer, own, 1);
  closeBoth(all);
  const declared: Expected[] = [{ machine: "C", from: "B", at: Date.now() }, { machine: "D", from: "A", at: Date.now(), replaces: "B" }, { machine: "E", from: "A", at: Date.now() }];
  ledger.expect("r", declared);
  const last = told(ledger).epochs.find(({ id }) => id === own)!.operations;
  present(ledger, "C", claim(ledger, "C", own, last).forked!.epoch, 0, { epoch: own, last });
  for (const machine of ["D", "E"]) present(ledger, machine, claim(ledger, machine, epoch, 1).forked!.epoch, 0, { epoch, last: 1 });
  return ledger;
};
test("L2: two different answers of one machine to one operation leave it, those made from it and those that replaced it not sure", async () => {
  const memoryOf = await loadMemoryOf();
  const control = told(twoAnswers(["y"]));
  for (const { machine } of control.machines) assert.ok(memoryOf(control, machine).sure, `control: with one answer ${machine} is sure`);
  for (const answers of [["y", "z"], ["a2", "z"], ["y", "a2"], ["y", "z", "y"]]) {
    const report = told(twoAnswers(answers));
    assert.deepEqual([report.verdict, report.problems], ["VERIFIED", []], "the verdict stays as it was");
    for (const [machine, sure] of [["A", true], ["B", false], ["C", false], ["D", false], ["E", true]] as const) {
      const said = memoryOf(report, machine);
      assert.equal(said.sure, sure, `${machine}, after ${answers.join(", ")}`);
      if (!said.sure) assert.match(said.why, /\S/);
    }
  }
});

test("L2 (derived): the same answer under another nonce is no second answer", async () => {
  const report = told(twoAnswers(["y", "y"]));
  const memoryOf = await loadMemoryOf();
  for (const { machine } of report.machines) assert.ok(memoryOf(report, machine).sure, machine);
});

// L4

for (const [what, replaces, ask, answer] of [
  ["memoryOf, each replacing the one before", "n - 1", 'memoryOf(report, "m" + replacements)', "[true,10000,0]"],
  ["undoneIn, each replacing the one before", "n - 1", "undoneIn(report)", "[true,null,0]"],
  ["undoneIn, all replacing the first machine", "0", "undoneIn(report)", "[true,null,0]"],
] as const) {
  test(`L4: 10,000 calls and 120 replacements that did nothing fit in a heap of 40 MB, and nothing is undone: ${what}`, { timeout: 120_000 }, () => {
    // A heap that holds the calls some ten times over, and not once for each machine.
    const program = `
      const { memoryOf, undoneIn } = await import(${JSON.stringify(new URL("../src/core/memory.ts", import.meta.url).href)});
      const calls = 10_000, replacements = 120;
      const operations = Array.from({ length: calls }, (_, n) => ({ epoch: "e0", seq: n + 1, machine: "m0", name: "chat", outcome: "ok", response: "msg-" + n, from: null }));
      const epochs = [{ id: "e0", machine: "m0", parent: null, at: null, closed: 1, operations: calls, lacks: [] }], machines = [{ machine: "m0", from: null, replaces: null }];
      for (let n = 1; n <= replacements; n++) {
        epochs.push({ id: "e" + n, machine: "m" + n, parent: "e0", at: calls, closed: 1, operations: 0, lacks: [] });
        machines.push({ machine: "m" + n, from: "m0", replaces: "m" + (${replaces}) });
      }
      const report = { run: "r", verdict: "VERIFIED", count: calls, problems: [], carried: [], operations, epochs, machines };
      const said = ${ask};
      console.log(JSON.stringify([said.sure, said.remembered?.length, said.undone?.length]));`;
    const { status, signal, stdout } = spawnSync(process.execPath, ["--max-old-space-size=40", "--input-type=module", "-e", program], { encoding: "utf8", timeout: 100_000 });
    assert.deepEqual([status, signal, stdout.trim()], [0, null, answer]);
  });
}
