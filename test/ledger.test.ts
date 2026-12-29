import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, LedgerError, type ClaimRequest, type Expected, type Report } from "../src/core/ledger.ts";
import { neverCopied } from "./memory-of.ts";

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
  ledger.present(machine, { run: "r", epoch: memory.epoch, last: memory.last, nonce: `nonce-${++nonce}`, ...neverCopied, missed: 0, open });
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
  const slow = { run: "r", epoch: memory.epoch, last: memory.last, nonce: "a-slow-close", ...neverCopied, missed: 0, open: [] };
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
  const first = { run: "r", epoch: a.epoch, last: 1, nonce: "first-close-of-c", ...neverCopied, missed: 0, open: [] };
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
  const close = { epoch: memory.epoch, last: memory.last, nonce: "copied-with-the-memory", ...neverCopied, missed: 0, open: [] };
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

// E10: forks that are announced before they are made

interface Announcement { id: string; source: string; count: number }
type Announcing = Ledger & { forking(run: string, announcement: Announcement): void; expect(run: string, machines: readonly Expected[], forking?: string): void };
const announced: Announcement = { id: "fork-1", source: "a", count: 2 };
const forksOf = (from: string, ...machines: string[]): Expected[] => machines.map((machine) => ({ machine, from, at: 1000 }));
/** A declared source that has made one call, and the memory each of its forks starts with. */
const source = (path = ":memory:"): { ledger: Announcing; a: Memory } => {
  const ledger = new Ledger(path) as unknown as Announcing;
  const a: Memory = { epoch: null, last: 0 };
  call(ledger, "a", a);
  ledger.expect("r", [{ machine: "a", from: null }]);
  return { ledger, a };
};
/** Closes each machine, and gives the verdict with the kinds of the problems. */
const closed = (ledger: Ledger, memory: Memory, ...machines: string[]): [string, string[]] => {
  for (const machine of machines) done(ledger, machine, { ...memory });
  const { verdict, problems } = ledger.report("r");
  return [verdict, problems.map(({ kind }) => kind)];
};
/** What a refused request must leave as it was. */
const stateOf = (ledger: Ledger): unknown => [ledger.report("r"), [...ledger.sources("r")]];

test("E10.2: an announcement that no declaration fulfils leaves an otherwise complete run unverified", () => {
  const { ledger, a } = source();
  assert.deepEqual(closed(ledger, a, "a"), ["VERIFIED", []], "control: without it the run is complete");
  ledger.forking("r", announced);
  assert.deepEqual(closed(ledger, a, "a"), ["UNVERIFIED", ["forking"]]);
});

test("E10.1, E10.2: the same announcement twice is the same as once", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  const once = stateOf(ledger);
  ledger.forking("r", { ...announced });
  assert.deepEqual(stateOf(ledger), once);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []], "one declaration fulfils it");
});

