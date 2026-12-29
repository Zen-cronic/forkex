import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type ClaimRequest, type Report } from "../src/core/ledger.ts";

let nonce = 0;
/** What a process keeps in memory. A fork is a copy of this. */
interface Memory { epoch: string | null; last: number }
const claim = (ledger: Ledger, machine: string, memory: Memory, over: Partial<ClaimRequest> = {}): { epoch: string; seq: number } => {
  for (;;) {
    const answer = ledger.claim(machine, { run: "r", epoch: memory.epoch, last: memory.last, nonce: `nonce-${++nonce}`, name: "chat", input: "h", missed: 0, open: [], ...over });
    if ("forked" in answer) Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
    else {
      Object.assign(memory, { epoch: answer.granted.epoch, last: answer.granted.seq });
      return answer.granted;
    }
  }
};
const settle = (ledger: Ledger, machine: string, at: { epoch: string; seq: number }, response: string | null, over: { nonce?: string; outcome?: "ok" | "error" } = {}) =>
  ledger.settle(machine, { run: "r", ...at, current: at.epoch, last: at.seq, nonce: `nonce-${++nonce}`, outcome: "ok", response, ...over }).settled;
const done = (ledger: Ledger, machine: string, memory: Memory, open: string[] = []) =>
  ledger.present(machine, { run: "r", epoch: memory.epoch, last: memory.last, nonce: `nonce-${++nonce}`, missed: 0, open });
/** Declares the machines and closes each, as a complete run does. */
const finish = (ledger: Ledger, memories: Record<string, Memory>): Report => {
  ledger.expect("r", Object.keys(memories));
  for (const [machine, memory] of Object.entries(memories)) done(ledger, machine, memory);
  return ledger.report("r");
};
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
      const report = finish(ledger, Object.fromEntries(memories.map((memory, index) => [`m${index}`, memory])));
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
  const asked = { run: "r", epoch: memory.epoch, last: 1, nonce: "same", name: "chat", input: "h", missed: 0, open: [] };
  assert.deepEqual(ledger.claim("a", asked), ledger.claim("a", asked));
  const at = { epoch: memory.epoch!, seq: 2 };
  assert.equal(settle(ledger, "a", at, "x", { nonce: "s" }), "recorded");
  assert.equal(settle(ledger, "a", at, "x", { nonce: "s" }), "copy");
  assert.equal(finish(ledger, { a: memory }).count, 2);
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
  for (const [what, theirs, count] of [["between claim and send, both machines called: two operations", "two", 2], ["after the answer came, both machines settled it: one operation", "one", 1]] as const) {
    test(`captured ${what}, ${order}`, () => {
      const ledger = new Ledger(":memory:");
      const memory: Memory = { epoch: null, last: 0 };
      const at = claim(ledger, "a", memory);
      const steps = [() => settle(ledger, "a", at, "one"), () => settle(ledger, "b", at, theirs)];
      for (const step of order === "source first" ? steps : steps.reverse()) step();
      const report = finish(ledger, { a: memory, b: { ...memory } });
      assert.deepEqual([report.count, report.verdict], [count, "VERIFIED"]);
    });
  }
}

/** What stands in the way, leaving out that these small cases declare and close nothing. */
const kinds = (ledger: Ledger): string[] => ledger.report("r").problems.map(({ kind }) => kind).filter((kind) => kind !== "undeclared" && kind !== "unclosed");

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
  const { verdict, count, epochs } = finish(ledger, { a: memory, b: { ...memory } });
  assert.deepEqual([verdict, count, epochs.find(({ machine }) => machine === "b")!.operations], ["VERIFIED", 1, 0]);
});

test("a run nobody declared, or that did not close, is not verified", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  assert.deepEqual(ledger.report("r").problems.map(({ kind }) => kind).sort(), ["unclosed", "undeclared"]);
  assert.equal(finish(ledger, { a: memory }).verdict, "VERIFIED");
  call(ledger, "a", memory);
  assert.equal(ledger.report("r").verdict, "UNVERIFIED", "work after a close opens the run again");
});

test("a fork that carries an unsettled operation must say what came of it", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  const at = claim(ledger, "a", memory);
  const child = { ...memory };
  settle(ledger, "a", at, "one");
  ledger.expect("r", ["a", "b"]);
  done(ledger, "a", memory);
  done(ledger, "b", child, [`${at.epoch}#${at.seq}`]);
  assert.deepEqual(kinds(ledger), ["uncertain"]);
  settle(ledger, "b", at, "two");
  assert.deepEqual([ledger.report("r").verdict, ledger.report("r").count], ["VERIFIED", 2]);
});

test("a fork of a fork that repeats its parent's answer adds nothing", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  const at = claim(ledger, "a", memory);
  settle(ledger, "a", at, "one");
  assert.equal(settle(ledger, "c", at, "two"), "separate");
  assert.equal(settle(ledger, "b", at, "two"), "copy");
  assert.equal(finish(ledger, { a: memory, b: { ...memory }, c: { ...memory } }).count, 2);
});

test("an empty answer id proves nothing", () => {
  const ledger = new Ledger(":memory:");
  const at = claim(ledger, "a", { epoch: null, last: 0 });
  settle(ledger, "a", at, "");
  assert.equal(settle(ledger, "b", at, ""), "unresolved");
});

test("a repeated claim still reports what was missed", () => {
  const ledger = new Ledger(":memory:");
  const request: ClaimRequest = { run: "r", epoch: null, last: 0, nonce: "same-nonce-twice", name: "chat", input: "h", missed: 0, open: [] };
  ledger.claim("a", request);
  ledger.claim("a", { ...request, missed: 1 });
  assert.ok(kinds(ledger).includes("missed"));
});

test("a fork of a fork closes every epoch it holds, and no other process's", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  const at = claim(ledger, "a", memory);
  const child = { ...memory };
  settle(ledger, "a", at, "one");
  call(ledger, "b", child);
  const grandchild = { ...child };
  settle(ledger, "b", at, "two");
  // c finishes the first call under its grandparent's epoch, and goes on under its parent's.
  settle(ledger, "c", at, "three");
  call(ledger, "c", grandchild);
  const other: Memory = { epoch: null, last: 0 };
  call(ledger, "c", other);
  assert.equal(finish(ledger, { a: memory, b: child, c: grandchild }).problems.map(({ kind }) => kind).join(), "unclosed");
  done(ledger, "c", other);
  assert.equal(ledger.report("r").verdict, "VERIFIED");
});

test("a ledger file of another layout is refused at the start, not at the first claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "forkline-"));
  try {
    const path = join(directory, "ledger.sqlite");
    new Ledger(path).close();
    new Ledger(path).close();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version = 1");
    db.close();
    assert.throws(() => new Ledger(path), /layout 1/);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
