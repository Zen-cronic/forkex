import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, type ClaimRequest } from "../src/core/ledger.ts";

let nonce = 0;
/** What a process keeps in memory. A fork is a copy of this. */
interface Memory { epoch: string | null; last: number }
const claim = (ledger: Ledger, machine: string, memory: Memory, over: Partial<ClaimRequest> = {}): { epoch: string; seq: number } => {
  for (;;) {
    const answer = ledger.claim(machine, { run: "r", epoch: memory.epoch, last: memory.last, nonce: `nonce-${++nonce}`, name: "chat", input: "h", missed: 0, ...over });
    if ("forked" in answer) Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
    else {
      Object.assign(memory, { epoch: answer.granted.epoch, last: answer.granted.seq });
      return answer.granted;
    }
  }
};
const settle = (ledger: Ledger, machine: string, at: { epoch: string; seq: number }, response: string | null, over: { nonce?: string; outcome?: "ok" | "error" } = {}) =>
  ledger.settle(machine, { run: "r", ...at, nonce: `nonce-${++nonce}`, outcome: "ok", response, ...over }).settled;
const call = (ledger: Ledger, machine: string, memory: Memory): void => void settle(ledger, machine, claim(ledger, machine, memory), `response-${++nonce}`);

for (let settledBefore = 0; settledBefore <= 4; settledBefore++) {
  for (const machines of [1, 2, 5]) {
    test(`${settledBefore} of 4 calls before a fork into ${machines}`, () => {
      const ledger = new Ledger(":memory:");
      const source: Memory = { epoch: null, last: 0 };
      for (let n = 0; n < settledBefore; n++) call(ledger, "m0", source);
      const memories = Array.from({ length: machines }, () => ({ ...source }));
      // Children first, so nothing leans on the source being heard before them.
      for (const [index, memory] of [...memories.entries()].reverse()) for (let n = settledBefore; n < 4; n++) call(ledger, `m${index}`, memory);
      const report = ledger.report("r");
      assert.equal(report.count, settledBefore + (4 - settledBefore) * machines);
      assert.equal(report.verdict, "VERIFIED");
    });
  }
}

test("a fork of a fork keeps its parentage", () => {
  const ledger = new Ledger(":memory:");
  const a: Memory = { epoch: null, last: 0 };
  call(ledger, "a", a);
  const b = { ...a };
  call(ledger, "b", b);
  const c = { ...b };
  call(ledger, "c", c);
  const { epochs, count } = ledger.report("r");
  assert.equal(count, 3);
  assert.equal(epochs.find(({ machine }) => machine === "c")!.parent, epochs.find(({ machine }) => machine === "b")!.id);
});

test("a claim and a settlement that are sent again change nothing", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  const asked = { run: "r", epoch: memory.epoch, last: 1, nonce: "same", name: "chat", input: "h", missed: 0 };
  assert.deepEqual(ledger.claim("a", asked), ledger.claim("a", asked));
  const at = { epoch: memory.epoch!, seq: 2 };
  assert.equal(settle(ledger, "a", at, "x", { nonce: "s" }), "recorded");
  assert.equal(settle(ledger, "a", at, "x", { nonce: "s" }), "copy");
  assert.equal(ledger.report("r").count, 2);
  assert.equal(ledger.report("r").verdict, "VERIFIED");
});

test("the same input asked twice is two operations", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  call(ledger, "a", memory);
  assert.equal(ledger.report("r").count, 2);
});

for (const order of ["source first", "child first"]) {
  test(`captured between claim and send, both machines called: two operations, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const at = claim(ledger, "a", { epoch: null, last: 0 });
    const steps = [() => settle(ledger, "a", at, "one"), () => settle(ledger, "b", at, "two")];
    for (const step of order === "source first" ? steps : steps.reverse()) step();
    assert.equal(ledger.report("r").count, 2);
    assert.equal(ledger.report("r").verdict, "VERIFIED");
  });
  test(`captured after the answer came, both machines settled it: one operation, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const at = claim(ledger, "a", { epoch: null, last: 0 });
    const steps = [() => settle(ledger, "a", at, "one"), () => settle(ledger, "b", at, "one")];
    for (const step of order === "source first" ? steps : steps.reverse()) step();
    assert.equal(ledger.report("r").count, 1);
    assert.equal(ledger.report("r").verdict, "VERIFIED");
  });
}

const kinds = (ledger: Ledger): string[] => ledger.report("r").problems.map(({ kind }) => kind);

test("a copy whose call broke at the capture leaves the run unverified", () => {
  const ledger = new Ledger(":memory:");
  const at = claim(ledger, "a", { epoch: null, last: 0 });
  assert.equal(settle(ledger, "a", at, "one"), "recorded");
  assert.equal(settle(ledger, "b", at, null, { outcome: "error" }), "unresolved");
  assert.deepEqual(kinds(ledger), ["uncertain"]);
  assert.equal(ledger.report("r").verdict, "UNVERIFIED");
});

test("an operation never settled leaves the run unverified", () => {
  const ledger = new Ledger(":memory:");
  claim(ledger, "a", { epoch: null, last: 0 });
  assert.deepEqual(kinds(ledger), ["unsettled"]);
});

test("two results for one settlement are a conflict", () => {
  const ledger = new Ledger(":memory:");
  const at = claim(ledger, "a", { epoch: null, last: 0 });
  settle(ledger, "a", at, "one", { nonce: "s" });
  assert.equal(settle(ledger, "a", at, "two", { nonce: "s" }), "conflict");
  assert.equal(ledger.report("r").verdict, "UNVERIFIED");
});

test("a machine that was expected and never heard of leaves the run unverified", () => {
  const ledger = new Ledger(":memory:");
  call(ledger, "a", { epoch: null, last: 0 });
  ledger.expect("r", ["a", "b"]);
  assert.deepEqual(kinds(ledger), ["silent"]);
});

test("control: with the machines confused for one another, a fork's work is not told apart", () => {
  // The broken binding: every caller is taken for the source, as if identity came from the guest.
  const ledger = new Ledger(":memory:");
  const source: Memory = { epoch: null, last: 0 };
  call(ledger, "a", source);
  const child = { ...source };
  call(ledger, "a", source);
  call(ledger, "a", child);
  ledger.expect("r", ["a", "b"]);
  assert.equal(ledger.report("r").verdict, "UNVERIFIED");
});

test("a fork that did nothing is known by saying so", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  ledger.expect("r", ["a", "b"]);
  ledger.present("b", { run: "r", epoch: memory.epoch!, last: 1, missed: 0 });
  const { verdict, count, epochs } = ledger.report("r");
  assert.deepEqual([verdict, count, epochs.find(({ machine }) => machine === "b")!.operations], ["VERIFIED", 1, 0]);
});
