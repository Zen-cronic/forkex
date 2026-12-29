// G1 to G8: which calls a machine remembers and which were undone, in the worked cases of spec G, played with the real
// client and ledger, and what the ledger keeps for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type ClaimRequest, type PresentRequest, type Report } from "../src/core/ledger.ts";
import { serve, tell } from "../src/service/server.ts";
import { loadMemoryOf, named, neverCopied, type Carried, type Memory, type Told } from "./memory-of.ts";
import { Process, type Pending } from "./process.ts";

const told = (ledger: Ledger): Told => ledger.report("r") as Told;

/** Machines that run the real client, and a real ledger. The test says when each message arrives and each call ends. */
class World {
  readonly ledger = new Ledger(":memory:", () => ++this.#clock);
  readonly processes = new Map<string, Process>();
  /** What each machine sent, and what the ledger answered. */
  readonly sent: { machine: string; path: string; body: any; answer: any }[] = [];
  #clock = 0;
  #drawn = 0;
  readonly #fresh = (): string => `value-${++this.#drawn}`;

  constructor() {
    this.processes.set("A", new Process([], this.#fresh));
    this.ledger.expect("r", [{ machine: "A", from: null }]);
  }
  #of(machine: string): Process {
    return this.processes.get(machine)!;
  }
  waiting(machine: string, accept: (pending: Pending) => boolean): number[] {
    return [...this.#of(machine).pending].filter(([, pending]) => accept(pending)).map(([n]) => n);
  }
  /** The ledger gets the message. Its answer is on the way. */
  reach(machine: string, n: number): void {
    const pending = this.#of(machine).pending.get(n)!;
    const answer = tell(this.ledger, machine, pending.path, pending.body);
    this.sent.push({ machine, path: pending.path, body: JSON.parse(pending.body), answer });
    pending.reached = { answer: { status: 200, text: JSON.stringify(answer) } };
  }
  /** The machine gets the answer, or finds its connection dead. */
  async hear(machine: string, n: number): Promise<void> {
    const { dead, reached } = this.#of(machine).pending.get(n)!;
    await this.#of(machine).take({ end: n, value: dead ? undefined : reached!.answer, failed: dead === true });
  }
  /** Plays all that these messages lead to, until nothing of them is left on the way. */
  async run(machine: string, accept: (pending: Pending) => boolean = () => true): Promise<void> {
    for (;;) {
      const [next] = this.waiting(machine, (pending) => pending.kind === "wait" || (pending.kind === "send" && accept(pending)));
      if (next === undefined) return;
      const pending = this.#of(machine).pending.get(next)!;
      if (pending.kind === "wait") await this.#of(machine).take({ end: next, value: undefined, failed: false });
      else {
        if (!pending.dead && !pending.reached) this.reach(machine, next);
        await this.hear(machine, next);
      }
    }
  }
  /** Starts an operation, and gives its claim, which nobody has yet. */
  async claim(machine: string): Promise<number> {
    await this.#of(machine).take({ do: "start" });
    return Math.max(...this.waiting(machine, ({ path }) => path.endsWith("/claim")));
  }
  /** Starts an operation whose call is under way, and gives that call. */
  async begin(machine: string): Promise<number> {
    await this.claim(machine);
    await this.run(machine);
    return Math.max(...this.waiting(machine, ({ kind }) => kind === "call"));
  }
  /** The call ends with this answer. Its settlement is sent only if the test lets it go. */
  async end(machine: string, call: number, answer: string, settle = true): Promise<void> {
    await this.#of(machine).take({ end: call, value: answer, failed: false });
    if (settle) await this.run(machine);
  }
  async work(machine: string, answer: string): Promise<void> {
    await this.end(machine, await this.begin(machine), answer);
  }
  /** Every call under way ends, with these answers in turn. */
  async finish(machine: string, ...answers: string[]): Promise<void> {
    const calls = this.waiting(machine, ({ kind }) => kind === "call");
    assert.equal(calls.length, answers.length, `control: calls under way in ${machine}`);
    for (const [index, call] of calls.entries()) await this.end(machine, call, answers[index]!);
  }
  async close(...machines: string[]): Promise<void> {
    for (const machine of machines) {
      await this.#of(machine).take({ do: "close" });
      await this.run(machine);
    }
  }
  /** A point of the machine: its memory as it is now. */
  async point(machine: string): Promise<{ of: string; at: number; memory: Process }> {
    return { of: machine, at: ++this.#clock, memory: await this.#of(machine).copy(this.#fresh, false) };
  }
  async from(point: { of: string; at: number; memory: Process }, machine: string, replaces?: string): Promise<void> {
    this.processes.set(machine, await point.memory.copy(this.#fresh, false));
    this.ledger.expect("r", [{ machine, from: point.of, at: point.at, ...(replaces === undefined ? {} : { replaces }) }]);
  }
}

/** The calls by the names of the spec: B1 is the first in B's epoch. */
const names = (operations: { machine: string; seq: number }[]): string => operations.map(({ machine, seq }) => `${machine}${seq}`).sort().join(" ");
async function assertRemembers(ledger: Ledger, expected: Record<string, [remembered: string, undone: string | null]>): Promise<void> {
  const memoryOf = await loadMemoryOf();
  const report = told(ledger);
  assert.deepEqual([report.verdict, report.problems], ["VERIFIED", []]);
  for (const [machine, [remembered, undone]] of Object.entries(expected)) {
    const said = memoryOf(report, machine);
    assert.ok(said.sure, `${machine}: ${said.sure ? "" : said.why}`);
    assert.deepEqual([names(said.remembered), said.undone && names(said.undone)], [remembered, undone], machine);
    for (const list of [said.remembered, said.undone ?? []]) assert.deepEqual(list, report.operations.filter((one) => list.some((other) => named(one) === named(other))), "in the report's order, and as they stand there");
  }
}
const played = (what: string, history: (world: World) => Promise<void>, expected: Record<string, [string, string | null]>): void => {
  test(`G6, G8: ${what}`, async () => {
    const world = new World();
    await history(world);
    await assertRemembers(world.ledger, expected);
  });
};

// The worked cases

/** Case 1, up to and with B's first call. */
const one = async (w: World) => {
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B", "A");
  await w.work("B", "b1");
  return p;
};
played("case 1: a call after the point is undone", async (w) => {
  await one(w);
  await w.close("A", "B");
}, { A: ["A1 A2", null], B: ["A1 B1", "A2"] });

played("case 2: a second rollback to the same point undoes the first replacement's call too", async (w) => {
  const p = await one(w);
  await w.from(p, "C", "B");
  await w.work("C", "c1");
  await w.close("A", "B", "C");
}, { A: ["A1 A2", null], B: ["A1 B1", "A2"], C: ["A1 C1", "A2 B1"] });

played("case 3: a rollback to a point of the replacement keeps what it did before that", async (w) => {
  await one(w);
  const q = await w.point("B");
  await w.work("B", "b2");
  await w.from(q, "C", "B");
  await w.work("C", "c1");
  await w.close("A", "B", "C");
}, { A: ["A1 A2", null], B: ["A1 B1 B2", "A2"], C: ["A1 B1 C1", "A2 B2"] });

/** Case 4: a call under way at the point, which B sends again. */
const four = async (w: World, answer = "y"): Promise<void> => {
  await w.begin("A");
  const p = await w.point("A");
  await w.finish("A", "x");
  await w.from(p, "B", "A");
  await w.finish("B", answer);
};
played("case 4: a call in flight at the point is undone when the replacement gets another answer", async (w) => {
  await four(w);
  await w.close("A", "B");
}, { A: ["A1", null], B: ["B1", "A1"] });

played("case 5: a call in flight at the point is not undone when the replacement has the same answer", async (w) => {
  await four(w, "x");
  await w.close("A", "B");
}, { A: ["A1", null], B: ["A1", ""] });

played("case 6: a machine made from the replacement has the replacement's answer", async (w) => {
  await four(w);
  await w.from(await w.point("B"), "C", "B");
  await w.close("A", "B", "C");
}, { A: ["A1", null], B: ["B1", "A1"], C: ["B1", "A1"] });

played("case 7: a copy that settles before its source has the same call", async (w) => {
  await w.begin("A");
  const p = await w.point("A");
  await w.finish("A", "x");
  await w.from(p, "B", "A");
  await w.end("B", w.waiting("B", ({ kind }) => kind === "call")[0]!, "y", false);
  await w.from(await w.point("B"), "C", "B");
  await w.run("C");
  await w.run("B");
  assert.deepEqual(w.sent.filter(({ path, machine }) => path.endsWith("/settle") && machine !== "A").map(({ machine, answer }) => [machine, answer.settled]), [["C", "separate"], ["B", "copy"]], "control: C is first");
  await w.close("A", "B", "C");
}, { A: ["A1", null], B: ["C1", "A1"], C: ["C1", "A1"] });

played("case 8: a call that ended before the point is remembered, though a claim sent again was written before it", async (w) => {
  await w.work("A", "a1");
  const second = await w.claim("A"), third = await w.claim("A");
  w.reach("A", second);
  await w.hear("A", second);
  await w.end("A", w.waiting("A", ({ kind }) => kind === "call")[0]!, "a2", false);
  await w.run("A", ({ path }) => path.endsWith("/settle"));
  const p = await w.point("A");
  assert.equal(w.waiting("A", ({ path }) => path.endsWith("/claim"))[0], third, "control: the third claim is still on the way");
  await w.run("A");
  await w.finish("A", "a3");
  await w.from(p, "B", "A");
  await w.run("B");
  await w.finish("B", "b1");
  await w.close("A", "B");
  const again = w.sent.find(({ machine, path }) => machine === "B" && path.endsWith("/claim"))!.body as ClaimRequest;
  assert.equal(again.last, 1, "control: it says what was so when it was written");
  const close = w.sent.find(({ machine, path }) => machine === "B" && path.endsWith("/present"))!.body as { came?: unknown };
  assert.deepEqual(close.came, { epoch: again.epoch, last: 2 });
}, { A: ["A1 A2 A3", null], B: ["A1 A2 B1", "A3"] });

played("case 9, with the real client: a call whose grant the point never heard is undone", async (w) => {
  await w.work("A", "a1");
  const second = await w.claim("A"), third = await w.claim("A");
  w.reach("A", second);
  w.reach("A", third);
  await w.hear("A", third);
  await w.end("A", w.waiting("A", ({ kind }) => kind === "call")[0]!, "a3", false);
  await w.run("A", ({ path }) => path.endsWith("/settle"));
  const p = await w.point("A");
  await w.hear("A", second);
  await w.finish("A", "a2");
  await w.from(p, "B", "A");
  await w.run("B");
  await w.finish("B", "b1");
  await w.close("A", "B");
}, { A: ["A1 A2 A3", null], B: ["A1 A3 B1", "A2"] });

played("case 10: a machine made from a plain fork may replace the first machine", async (w) => {
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B");
  await w.work("B", "b1");
  const q = await w.point("B");
  await w.work("B", "b2");
  await w.from(q, "C", "A");
  await w.work("C", "c1");
  await w.close("A", "B", "C");
}, { A: ["A1 A2", null], B: ["A1 B1 B2", null], C: ["A1 B1 C1", "A2"] });

played("case 11: a rollback to a newer point brings a call back that the one before had undone", async (w) => {
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  const q = await w.point("A");
  await w.work("A", "a3");
  await w.from(p, "B", "A");
  await w.work("B", "b1");
  await w.from(q, "C", "B");
  await w.close("A", "B", "C");
}, { A: ["A1 A2 A3", null], B: ["A1 B1", "A2 A3"], C: ["A1 A2", "A3 B1"] });

test("G7: case 12: a replacement nobody heard makes the run UNVERIFIED, and nothing is sure", async () => {
  const w = new World();
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B", "A");
  await w.from(p, "C", "B");
  await w.close("A", "C");
  const memoryOf = await loadMemoryOf();
  for (const machine of ["A", "B", "C"]) assertUnsure(memoryOf(told(w.ledger), machine), /UNVERIFIED/);
});

// The orders that the real client may not send, by hand

let drawn = 0;
const nonce = (): string => `nonce-of-this-test-${++drawn}`;
const claim = (ledger: Ledger, machine: string, epoch: string | null, last: number, one = nonce()) =>
  ledger.claim(machine, { run: "r", epoch, last, nonce: one, name: "chat", input: "h", missed: 0, open: [] }) as { granted?: { epoch: string; seq: number }; forked?: { epoch: string } };
const settle = (ledger: Ledger, machine: string, at: { epoch: string; seq: number }, response: string | null, current = at.epoch, last = at.seq, one = nonce(), outcome: "ok" | "error" = "ok"): string =>
  ledger.settle(machine, { run: "r", ...at, current, last, nonce: one, outcome, response }).settled;
type Came = { epoch: string; last: number } | null;
const present = (ledger: Ledger, machine: string, epoch: string | null, last: number, came: Came = null): void => {
  const body = { run: "r", epoch, last, nonce: nonce(), missed: 0, open: [], came };
  ledger.present(machine, body as PresentRequest);
};
/** A has finished its first call. B is declared as made from it, and as its replacement. */
const started = (path = ":memory:") => {
  const ledger = new Ledger(path);
  const first = claim(ledger, "A", null, 0).granted!;
  settle(ledger, "A", first, "a1");
  ledger.expect("r", [{ machine: "A", from: null }]);
  ledger.expect("r", [{ machine: "B", from: "A", at: Date.now(), replaces: "A" }]);
  return { ledger, epoch: first.epoch };
};
/** Cases 8 and 9 by hand. `spoken` leaves out the two facts that only `memoryOf` needs. */
const eight = (spoken = true): Ledger => {
  const { ledger, epoch } = started();
  const third = nonce();
  settle(ledger, "A", claim(ledger, "A", epoch, 1).granted!, "a2");
  settle(ledger, "A", claim(ledger, "A", epoch, 1, third).granted!, "a3", epoch, 3);
  const own = claim(ledger, "B", epoch, 1, spoken ? third : nonce()).forked!.epoch;
  settle(ledger, "B", claim(ledger, "B", own, 0).granted!, "b1");
  present(ledger, "A", epoch, 3);
  present(ledger, "B", own, 1, spoken ? { epoch, last: 2 } : null);
  return ledger;
};
const nine = (spoken = true): Ledger => {
  const { ledger, epoch } = started();
  const second = nonce();
  const at = claim(ledger, "A", epoch, 1, second).granted!;
  settle(ledger, "A", claim(ledger, "A", epoch, 1).granted!, "a3");
  settle(ledger, "A", at, "a2", epoch, 3);
  const own = claim(ledger, "B", epoch, 3, spoken ? second : nonce()).forked!.epoch;
  settle(ledger, "B", claim(ledger, "B", own, 0).granted!, "b1");
  present(ledger, "A", epoch, 3);
  present(ledger, "B", own, 1, spoken ? { epoch, last: 3 } : null);
  return ledger;
};
test("G6, G8: case 8, by hand", () => assertRemembers(eight(), { A: ["A1 A2 A3", null], B: ["A1 A2 B1", "A3"] }));
test("G6, G8: case 9, by hand", () => assertRemembers(nine(), { A: ["A1 A2 A3", null], B: ["A1 A3 B1", "A2"] }));

// What the ledger keeps

const epochOf = (ledger: Ledger, machine: string) => told(ledger).epochs.find((epoch) => epoch.machine === machine)!;

test("G1: the report says which answer a machine got to a call that another one claimed", () => {
  const { ledger, epoch } = started();
  const at = claim(ledger, "A", epoch, 1).granted!;
  assert.deepEqual(told(ledger).carried, [], "nothing yet, and nothing for one's own calls");
  settle(ledger, "A", at, "x");
  const same = nonce();
  for (let n = 0; n < 2; n++) settle(ledger, "B", at, "y", at.epoch, at.seq, same);
  settle(ledger, "C", at, "x");
  const origin = named(at);
  const sorted = (all: Carried[]): Carried[] => [...all].sort((one, other) => (one.machine < other.machine ? -1 : 1));
  assert.deepEqual(sorted(told(ledger).carried), [{ machine: "B", origin, response: "y" }, { machine: "C", origin, response: "x" }]);
});

test("G1: a carried call that was settled without an answer id adds nothing", () => {
  const { ledger, epoch } = started();
  const at = claim(ledger, "A", epoch, 1).granted!;
  settle(ledger, "A", at, "x");
  settle(ledger, "B", at, null);
  settle(ledger, "C", at, null, at.epoch, at.seq, nonce(), "error");
  assert.deepEqual(told(ledger).carried, []);
});

test("G2: a claim sent again that was granted to the other machine is lacking, once each, in rising order", () => {
  const { ledger, epoch } = started();
  const [second, third] = [nonce(), nonce()];
  for (const one of [second, third]) claim(ledger, "A", epoch, 1, one);
  for (const one of [third, second, third]) claim(ledger, "B", epoch, 1, one);
  assert.deepEqual([epochOf(ledger, "A").lacks, epochOf(ledger, "B").lacks], [[], [2, 3]]);
});

test("G2: a new claim, and a machine's own claim sent again, lack nothing", () => {
  const { ledger, epoch } = started();
  const own = nonce();
  for (let n = 0; n < 2; n++) claim(ledger, "A", epoch, 1, own);
  claim(ledger, "B", epoch, 1);
  assert.deepEqual(told(ledger).epochs.map(({ lacks }) => lacks), [[], []]);
});

for (const [what, last, at] of [["higher raises it", 2, 2], ["lower leaves it", 0, 1]] as const) {
  test(`G3: a close that came from a ${what}`, () => {
    const { ledger, epoch } = started();
    for (let n = 0; n < 2; n++) claim(ledger, "A", epoch, 1);
    const own = claim(ledger, "B", epoch, 1).forked!.epoch;
    assert.equal(epochOf(ledger, "B").at, 1);
    present(ledger, "B", own, 0, { epoch, last });
    assert.equal(epochOf(ledger, "B").at, at);
    present(ledger, "B", own, 0);
    assert.equal(epochOf(ledger, "B").at, at, "a close without it changes nothing");
  });
}

test("G3: a close never raises it above the highest number that was claimed", () => {
  const { ledger, epoch } = started();
  for (let n = 0; n < 2; n++) claim(ledger, "A", epoch, 1);
  const own = claim(ledger, "B", epoch, 1).forked!.epoch;
  present(ledger, "B", own, 0, { epoch, last: 99 });
  assert.ok(epochOf(ledger, "B").at! <= 3, `it is ${epochOf(ledger, "B").at}`);
});

/** The service, with every caller taken for machine A. */
async function closing(came: object): Promise<{ status: number; closed: number }> {
  const { ledger, epoch } = started();
  const server = serve(ledger, { whoIs: async () => ({ id: "A" }), isHost: () => false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { status } = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/forktallie/present`, { method: "POST", body: JSON.stringify({ run: "r", epoch, last: 1, nonce: nonce(), missed: 0, open: [], ...came }) });
    return { status, closed: epochOf(ledger, "A").closed };
  } finally {
    server.close();
  }
}
for (const [what, came] of [
  ["no came", {}], ["came as text", { came: "e" }], ["came as a number", { came: 1 }], ["came as a list", { came: [] }], ["an empty came", { came: {} }],
  ["came without its epoch", { came: { last: 1 } }], ["came without its last", { came: { epoch: "e" } }], ["came with an empty epoch", { came: { epoch: "", last: 1 } }],
  ["came with a null epoch", { came: { epoch: null, last: 1 } }], ["came with a negative last", { came: { epoch: "e", last: -1 } }],
  ["came with a broken last", { came: { epoch: "e", last: 1.5 } }], ["came with a last that is text", { came: { epoch: "e", last: "1" } }],
] as const) {
  test(`G3: a close with ${what} is a 400, and closes nothing`, async () => assert.deepEqual(await closing(came), { status: 400, closed: 0 }));
}
test("G3: a close whose came is null is accepted", async () => assert.deepEqual(await closing(neverCopied), { status: 200, closed: 1 }));

test("G3: the client says what its memory came with, the same each time, and null when it was never copied", async () => {
  const w = new World();
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B");
  await w.work("B", "b1");
  await w.work("B", "b2");
  await w.close("A");
  // B's first attempt is lost on the way.
  const b = w.processes.get("B")!;
  await b.take({ do: "close" });
  const bodies = [...b.pending.values()].filter(({ path }) => path.endsWith("/present")).map(({ body }) => body);
  b.cut(false);
  await w.run("B");
  const epoch = epochOf(w.ledger, "A").id;
  const closes = w.sent.filter(({ path }) => path.endsWith("/present")).map(({ machine, body }) => [machine, body.came]);
  assert.deepEqual(closes, [["A", null], ["B", { epoch, last: 1 }]]);
  assert.deepEqual(bodies.map((body) => (JSON.parse(body) as { came?: unknown }).came), [{ epoch, last: 1 }]);
});

test("G3 (derived): a fork that learns it twice, by two claims under way, keeps what it came with", async () => {
  const w = new World();
  await w.work("A", "a1");
  await w.claim("A");
  await w.claim("A");
  const p = await w.point("A");
  await w.run("A");
  await w.finish("A", "a2", "a3");
  await w.from(p, "B");
  await w.run("B");
  await w.finish("B", "b1", "b2");
  await w.close("A", "B");
  assert.deepEqual(w.sent.find(({ machine, path }) => machine === "B" && path.endsWith("/present"))!.body.came, { epoch: epochOf(w.ledger, "A").id, last: 1 });
  await assertRemembers(w.ledger, { B: ["A1 B1 B2", null] });
});

test("G4: what a close came with and which claims a machine lacks touch no verdict, count, operation or problem", () => {
  for (const history of [eight, nine]) {
    const [plain, spoken] = [false, true].map((says) => {
      const report = told(history(says));
      const text = report.epochs.reduce((all, { id, machine }) => all.replaceAll(id, `epoch-of-${machine}`), JSON.stringify([report.verdict, report.count, report.operations, report.problems]));
      const [verdict, count, operations, problems] = JSON.parse(text) as [string, number, object[], object[]];
      return [verdict, count, operations.map((one) => JSON.stringify(one)).sort(), problems];
    });
    assert.deepEqual(spoken, plain);
    assert.deepEqual([spoken![0], spoken![1]], ["VERIFIED", 4]);
  }
});

test("G1 to G3 (derived): what the ledger keeps is still there when its file is opened again", () => {
  const directory = mkdtempSync(join(tmpdir(), "forktallie-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const { ledger, epoch } = started(path);
    const again = nonce();
    const at = claim(ledger, "A", epoch, 1, again).granted!;
    settle(ledger, "A", at, "x");
    const own = claim(ledger, "B", epoch, 1, again).forked!.epoch;
    settle(ledger, "B", { epoch, seq: 1 }, "y", own, 0);
    present(ledger, "B", own, 0, { epoch, last: 2 });
    const before = told(ledger);
    assert.ok(before.carried?.length === 1 && before.epochs.some(({ lacks }) => lacks?.length === 1), "control: there is something to keep");
    ledger.close();
    const opened = new Ledger(path);
    assert.deepEqual(told(opened), before);
    opened.close();
  } finally {
    rmSync(directory, { recursive: true });
  }
});

// Reports by hand

const assertUnsure = (said: Memory, why: RegExp = /./): void => {
  assert.equal(said.sure, false);
  if (!said.sure) assert.match(said.why, why);
  assert.deepEqual(Object.keys(said).sort(), ["sure", "why"]);
};
const operation = (machine: string, seq: number) => ({ epoch: `e${machine}`, seq, machine, name: "chat", outcome: "ok" as const, response: `${machine}${seq}`, from: null });
/** Case 1 as a report. */
const byHand = (): Told => ({
  run: "r", verdict: "VERIFIED", count: 3, problems: [], carried: [], operations: [operation("A", 1), operation("A", 2), operation("B", 1)],
  epochs: [{ id: "eA", machine: "A", parent: null, at: null, closed: 1, operations: 2, lacks: [] }, { id: "eB", machine: "B", parent: "eA", at: 1, closed: 1, operations: 1, lacks: [] }],
  machines: [{ machine: "A", from: null, replaces: null }, { machine: "B", from: "A", replaces: "A" }],
});
const deepFreeze = <Thing>(thing: Thing): Thing => {
  if (thing !== null && typeof thing === "object") for (const inner of Object.values(Object.freeze(thing))) deepFreeze(inner);
  return thing;
};

test("G6: memoryOf leaves the report as it is, and answers the same each time", async () => {
  const memoryOf = await loadMemoryOf();
  const report = deepFreeze(byHand());
  const said = memoryOf(report, "B");
  assert.deepEqual(said, { sure: true, remembered: [operation("A", 1), operation("B", 1)], undone: [operation("A", 2)] });
  assert.deepEqual(memoryOf(report, "B"), said);
  assert.deepEqual(memoryOf(report, "A"), { sure: true, remembered: [operation("A", 1), operation("A", 2)], undone: null });
});

for (const [what, machine, change, why] of [
  ["the run is UNVERIFIED", "B", (report) => { report.verdict = "UNVERIFIED"; }, /UNVERIFIED/],
  ["the machine is not declared", "Z", () => {}, /Z/],
  ["case 13: the replaced machine is not declared", "B", (report) => { report.machines = [{ machine: "B", from: null, replaces: "Z" }]; }, /Z/],
  ["a machine further back is not declared", "B", (report) => { report.machines[0]!.replaces = "Z"; }, /Z/],
  ["replaces runs in a circle", "B", (report) => { report.machines[0]!.replaces = "B"; }, /./],
  ["a machine replaces itself", "B", (report) => { report.machines[1]!.replaces = "B"; }, /./],
  ["the report has no carried", "B", (report) => { delete (report as Partial<Told>).carried; }, /./],
  ["the report has no machines", "B", (report) => { delete (report as Partial<Told>).machines; }, /./],
  ["an epoch has no lacks", "B", (report) => { delete (report.epochs[0] as { lacks?: unknown }).lacks; }, /./],
  ["the machine had two processes", "A", (report) => { report.epochs.push({ ...report.epochs[0]!, id: "eA-anew", operations: 0 }); }, /./],
  ["the replaced machine had two processes", "B", (report) => { report.epochs.push({ ...report.epochs[0]!, id: "eA-anew", operations: 0 }); }, /./],
] as [string, string, (report: Told) => void, RegExp][]) {
  test(`G7, G8: it is not sure when ${what}`, async () => {
    const memoryOf = await loadMemoryOf();
    const report = byHand();
    change(report);
    assertUnsure(memoryOf(deepFreeze(report), machine), why);
  });
}
