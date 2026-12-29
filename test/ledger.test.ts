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
const finish = (ledger: Ledger, memories: Record<string, Memory>, { at = Date.now(), from = {} }: { at?: number; from?: Record<string, string> } = {}): Report => {
  ledger.expect("r", Object.keys(memories).map((machine, index, all) => (index === 0 ? { machine, from: null } : { machine, from: from[machine] ?? all[0]!, at })));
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
      const report = finish(ledger, Object.fromEntries(memories.map((memory, index) => [`m${index}`, memory])), settledBefore === 0 ? { at: 0 } : {});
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
  memory.last = 2;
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
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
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
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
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
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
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
  assert.equal(finish(ledger, { a: memory, b: child, c: grandchild }, { from: { c: "b" } }).problems.map(({ kind }) => kind).join(), "unclosed,restarted");
  done(ledger, "c", other);
  assert.equal(ledger.report("r").epochs.every(({ closed }) => closed), true);
});

test("a ledger file of another layout is refused at the start, not at the first claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "forktallie-"));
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

test("a process started anew in a fork cannot answer for the one that died there", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  settle(ledger, "a", claim(ledger, "a", memory), "one");
  const anew: Memory = { epoch: null, last: 0 };
  call(ledger, "b", anew);
  assert.deepEqual(finish(ledger, { a: memory, b: anew }).problems.map(({ kind }) => kind), ["restarted"]);
});

test("a close that arrives late does not close what was opened since", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  const slow = { run: "r", epoch: memory.epoch, last: memory.last, nonce: "a-slow-close", missed: 0, open: [] };
  finish(ledger, { a: memory });
  ledger.present("a", slow);
  call(ledger, "a", memory);
  ledger.present("a", slow);
  ledger.present("a", { ...slow, nonce: "another-slow-close" });
  assert.deepEqual(ledger.report("r").problems.map(({ kind }) => kind), ["unclosed"]);
});

test("a machine that carries another's memory must be declared as its fork", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: null }]);
  done(ledger, "a", memory);
  done(ledger, "b", memory);
  assert.deepEqual(ledger.report("r").problems.map(({ kind }) => kind), ["unexpected"]);
});

test("a machine whose process began twice cannot be vouched for", () => {
  const ledger = new Ledger(":memory:");
  const first: Memory = { epoch: null, last: 0 }, second: Memory = { epoch: null, last: 0 };
  call(ledger, "a", first);
  call(ledger, "a", second);
  done(ledger, "a", first);
  assert.deepEqual(finish(ledger, { a: second }).problems.map(({ kind }) => kind), ["restarted"]);
});

for (const order of ["owner first", "copy first"]) {
  test(`an answer without an id and a copy's answer with one are not told apart, ${order} (A1)`, () => {
    const ledger = new Ledger(":memory:");
    const memory: Memory = { epoch: null, last: 0 };
    const at = claim(ledger, "a", memory);
    const steps = [() => settle(ledger, "a", at, null), () => settle(ledger, "b", at, "one")];
    for (const step of order === "owner first" ? steps : steps.reverse()) step();
    const report = finish(ledger, { a: memory, b: { ...memory } });
    assert.equal(report.verdict, "UNVERIFIED");
    assert.deepEqual(report.problems.map(({ kind }) => kind), ["uncertain"]);
  });
}

test("the owner's answer that matches two copies' is still one operation (A1)", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  const at = claim(ledger, "a", memory);
  for (const machine of ["b", "c", "a"]) settle(ledger, machine, at, "one");
  const report = finish(ledger, { a: memory, b: { ...memory }, c: { ...memory } });
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 1]);
});

/** a, its fork b, and b's fork c, which closed under a's epoch before it worked under b's. */
const closedThenWorked = () => {
  let clock = 1;
  const ledger = new Ledger(":memory:", () => clock);
  const a: Memory = { epoch: null, last: 0 };
  call(ledger, "a", a);
  const b = { ...a };
  clock = 2;
  call(ledger, "b", b);
  const c = { ...b };
  clock = 3;
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: 1 }, { machine: "c", from: "b", at: 2 }]);
  done(ledger, "a", a);
  done(ledger, "b", b);
  const first = { run: "r", epoch: a.epoch, last: 1, nonce: "first-close-of-c", missed: 0, open: [] };
  const answer = ledger.present("c", first);
  call(ledger, "c", c);
  return { ledger, c, first, answer };
};

test("a close that arrives twice closes nothing the second time, whatever epoch was claimed in since (A2)", () => {
  const { ledger, c, first, answer } = closedThenWorked();
  assert.ok(ledger.report("r").problems.some(({ kind }) => kind === "unclosed"), "open before the repeat");
  for (let n = 0; n < 2; n++) {
    assert.deepEqual(ledger.present("c", first), answer, "the repeat gets the same answer");
    const report = ledger.report("r");
    assert.equal(report.verdict, "UNVERIFIED");
    assert.ok(report.problems.some(({ kind }) => kind === "unclosed"));
  }
  done(ledger, "c", c);
  assert.ok(!ledger.report("r").problems.some(({ kind }) => kind === "unclosed"), "a close of its own still counts");
});

test("a close is a repeat only for the same machine in the same run (A2)", () => {
  const ledger = new Ledger(":memory:");
  const memory: Memory = { epoch: null, last: 0 };
  call(ledger, "a", memory);
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
  const close = { epoch: memory.epoch, last: memory.last, nonce: "copied-with-the-memory", missed: 0, open: [] };
  ledger.present("a", { ...close, run: "another", epoch: null, last: 0 });
  ledger.present("a", { ...close, run: "r" });
  ledger.present("b", { ...close, run: "r" });
  assert.deepEqual([ledger.report("r").verdict, ledger.report("r").count], ["VERIFIED", 1]);
});

test("a machine's stored traces stay within its limit (A9)", () => {
  const ledger = new Ledger(":memory:", Date.now, { perMachine: 1_000, perRead: 1_000 });
  const traces = JSON.stringify({ resourceSpans: [], filler: "x".repeat(300) });
  for (let n = 0; n < 5; n++) {
    try {
      ledger.deliver("a", traces.replace("x", String(n)));
    } catch { /* Refusing is one way to stay within it. */ }
  }
  const stored = ledger.deliveries(["a"]).reduce((sum, { otlp }) => sum + otlp.length, 0);
  assert.ok(stored > 0 && stored <= 1_000, `${stored} characters stored`);
});