test("E10.1 (derived): an announcement that arrives again after it was fulfilled does not open it again", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  ledger.forking("r", announced);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

for (const [what, changed] of [["source", { source: "z" }], ["count", { count: 3 }]] as const) {
  test(`E10.2: the same id with another ${what} is refused, and the first announcement stands`, () => {
    const { ledger, a } = source();
    ledger.forking("r", announced);
    const before = stateOf(ledger);
    assert.throws(() => ledger.forking("r", { ...announced, ...changed }), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
    ledger.expect("r", forksOf("a", "b", "c"), announced.id);
    assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
  });
}

test("E10.2 (derived): each announcement needs its own declaration", () => {
  const { ledger, a } = source();
  ledger.forking("r", { ...announced, count: 1 });
  ledger.forking("r", { id: "fork-2", source: "a", count: 1 });
  ledger.expect("r", forksOf("a", "b"), "fork-1");
  assert.deepEqual(closed(ledger, a, "a", "b"), ["UNVERIFIED", ["forking"]]);
  ledger.expect("r", forksOf("a", "c"), "fork-2");
  assert.deepEqual(closed(ledger, a, "c"), ["VERIFIED", []]);
});

test("E10.2 (derived): an announcement in one run is no problem of another", () => {
  const { ledger, a } = source();
  ledger.forking("other", announced);
  assert.deepEqual(closed(ledger, a, "a"), ["VERIFIED", []]);
  assert.ok(ledger.report("other").problems.some(({ kind }) => (kind as string) === "forking"));
});

test("E10.2 (derived): an announcement is still there when the ledger's file is opened again", () => {
  const directory = mkdtempSync(join(tmpdir(), "forktallie-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const { ledger, a } = source(path);
    ledger.forking("r", announced);
    ledger.close();
    const again = new Ledger(path);
    assert.deepEqual(closed(again, a, "a"), ["UNVERIFIED", ["forking"]]);
    again.close();
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("E10.3: declaring exactly the announced forks fulfils it, and the same declaration is accepted again", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  const once = stateOf(ledger);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  assert.deepEqual(stateOf(ledger), once);
  assert.deepEqual([...ledger.sources("r")].filter(([, from]) => from), [["b", "a"], ["c", "a"]]);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

for (const [what, id, machines] of [
  ["an id nobody announced", "fork-9", forksOf("a", "b", "c")],
  ["one machine too few", "fork-1", forksOf("a", "b")],
  ["one machine too many", "fork-1", forksOf("a", "b", "c", "d")],
  ["no machine", "fork-1", []],
  ["another source", "fork-1", forksOf("z", "b", "c")],
  ["another source for one machine", "fork-1", [...forksOf("a", "b"), ...forksOf("z", "c")]],
  ["a first machine among the forks", "fork-1", [...forksOf("a", "b"), { machine: "c", from: null }]],
  ["the source beside its forks", "fork-1", [{ machine: "a", from: null }, ...forksOf("a", "b", "c")]],
  ["one machine named twice (derived)", "fork-1", forksOf("a", "b", "b")],
] as const) {
  test(`E10.3: a declaration with ${what} is refused, declares nothing and fulfils nothing`, () => {
    const { ledger, a } = source();
    ledger.forking("r", announced);
    const before = stateOf(ledger);
    assert.throws(() => ledger.expect("r", machines, id), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
    assert.deepEqual(closed(ledger, a, "a"), ["UNVERIFIED", ["forking"]]);
    ledger.expect("r", forksOf("a", "b", "c"), announced.id);
    assert.deepEqual(closed(ledger, a, "b", "c"), ["VERIFIED", []], "the right one is still accepted");
  });
}

test("E10.3: a declaration that is refused for a machine's other facts does not fulfil the announcement", () => {
  const { ledger, a } = source();
  ledger.expect("r", forksOf("a", "c"));
  ledger.forking("r", announced);
  const before = stateOf(ledger);
  // The number and the source are right. The time of c is not the one that was declared.
  assert.throws(() => ledger.expect("r", [...forksOf("a", "b"), { machine: "c", from: "a", at: 1001 }], announced.id), LedgerError);
  assert.deepEqual(stateOf(ledger), before);
  assert.deepEqual(closed(ledger, a, "a", "c"), ["UNVERIFIED", ["forking"]]);
});

test("E10.3 (derived): an id announced in another run is unknown in this one", () => {
  const { ledger } = source();
  ledger.forking("other", announced);
  const before = stateOf(ledger);
  assert.throws(() => ledger.expect("r", forksOf("a", "b", "c"), announced.id), LedgerError);
  assert.deepEqual(stateOf(ledger), before);
});

test("E10.3: a declaration that names no announcement is kept, and fulfils none", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  ledger.expect("r", forksOf("a", "b", "c"));
  assert.deepEqual([...ledger.sources("r")].filter(([, from]) => from), [["b", "a"], ["c", "a"]]);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["UNVERIFIED", ["forking"]]);
});

for (const [what, declare] of [
  ["one machine that was declared without an announcement", (ledger: Announcing) => ledger.expect("r", forksOf("a", "c"))],
  ["machines that were all declared without an announcement", (ledger: Announcing) => ledger.expect("r", forksOf("a", "b", "c"))],
  ["the machines of another announcement", (ledger: Announcing) => {
    ledger.forking("r", { ...announced, id: "fork-0" });
    ledger.expect("r", forksOf("a", "b", "c"), "fork-0");
  }],
] as const) {
  test(`E10.8: a declaration that names an open announcement and ${what} is refused, and declares and fulfils nothing`, () => {
    const { ledger, a } = source();
    declare(ledger);
    ledger.forking("r", announced);
    const before = stateOf(ledger);
    // The source, the number and the times are right, so only the earlier declaration can be what is refused.
    assert.throws(() => ledger.expect("r", forksOf("a", "b", "c"), announced.id), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
    ledger.expect("r", forksOf("a", "d", "e"), announced.id);
    assert.deepEqual(closed(ledger, a, "a", ...ledger.sources("r").keys()), ["VERIFIED", []], "new machines still fulfil it");
  });
}

test("E10.8 (derived): a machine declared in another run is new to this one", () => {
  const { ledger, a } = source();
  ledger.expect("other", forksOf("a", "b", "c"));
  ledger.forking("r", announced);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

test("E10.9: a fulfilled announcement accepts the same declaration again, in any order", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  const once = stateOf(ledger);
  for (const again of [forksOf("a", "b", "c"), forksOf("a", "c", "b")]) {
    ledger.expect("r", again, announced.id);
    assert.deepEqual(stateOf(ledger), once);
  }
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

for (const [what, machines] of [
  ["other machines", forksOf("a", "d", "e")],
  ["one other machine", forksOf("a", "b", "d")],
  ["a machine that was declared without it", forksOf("a", "b", "x")],
  ["one machine fewer", forksOf("a", "b")],
  ["one machine more", forksOf("a", "b", "c", "d")],
  ["another source", forksOf("z", "b", "c")],
  ["another time", [...forksOf("a", "b"), { machine: "c", from: "a", at: 1001 }]],
] as const) {
  test(`E10.9: a fulfilled announcement refuses a declaration with ${what}, which declares nothing`, () => {
    const { ledger, a } = source();
    ledger.forking("r", announced);
    ledger.expect("r", forksOf("a", "b", "c"), announced.id);
    ledger.expect("r", forksOf("a", "x"));
    const before = stateOf(ledger);
    assert.throws(() => ledger.expect("r", machines, announced.id), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
    ledger.expect("r", forksOf("a", "b", "c"), announced.id);
    assert.deepEqual(closed(ledger, a, "a", "b", "c", "x"), ["VERIFIED", []], "it is still fulfilled");
  });
}

test("E10: an id belongs to its run, so two runs may each use the same one", () => {
  const { ledger, a } = source();
  ledger.forking("r", announced);
  // Another source and count, which one run would refuse under the same id.
  ledger.forking("other", { id: announced.id, source: "z", count: 1 });
  const isOpen = (run: string): boolean => ledger.report(run).problems.some(({ kind }) => (kind as string) === "forking");
  ledger.expect("other", forksOf("z", "y"), announced.id);
  assert.deepEqual([isOpen("r"), isOpen("other")], [true, false]);
  ledger.expect("r", forksOf("a", "b", "c"), announced.id);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

// F13 to F15: machines that replace another

type Replacing = Expected & { replaces?: string };
type Listed = { machine: string; from: string | null; replaces: string | null };
const machinesOf = (ledger: Ledger, run = "r"): Listed[] => (ledger.report(run) as unknown as { machines: Listed[] }).machines;
const replacing = (machine: string, replaces: string, from = "a"): Replacing => ({ machine, from, at: 1000, replaces });

test("F13: a declaration says which machine the new one replaces, and is accepted again", () => {
  const { ledger, a } = source();
  ledger.forking("r", { ...announced, count: 1 });
  ledger.expect("r", [replacing("b", "a")], announced.id);
  const once = stateOf(ledger);
  ledger.expect("r", [replacing("b", "a")], announced.id);
  ledger.expect("r", [replacing("b", "a")]);
  assert.deepEqual(stateOf(ledger), once);
  assert.deepEqual(machinesOf(ledger).at(-1), { machine: "b", from: "a", replaces: "a" });
  assert.deepEqual(closed(ledger, a, "a", "b"), ["VERIFIED", []]);
});

for (const [what, declare] of [
  ["itself", replacing("d", "d")],
  ["a machine nobody declared", replacing("d", "z")],
  ["a machine declared in another run only (derived)", replacing("d", "elsewhere")],
] as const) {
  test(`F13: a machine that is to replace ${what} is refused, and nothing is declared`, () => {
    const { ledger } = source();
    ledger.expect("other", [{ machine: "elsewhere", from: null }]);
    const before = stateOf(ledger);
    assert.throws(() => ledger.expect("r", [...forksOf("a", "c"), declare]), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
  });
}

for (const [what, first, second] of [
  ["another replaced machine", replacing("d", "b"), replacing("d", "c")],
  ["no replaced machine", replacing("d", "b"), forksOf("a", "d")[0]!],
  ["a replaced machine it had not (derived)", forksOf("a", "d")[0]!, replacing("d", "b")],
] as const) {
  for (const forking of [undefined, "fork-1"]) {
    test(`F13: a machine declared again with ${what} is refused${forking ? ", under its announcement too" : ""}, and the first declaration stands`, () => {
      const { ledger } = source();
      ledger.expect("r", forksOf("a", "b", "c"));
      if (forking) ledger.forking("r", { id: forking, source: "a", count: 1 });
      ledger.expect("r", [first], forking);
      const before = stateOf(ledger);
      assert.throws(() => ledger.expect("r", [second], forking), LedgerError);
      assert.deepEqual(stateOf(ledger), before);
      ledger.expect("r", [first], forking);
      assert.equal(machinesOf(ledger).at(-1)!.replaces, (first as Replacing).replaces ?? null);
    });
  }
}

test("F13 (derived): two machines may replace the same one", () => {
  const { ledger, a } = source();
  ledger.expect("r", [replacing("b", "a")]);
  ledger.expect("r", [replacing("c", "a")]);
  assert.deepEqual(machinesOf(ledger).map(({ replaces }) => replaces), [null, "a", "a"]);
  assert.deepEqual(closed(ledger, a, "a", "b", "c"), ["VERIFIED", []]);
});

/** Histories of a machine and its replacement, which starts with the memory a has after one call. */
const histories: [string, string[], (ledger: Announcing, a: Memory, b: Memory) => void][] = [
  ["both worked and closed", [], (ledger, a, b) => {
    settle(ledger, "a", claim(ledger, "a", a), "msg-2");
    settle(ledger, "b", claim(ledger, "b", b), "msg-3");
    for (const [machine, memory] of [["a", a], ["b", b]] as const) done(ledger, machine, memory);
  }],
  ["the replaced machine never closed", ["unclosed"], (ledger, a, b) => {
    settle(ledger, "a", claim(ledger, "a", a), "msg-2");
    done(ledger, "b", b);
  }],
  ["the replacement was never heard of", ["silent"], (ledger, a) => void done(ledger, "a", a)],
  ["the replacement repeated an answer", ["repeated"], (ledger, a, b) => {
    settle(ledger, "a", claim(ledger, "a", a), "msg-2");
    settle(ledger, "b", claim(ledger, "b", b), "msg-2");
    for (const [machine, memory] of [["a", a], ["b", b]] as const) done(ledger, machine, memory);
  }],
  ["the replacement does not know what came of a call", ["uncertain"], (ledger, a, b) => {
    const at = claim(ledger, "a", a);
    Object.assign(b, a);
    settle(ledger, "a", at, "msg-2");
    done(ledger, "a", a);
    done(ledger, "b", b, [`${at.epoch}#${at.seq}`]);
  }],
  ["another replacement was announced and never declared", ["forking"], (ledger, a, b) => {
    ledger.forking("r", { id: "fork-2", source: "a", count: 1 });
    for (const [machine, memory] of [["a", a], ["b", b]] as const) done(ledger, machine, memory);
  }],
];
for (const [what, expected, live] of histories) {
  test(`F14: saying what a machine replaces changes nothing but that field: ${what}`, () => {
    const [plain, told] = [false, true].map((says) => {
      const ledger = new Ledger(":memory:", () => 5000) as unknown as Announcing;
      const a: Memory = { epoch: null, last: 0 };
      settle(ledger, "a", claim(ledger, "a", a), "msg-1");
      ledger.expect("r", [{ machine: "a", from: null }]);
      ledger.expect("r", [says ? replacing("b", "a") : forksOf("a", "b")[0]!]);
      live(ledger, a, { ...a });
      const { machines, ...report } = ledger.report("r") as Report & { machines?: Listed[] };
      // The ledger draws the names of its epochs, and what it lists may stand in the order of those names.
      const named = JSON.parse(report.epochs.reduce((all, { id, machine }) => all.replaceAll(id, `epoch-of-${machine}`), JSON.stringify(report))) as Report;
      const sorted = <Thing>(things: Thing[]): Thing[] => things.sort((one, other) => (JSON.stringify(one) < JSON.stringify(other) ? -1 : 1));
      const problems = named.problems.map(({ kind, detail }) => ({ kind, detail: detail.split(/[\s,]+/).sort().join(" ") }));
      return { machines, report: { ...named, epochs: sorted(named.epochs), operations: sorted(named.operations), problems: sorted(problems) } };
    });
    assert.deepEqual(told!.report, plain!.report);
    assert.deepEqual(plain!.report.problems.map(({ kind }) => kind), expected, "control: the history is the one it is called");
    assert.deepEqual([plain!.machines, told!.machines], [null, "a"].map((replaces) => [{ machine: "a", from: null, replaces: null }, { machine: "b", from: "a", replaces }]));
  });
}

test("F15: the report lists the declared machines in the order they were declared", () => {
  const ledger = new Ledger(":memory:");
  assert.deepEqual(machinesOf(ledger), [], "none is declared");
  call(ledger, "unheard-of", { epoch: null, last: 0 });
  ledger.expect("r", [{ machine: "z", from: null }]);
  ledger.expect("other", [{ machine: "elsewhere", from: null }]);
  ledger.expect("r", [...forksOf("z", "m", "b"), { machine: "a", from: "m", at: 2000 }]);
  ledger.expect("r", [replacing("c", "m", "z")]);
  // Said again, in another order.
  ledger.expect("r", [...forksOf("z", "b"), { machine: "z", from: null }]);
  assert.deepEqual(machinesOf(ledger), [
    { machine: "z", from: null, replaces: null }, { machine: "m", from: "z", replaces: null }, { machine: "b", from: "z", replaces: null },
    { machine: "a", from: "m", replaces: null }, { machine: "c", from: "z", replaces: "m" },
  ]);
});

test("F13, F15 (derived): what a machine replaces is still there when the ledger's file is opened again", () => {
  const directory = mkdtempSync(join(tmpdir(), "forktallie-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const { ledger } = source(path);
    ledger.expect("r", [replacing("b", "a")]);
    ledger.close();
    const again = new Ledger(path);
    assert.deepEqual(machinesOf(again), [{ machine: "a", from: null, replaces: null }, { machine: "b", from: "a", replaces: "a" }]);
    again.close();
  } finally {
    rmSync(directory, { recursive: true });
  }
});

for (const order of ["before", "after"]) {
  test(`F13: a machine may not replace one that is first declared in the same request, ${order} it`, () => {
    const { ledger } = source();
    const before = stateOf(ledger);
    const both = [forksOf("a", "b")[0]!, replacing("c", "b")];
    assert.throws(() => ledger.expect("r", order === "before" ? both : both.reverse()), LedgerError);
    assert.deepEqual(stateOf(ledger), before);
    ledger.expect("r", forksOf("a", "b"));
    ledger.expect("r", [...forksOf("a", "b"), replacing("c", "b")]);
    assert.equal(machinesOf(ledger).at(-1)!.replaces, "b", "one declared earlier may stand beside it (derived)");
  });
}

// H1

/** The sources that the run's problems of kind `undeclared` name, among these. */
const missing = (ledger: Ledger, ...sources: string[]): string[] =>
  sources.filter((name) => ledger.report("r").problems.some(({ kind, detail }) => kind === "undeclared" && new RegExp(`\\b${name}\\b`).test(detail)));

test("H1: a run whose forked machine has a source nobody declared is UNVERIFIED, until the source is declared", () => {
  const ledger = new Ledger(":memory:");
  const b: Memory = { epoch: null, last: 0 };
  ledger.expect("r", [{ machine: "fork", from: "origin", at: 1000 }]);
  call(ledger, "fork", b);
  done(ledger, "fork", b);
  assert.deepEqual([...ledger.sources("r").keys()], ["fork"], "the declaration is accepted");
  const { verdict, problems } = ledger.report("r");
  assert.deepEqual([verdict, problems.map(({ kind }) => kind), missing(ledger, "origin")], ["UNVERIFIED", ["undeclared"], ["origin"]]);
  ledger.expect("r", [{ machine: "origin", from: null }]);
  assert.ok(!ledger.report("r").problems.some(({ kind }) => kind === "undeclared"));
  done(ledger, "origin", { epoch: null, last: 0 });
  assert.deepEqual([ledger.report("r").verdict, ledger.report("r").count], ["VERIFIED", 1]);
});

test("H1: the order of declarations does not matter, in one request or in several", () => {
  const origin: Expected = { machine: "origin", from: null }, fork: Expected = { machine: "fork", from: "origin", at: 1000 };
  const reports = [[[origin, fork]], [[fork, origin]], [[origin], [fork]], [[fork], [origin]]].map((requests) => {
    const ledger = new Ledger(":memory:");
    for (const machines of requests) ledger.expect("r", machines);
    for (const machine of ["origin", "fork"]) done(ledger, machine, { epoch: null, last: 0 });
    return [ledger.report("r").verdict, kinds(ledger), missing(ledger, "origin", "fork")];
  });
  assert.deepEqual(reports, Array(4).fill(["VERIFIED", [], []]));
});

test("H1 (derived): each source that is missing is named, further back too, and one declared in another run is missing in this one", () => {
  const { ledger } = source();
  ledger.expect("other", [{ machine: "elsewhere", from: null }]);
  ledger.expect("r", [...forksOf("a", "fine"), ...forksOf("elsewhere", "one", "two"), ...forksOf("nobody", "three"), ...forksOf("three", "four")]);
  assert.deepEqual(missing(ledger, "a", "elsewhere", "nobody", "three"), ["elsewhere", "nobody"]);
  ledger.expect("r", [{ machine: "nobody", from: null }]);
  assert.deepEqual(missing(ledger, "elsewhere", "nobody"), ["elsewhere"]);
});
