// C4: what a collector says depends on what happened, and on no order that only the clocks or the way there decide. Short
// histories in every order in which they may be replayed, and in many in which they may arrive. Then single histories, each
// with its nearest neighbours beside it, which stay as they are.
//   FORKEX_WORKER_RUNS=20000 FORKEX_SEED=1 node --test --test-name-pattern="every order" test/workers-orders.test.ts
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Forkex, type Outside } from "../src/client/index.ts";
import { Ledger, type Limits } from "../src/core/ledger.ts";
import { arrivals, arrived, cameFrom, deliveries, historyOf, Odometer, oddities, replayed, replays, type Act, type Classes, type History } from "./orders.ts";
import { operationOf } from "./process.ts";
import { answers, assertUnverified, assertVerified, brief, Cluster, from, kinds, loadCollector, loadStation, Memory, nonce, shuffled, Workers, type Collector, type Entry, type Reported } from "./workers.ts";

const usual = 60, runs = Number(process.env.FORKEX_WORKER_RUNS ?? usual), first = Number(process.env.FORKEX_SEED ?? 1);
const classesOf = async (): Promise<Classes> => ({ Station: await loadStation(), Collector: await loadCollector() });

/**
 * Whether the run asks for more than the limits give: a worker refused a request, or without limits a machine has more
 * epochs, or an epoch more operations, than it may have. How many problems a report lists is no matter of what is counted.
 */
function overLimit(classes: Classes, history: History, orders: readonly number[][]): boolean {
  const { limits: { epochs = Infinity, operations = Infinity }, refused } = history;
  if (refused > 0) return true;
  if (epochs === Infinity && operations === Infinity) return false;
  return orders.some((order) => {
    let report: Reported;
    try { report = replayed(classes, { ...history, limits: {} }, order); } catch { return false; }
    return report.epochs.some((one) => one.operations > operations || report.epochs.filter(({ machine }) => machine === one.machine).length > epochs);
  });
}

interface Found { history: History; what: string; why: string; name: string }
/** Goes on after a failure, and names the shortest history of each kind of failure at the end, at most 20. */
class Tried {
  histories = 0;
  orders = 0;
  deliveries = 0;
  verified = 0;
  /** Past a limit, with a count that depends on the order. */
  uncounted = 0;
  readonly found: Found[] = [];
  readonly #classes: Classes;
  constructor(classes: Classes) { this.#classes = classes; }

  try(name: string, history: History, random: () => number, ways: readonly [together: number, apart: number]): void {
    this.histories++;
    if (history.entries.length === 0) return;
    const fail = (what: string, why: string): void => { this.found.push({ history, what, why, name }); };
    const said = (get: () => Reported): Reported | string => { try { return get(); } catch (error) { return String(error).slice(0, 160); } };
    const short = (one: Reported | string): string => (typeof one === "string" ? one : `${one.verdict} ${one.count}`);
    const kindly = (one: Reported | string): string => (typeof one === "string" ? "throws" : `${one.verdict} ${[...new Set(kinds(one))].sort()}`);
    if (history.broken) fail("a request ends in no answer and no refusal", history.broken);
    const all = [...replays(history)], before = new Map<string, Reported | string>();
    for (const order of all) {
      const one = said(() => replayed(this.#classes, history, order));
      this.orders++;
      if (!before.has(short(one))) before.set(short(one), one);
    }
    const [one, other] = [...before.values()].sort((a, b) => (kindly(a) < kindly(b) ? -1 : 1));
    // Past a limit the run is UNVERIFIED in every order, and its count may depend on the order.
    const sure = [...before.values()].every((each) => typeof each !== "string" && each.verdict === "UNVERIFIED");
    let over: boolean | undefined;
    const excused = (): boolean => (over ??= overLimit(this.#classes, history, all));
    if (before.size > 1 && sure && excused()) this.uncounted++;
    else if (before.size > 1) fail(`replay: ${kindly(one!)} / ${kindly(other!)}`, [...before.values()].map((each) => (typeof each === "string" ? each : brief(each))).join("\n      or "));
    else if (typeof one === "string") fail("no report", one);
    const vouched = [...before.values()].find((each) => typeof each !== "string" && each.verdict === "VERIFIED") as Reported | undefined;
    if (vouched) this.verified++;
    if (history.odd === undefined) {
      const own = typeof history.own === "string" ? undefined : history.own;
      for (const [who, report] of [["the collector", vouched], ["the only worker", own?.verdict === "VERIFIED" ? own : undefined]] as const) if (report) {
        if (report.count !== history.answers) fail(`${who}: a wrong count is VERIFIED`, `${report.count}, and the provider gave ${history.answers} answers`);
        if (history.never) fail(`${who}: VERIFIED, though ${history.never.replace(/^\S+/, "a machine")}`, `${brief(report)}, and ${history.never}`);
      }
    }
    if (typeof history.own === "string") fail("the only worker gives no report", history.own);
    // The way there, with the clocks of one of these orders.
    const clocks = all[Math.floor(random() * all.length)]!, wanted = said(() => replayed(this.#classes, history, clocks));
    for (const apart of [false, true]) for (const way of deliveries(arrivals(history, clocks, apart), random, ways[apart ? 1 : 0])) {
      const got = said(() => arrived(this.#classes, history, way, apart));
      this.deliveries++;
      try { assert.deepEqual(got, wanted); } catch {
        if (typeof got !== "string" && typeof wanted !== "string" && got.verdict === "UNVERIFIED" && wanted.verdict === "UNVERIFIED" && excused()) continue;
        fail(`arrival: ${kindly(wanted)} / ${kindly(got)}`, `${typeof wanted === "string" ? wanted : brief(wanted)}\n      or ${typeof got === "string" ? got : brief(got)}\n      when they arrive as ${way.map(({ from: { worker }, last, entries }) => `${worker} ${entries.length > 0 ? "" : "all "}${last}`).join(", ")}`);
        break;
      }
    }
  }
  end(context: TestContext): void {
    context.diagnostic(`${this.histories} histories, ${this.verified} of them VERIFIED, replayed in ${this.orders} orders and delivered in ${this.deliveries}. ${this.uncounted} are past a limit and have more than one count`);
    if (this.found.length === 0) return;
    const least = new Map<string, Found & { times: number }>();
    for (const one of this.found) {
      const had = least.get(one.what);
      least.set(one.what, { ...(had && had.history.steps.length <= one.history.steps.length ? had : one), times: (had?.times ?? 0) + 1 });
    }
    const list = [...least.values()].sort((a, b) => b.times - a.times).slice(0, 20);
    assert.fail(`${new Set(this.found.map(({ name }) => name)).size} of ${this.histories} histories went wrong, in ${least.size} ways. The shortest of each:\n${list.map(({ what, why, history, times, name }) => `- ${what} (${times} times, ${name})\n    ${history.steps.join("; ")}${history.bare ? "; no request says what it has seen" : ""}${history.odd ? `; ${history.odd}` : ""}${Object.keys(history.limits).length > 0 ? `; limits ${JSON.stringify(history.limits)}` : ""}\n      ${why}`).join("\n")}`);
  }
}

/** In the usual run each history arrives in one way, by turns together and apart. The more that are drawn, the more ways. */
const byTurns = (n: number): readonly [number, number] => (runs > usual ? [3, 2] : n % 2 === 0 ? [1, 0] : [0, 1]);
test("C4: every history of up to three steps, and of two more after a fork, gives one report in every order", { timeout: 3_600_000 }, async (context) => {
  const classes = await classesOf(), tried = new Tried(classes), random = from(first);
  for (const [steps, forked] of [[1, false], [2, false], [3, false], [1, true], [2, true], ...(runs > usual ? [[3, true] as const] : [])] as const) {
    const row = new Odometer();
    let n = 0;
    do tried.try(`${steps} steps${forked ? " after a fork" : ""}, row ${++n}`, historyOf(classes, row.choose, { steps, most: 7, actors: 2, finish: false, limits: false, bare: false, begin: forked ? "call" : undefined }), random, byTurns(n)); while (row.next());
  }
  tried.end(context);
});

/** All choices of these, in this order. */
const sublists = <T>(list: readonly T[]): T[][] => list.reduce<T[][]>((all, one) => [...all, ...all.map((some) => [...some, one])], [[]]);
test("C4: closes from before a fork, second answers, and machines that don't close have one report in every order, and the right one", { timeout: 3_600_000 }, async (context) => {
  const classes = await classesOf(), tried = new Tried(classes), random = from(first);
  const list: (readonly [number, Act])[] = [[0, "sends the old close again"], [0, "closes"], [1, "settles again"], [1, "sends the old close again"], [1, "closes"]];
  let n = 0;
  // Each on a worker of its own, or all on one, where there is only one order.
  for (const [on, ways] of [[[0, 0, 0], [[true, true], [true, false], [false, true], [false, false]]], [[0, 1, 2], [[true, false], [false, false]]]] as const) {
    for (const begin of ["call", "close", "closed call"] as const) for (const [shared, apart] of ways) for (const some of sublists(list)) {
      if (begin === "call" && (on[1] === 1 || some.some(([, act]) => act === "sends the old close again"))) continue;
      const history = historyOf(classes, () => 0, { steps: 0, most: 9, actors: 2, finish: false, limits: false, bare: false, begin, acts: { list: [[0, "settles"], [1, "settles"], ...some], on, shared, apart } });
      tried.try(`choice ${++n}`, history, random, byTurns(n));
    }
  }
  tried.end(context);
});
test("C4: whatever a request has in it that a worker takes, there is one report in every order", { timeout: 3_600_000 }, async (context) => {
  const classes = await classesOf(), tried = new Tried(classes), random = from(first);
  const all: (readonly [number, Act])[] = [[1, "claims"], [1, "settles"], [0, "settles"], [1, "settles"], [0, "closes"], [1, "closes"]], few: (readonly [number, Act])[] = [[1, "settles"], [0, "settles"]];
  for (const one of oddities) for (const [list, bare] of [[all, false], [few, true]] as const) for (let at = 0; at < 8; at++) {
    const odd = (sent: number, path: string) => (sent === at && path === one.path ? one : undefined);
    const history = historyOf(classes, () => 0, { steps: 0, most: 9, actors: 2, finish: false, limits: false, bare, begin: "call", odd, acts: { list, on: [0, 1, 2], shared: false, apart: true } });
    if (history.odd) tried.try(`${one.path.slice(8)} ${at + 1}: ${one.what}`, history, random, byTurns(at));
  }
  tried.end(context);
});

/** By its seed: some of the steps are drawn, and mostly everybody then ends what is open and closes. */
function drawn(classes: Classes, seed: number): { history: History; random: () => number } {
  const random = from(seed), choose = (among: number): number => Math.floor(random() * among);
  const begin = ([undefined, undefined, undefined, "call", "call", "close", "closed call"] as const)[choose(7)], strange = random() < 0.2;
  const odd = (_: number, path: string) => (random() < 0.3 ? oddities.filter((one) => one.path === path)[choose(oddities.filter((one) => one.path === path).length)] : undefined);
  return { history: historyOf(classes, choose, { steps: 1 + choose(5), most: begin === "closed call" ? 8 : 7, actors: 2 + choose(2), finish: random() < 0.85, limits: !strange && random() < 0.6, bare: random() < 0.2, begin, wide: random() < 0.5, odd: strange ? odd : undefined }), random };
}
test(`C4: ${runs} longer histories, of up to 7 entries, give one report in every order`, { timeout: 36_000_000 }, async (context) => {
  const classes = await classesOf(), tried = new Tried(classes), ways = runs > usual ? [24, 12] as const : [4, 4] as const;
  for (let seed = first; seed < first + runs; seed++) {
    const { history, random } = drawn(classes, seed);
    tried.try(`seed ${seed}`, history, random, ways);
  }
  tried.end(context);
  if (runs >= usual) assert.ok(tried.verified > runs / 20, `only ${tried.verified} were VERIFIED`);
});

const scratch = mkdtempSync(join(tmpdir(), "forkex-orders-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// Q1. A number that was lost, over a close

for (const [where, to] of [["on another worker", "two"], ["on the same worker", "one"]] as const) for (const lost of [0, 1, 3]) {
  test(`Q1, N5: the first claim's number stays lost over a close ${where}, of which ${lost} requests were lost before`, async () => {
    const world = await Workers.of("one", "two"), machine = world.processes.get("A")!, sends = (): number[] => world.waiting("A", ({ kind }) => kind === "send");
    const calls = (): number[] => world.waiting("A", ({ kind }) => kind === "call"), waits = (): number[] => world.waiting("A", ({ kind }) => kind === "wait");
    /** Each request arrives on the first worker, and its answer never comes. */
    const lose = async (enough: () => boolean): Promise<void> => {
      for (let round = 0; round < 200 && !enough(); round++) {
        const [n] = sends(), [pause] = waits();
        if (n !== undefined) {
          world.reach("A", n);
          await machine.take({ end: n, value: undefined, failed: true });
        } else if (pause !== undefined) await machine.take({ end: pause, value: undefined, failed: false });
        else break;
      }
    };
    await machine.take({ do: "start" });
    await lose(() => calls().length > 0);
    const { epoch, seq } = world.sent.findLast(({ answer }) => answer.granted)!.answer.granted as { epoch: string; seq: number };
    assert.equal(seq, 1, "control: a number was given");
    await machine.take({ end: calls()[0]!, value: "without a number", failed: false });
    await machine.take({ do: "close" });
    const before = world.sent.length;
    await lose(() => world.sent.length >= before + lost);
    if (to === "two") world.move("A", "two");
    await world.run("A");
    const keys: string[] = [];
    for (const answer of ["next", "last"]) {
      const call = await world.begin("A");
      keys.push(machine.pending.get(call)!.path);
      await world.end("A", call, answer);
    }
    assert.ok(!keys.map(operationOf).includes(`${epoch}#1`), `${keys.join(" and ")}: that number was lost`);
    assert.equal(new Set(keys).size, 2);
    await world.close("A");
    const report = world.report();
    if (report.verdict === "VERIFIED") assert.equal(report.count, 3, brief(report));
  });
}
test("Q1: another epoch begins at 1 again: a fork's first call after a lost number has the first number of its own epoch", async () => {
  const world = await Workers.of("one", "two");
  await world.work("A", "msg-1");
  await world.close("A");
  await world.fork("A", "B", "two");
  const call = await world.begin("B"), key = operationOf(world.processes.get("B")!.pending.get(call)!.path);
  assert.match(key, /#1$/);
  await world.end("B", call, "msg-2");
  await world.close("A", "B");
  assertVerified(world.report(), 2);
});

// Q2. The numbers of closes

/** One call, settled, and two closes on one worker: what the worker says, and a collector. */
async function twoCloses(first: object, second: object): Promise<[string, Reported][]> {
  const cluster = await Cluster.of("one"), a = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  cluster.at("one").expect("r", [{ machine: "a", from: null }]);
  a.call("one");
  for (const each of [first, second]) {
    const body = { ...a.closing(), ...each } as Record<string, unknown>;
    if (body.granted === null) delete body.granted;
    a.hear(a.send("one", "/forkex/present", body));
  }
  cluster.deliverAll();
  return [["the worker", cluster.at("one").report("r")], ["the collector", cluster.report()]];
}
for (const [what, first, second] of [["only the second", { granted: null }, {}], ["only the first", {}, { granted: null }], ["each", {}, {}], ["neither", { granted: null }, { granted: null }]] as const) {
  test(`Q2, S2: two closes that both say \`closes: 1\` are of two lives, when ${what} says \`granted\``, async () => {
    for (const [who, report] of await twoCloses({ closes: 1, ...first }, { closes: 1, ...second })) assertUnverified(report, who);
  });
}
test("Q2: a close sent again, two that count, and two of a client that counts neither stay VERIFIED", async () => {
  const id = nonce();
  for (const [what, first, second] of [
    ["sent again", { closes: 1, nonce: id }, { closes: 1, nonce: id, attempt: 2 }], ["sent again without `granted`", { closes: 1, nonce: id, granted: null }, { closes: 1, nonce: id, attempt: 2, granted: null }],
    ["counted", { closes: 1 }, { closes: 2 }], ["counted, the first without `granted`", { closes: 1, granted: null }, { closes: 2 }], ["with neither", { granted: null }, { granted: null }],
  ] as const) for (const [who, report] of await twoCloses(first, second)) assertVerified(report, 1, `${what}, ${who}`);
});

// Q3. One nonce, two answers

/** A source and its fork each settle the call that both have: every report there is, over all orders. */
async function settledByBoth(answers: [string, string], nonces: [string, string], workers: [string, string], life = false): Promise<Reported[]> {
  const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a"), classes = await classesOf();
  cluster.expect("r", ["a", null]);
  const at = a.claim("one"), b = a.copy(life ? "a" : "b");
  if (!life) cluster.expect("r", ["b", "a"]);
  for (const [place, memory] of [a, b].entries()) {
    memory.hear(memory.send(workers[place]!, "/forkex/settle", memory.settling(at, answers[place]!, nonces[place]!)));
    memory.close(workers[place]!);
  }
  const history: History = { steps: [], bare: false, limits: {}, entries: cameFrom(cluster.stations), expected: cluster.declared.flatMap(({ machines }) => machines), answers: new Set(answers).size, refused: 0 };
  const all = [...replays(history)].map((order) => replayed(classes, history, order));
  assert.ok(all.length > 1, "control: there is more than one order");
  return all;
}
for (const [where, workers] of [["two workers beside the claim's", ["two", "three"]], ["the claim's worker and another", ["one", "two"]], ["another worker and the claim's", ["two", "one"]]] as [string, [string, string]][]) {
  test(`Q3, C4: a source and its fork settle one call with one nonce and two answers on ${where}: 2 in every order, with one verdict`, async () => {
    const all = await settledByBoth(["msg-1", "msg-2"], ["one-nonce", "one-nonce"], workers);
    assert.deepEqual([...new Set(all.map(({ count }) => count))], [2], [...new Set(all.map(brief))].join(" or "));
    assert.equal(new Set(all.map(({ verdict }) => verdict)).size, 1, [...new Set(all.map(brief))].join(" or "));
  });
  test(`Q3: with one answer, or a nonce of its own for each, it is as it was, on ${where}`, async () => {
    for (const report of await settledByBoth(["msg-1", "msg-1"], ["one-nonce", "one-nonce"], workers)) assertVerified(report, 1, "one answer that both had read");
    for (const report of await settledByBoth(["msg-1", "msg-2"], ["one-nonce", "another-nonce"], workers)) assertVerified(report, 2, "two nonces");
    for (const report of await settledByBoth(["msg-1", "msg-2"], ["one-nonce", "one-nonce"], workers, true)) assertUnverified(report, "two lives of one machine");
  });
}

// Q4. Files of another layout

const versionOf = (file: string): number => {
  const db = new DatabaseSync(file), { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.close();
  return version;
};
test("Q4: a collector's file of another layout is refused before anything in it is read or written", async () => {
  const Collector = await loadCollector(), file = join(scratch, "collector.sqlite"), cluster = await Cluster.of("one"), a = new Memory(cluster, "a");
  a.call("one");
  const collector = new Collector(file);
  cluster.deliver("one", { to: collector });
  collector.close();
  const now = versionOf(file);
  for (const other of [now - 1, now + 1, 7]) {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${other}`);
    db.close();
    const before = readFileSync(file);
    // 7 is what collectors wrote that kept a hand-over with the number of the entry that it waited for.
    assert.throws(() => new Collector(file), new RegExp(`layout ${other}\\b`), `layout ${other}`);
    assert.ok(readFileSync(file).equals(before), `layout ${other}: the file was changed`);
  }
});
test("Q4, Q8: a file of this layout goes on, and the entries that it has are the same when they come again", async () => {
  const Collector = await loadCollector(), file = join(scratch, "again.sqlite"), cluster = await Cluster.of("one"), a = new Memory(cluster, "a");
  a.call("one");
  a.close("one");
  const report = (): Reported => {
    const collector = new Collector(file, { now: () => 1_900_000_000_000 });
    collector.expect("r", [{ machine: "a", from: null }]);
    cluster.deliver("one", { to: collector });
    const said = collector.report("r");
    collector.close();
    return said;
  };
  const first = report();
  assertVerified(first, 1);
  assert.deepEqual(report(), first);
});
/** A ledger's file as the version without several workers made it, with one call that is settled in a run that goes on. */
const earlier = `
CREATE TABLE epochs (
        id TEXT PRIMARY KEY, run TEXT NOT NULL, machine TEXT NOT NULL, parent TEXT REFERENCES epochs(id), at INTEGER,
        nonce TEXT, made INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, UNIQUE (run, machine, parent));
CREATE INDEX epochs_of ON epochs (machine);
CREATE TABLE operations (
        epoch TEXT NOT NULL REFERENCES epochs(id), seq INTEGER NOT NULL, nonce TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL,
        outcome TEXT, response TEXT, settle_nonce TEXT, origin TEXT,
        PRIMARY KEY (epoch, seq), UNIQUE (epoch, nonce));
CREATE UNIQUE INDEX one_per_answer ON operations (origin, response);
CREATE TABLE held (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, settled INTEGER NOT NULL, response TEXT, PRIMARY KEY (run, machine, origin));
CREATE TABLE differing (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (run, machine, origin));
CREATE TABLE lacks (epoch TEXT NOT NULL REFERENCES epochs(id), seq INTEGER NOT NULL, PRIMARY KEY (epoch, seq));
CREATE TABLE closes (machine TEXT NOT NULL, run TEXT NOT NULL, nonce TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY (machine, run, nonce));
CREATE TABLE problems (run TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, UNIQUE (run, kind, detail));
CREATE TABLE expected (run TEXT NOT NULL, machine TEXT NOT NULL, source TEXT, at INTEGER, forking TEXT, replaces TEXT, PRIMARY KEY (run, machine));
CREATE TABLE forkings (run TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (run, id));
CREATE TABLE deliveries (n INTEGER PRIMARY KEY, at TEXT NOT NULL, machine TEXT NOT NULL, otlp TEXT NOT NULL);
INSERT INTO epochs VALUES ('r/0dbb26914999a7a9ba815b98', 'r', 'a', NULL, NULL, 'nonce-of-the-first-claim', 1800000000000, 0);
INSERT INTO operations VALUES ('r/0dbb26914999a7a9ba815b98', 1, 'nonce-of-the-first-claim', 'chat', 'h', 'ok', 'msg-1', 'nonce-of-the-settlement', NULL);
INSERT INTO expected VALUES ('r', 'a', NULL, NULL, NULL, NULL);
PRAGMA user_version = 7;`;
test("Q4: a worker goes on with the ledger's file of the version before, and so does a ledger", async () => {
  const Station = await loadStation(), epoch = "r/0dbb26914999a7a9ba815b98", sent = { run: "r", epoch, last: 1, nonce: "nonce-of-the-second-claim", missed: 0, open: [] };
  for (const what of ["worker", "ledger"]) {
    const file = join(scratch, `earlier-${what}.sqlite`), db = new DatabaseSync(file);
    db.exec(earlier);
    db.close();
    if (what === "ledger") {
      const ledger = new Ledger(file);
      assert.equal(ledger.report("r").count, 1);
      ledger.close();
      continue;
    }
    const station = new Station(file, { worker: "one" }), tell = (path: string, body: object): any => station.tell("a", `/forkex/${path}`, JSON.stringify(body));
    assert.deepEqual(tell("claim", { ...sent, name: "chat", input: "h" }).granted, { epoch, seq: 2 });
    tell("settle", { run: "r", epoch, seq: 2, current: epoch, last: 2, nonce: "nonce-of-its-settlement", outcome: "ok", response: "msg-2" });
    tell("present", { ...sent, last: 2, nonce: "nonce-of-the-close", came: null });
    assertVerified(station.report("r"), 2);
    station.close();
  }
});

// Q5. Many entries that wait for one

test("Q5, C4, C12: 1,002 entries that arrive one by one give one report in every order", { timeout: 60_000 }, async () => {
  const cluster = await Cluster.of("one"), a = new Memory(cluster, "a"), origin = { journal: cluster.at("one").journal, worker: "one" };
  cluster.expect("r", ["a", null]);
  for (let n = 0; n < 500; n++) a.call("one");
  a.close("one");
  a.close("one");
  const entries = cluster.at("one").entries(0, 2_000), end = cluster.time.now + 60_000;
  assert.equal(entries.length, 1_002, "control");
  const by = (order: readonly Entry[], but?: Entry): Reported => {
    const collector = cluster.another();
    for (const entry of order) if (entry !== but) collector.take(origin, [entry], entry.n === entries.length ? end : entry.at);
    const report = collector.report("r");
    collector.close();
    return report;
  };
  const wanted = by(entries);
  assertVerified(wanted, 500, "control: as they were written");
  for (const [what, order] of [["the first one last", [...entries.slice(1), entries[0]!]], ["backwards", entries.toReversed()], ["the last one first", [entries.at(-1)!, ...entries.slice(0, -1)]], ["any", shuffled(entries, from(7))]] as const) {
    const report = by(order);
    assert.deepEqual([report.verdict, report.count, report.workers], [wanted.verdict, wanted.count, wanted.workers], `${what}: ${brief(report)}`);
    assert.deepEqual(report, wanted, what);
  }
  assertUnverified(by(entries.toReversed(), entries[0]), "one is still missing");
});
test("Q5: a hand-over about an entry that is not there yet says nothing until it is said again", async () => {
  const cluster = await Cluster.of("one"), a = new Memory(cluster, "a"), origin = { journal: cluster.at("one").journal, worker: "one" }, collector = cluster.collector as Collector & { take(...of: unknown[]): { through: number } };
  cluster.expect("r", ["a", null]);
  a.call("one");
  a.close("one");
  const entries = cluster.at("one").entries(0), end = cluster.time.now + 60_000;
  assert.equal(collector.take(origin, [], end, 3).through, 0, "the answer says that nothing of it is there");
  assertUnverified(cluster.report());
  for (const entry of entries.toReversed()) collector.take(origin, [entry], entry.at);
  assert.equal(collector.take(origin, [], end, 3).through, 3);
  assertVerified(cluster.report(), 1);
});

// Q6. A settlement that waits for its claim, and a limit

test("Q6, C4: a settlement that waited for its claim and then has no room is refused, and there is a report in every order", async () => {
  for (const without of [[], ["seen"]]) {
    const cluster = await Cluster.of("one", "two"), a = new Memory(cluster, "a"), classes = await classesOf();
    cluster.expect("r", ["a", null]);
    const at = a.claim("one"), b = a.copy("b");
    cluster.expect("r", ["b", "a"]);
    const bare = (body: object): object => Object.fromEntries(Object.entries(body).filter(([name]) => !(without as string[]).includes(name)));
    b.hear(b.send("two", "/forkex/settle", bare(b.settling(at, "msg-of-b"))));
    // It is told that it is in a copy, and then given a number.
    for (const attempt of [1, 2]) b.hear(b.send("two", "/forkex/claim", bare(b.claiming("claim-of-b", attempt))));
    a.settle("one", at, "msg-of-a");
    const limits = { operations: 1 }, history: History = { steps: [], bare: false, limits, entries: cameFrom(cluster.stations), expected: cluster.declared.flatMap(({ machines }) => machines), answers: 2, refused: 0 };
    const why = without.length > 0 ? "without `seen`" : "with `seen`", reports: Reported[] = [];
    for (const order of replays(history)) assert.doesNotThrow(() => reports.push(replayed(classes, history, order)), `${why}: no report`);
    for (const report of reports) assertUnverified(report, why);
    // The claim may also not have come yet.
    const some = { ...history, entries: history.entries.filter(({ from: { worker } }) => worker === "two").map((one) => ({ ...one, after: [] })) };
    for (const order of [some.entries.map((_, place) => place)]) assert.doesNotThrow(() => assertUnverified(replayed(classes, some, order), why), `${why}, while the claim is missing`);
  }
});

// Found by the test of all orders

/** The reports over all orders of what these workers have, with the limits of the collector. */
async function inEveryOrder(cluster: Cluster, limits: Limits = {}): Promise<Reported[]> {
  const history: History = { steps: [], bare: false, limits, entries: cameFrom(cluster.stations), expected: cluster.declared.flatMap(({ machines }) => machines), answers: 0, refused: 0 }, classes = await classesOf();
  return [...replays(history)].map((order) => replayed(classes, history, order));
}
const oneReport = (reports: readonly Reported[]): void => {
  assert.ok(reports.length > 1, "control: there is more than one order");
  assert.equal(new Set(reports.map(({ verdict, count }) => `${verdict} ${count}`)).size, 1, [...new Set(reports.map(brief))].join(" or "));
};

test("Q14: a machine with two epochs, where it may have one, is UNVERIFIED in every order, whatever is counted", async () => {
  const cluster = await Cluster.of("one", "two"), a = new Memory(cluster, "a"), other = a.copy();
  cluster.expect("r", ["a", null]);
  a.call("one");
  other.close("two");
  const reports = await inEveryOrder(cluster, { epochs: 1 });
  assert.ok(reports.length > 1, "control: there is more than one order");
  for (const report of reports) assertUnverified(report);
});

/** Two lives of one machine: each of these answers is a call that counts. */
const twoLives = (reports: readonly Reported[], ...given: string[]): void => {
  for (const report of reports) {
    assertUnverified(report);
    assert.ok(kinds(report).includes("twice"), brief(report));
    assert.deepEqual(answers(report).filter((answer) => answer !== "none"), given, brief(report));
  }
};
test("Q11: two lives of a fork answer one call under one nonce, before its owner did: both count in every order", async () => {
  const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const at = a.claim("one");
  cluster.expect("r", ["b", "a"]);
  for (const [worker, answer] of [["two", "msg-1"], ["three", "msg-2"]] as const) {
    const b = a.copy("b");
    b.send(worker, "/forkex/settle", b.settling(at, answer, "one-nonce"));
  }
  const reports = await inEveryOrder(cluster);
  twoLives(reports, "msg-1", "msg-2");
  oneReport(reports);
});
test("Q11: so they do on one worker, which answers each of them", async () => {
  for (const owner of [[], ["msg-3"]]) {
    const cluster = await Cluster.of("one"), a = new Memory(cluster, "a"), station = cluster.at("one");
    station.expect("r", [{ machine: "a", from: null }]);
    const at = a.claim("one");
    station.expect("r", [{ machine: "b", from: "a", at: cluster.time.now }]);
    for (const answer of ["msg-1", "msg-2"]) {
      const b = a.copy("b");
      assert.doesNotThrow(() => b.send("one", "/forkex/settle", b.settling(at, answer, "one-nonce")), answer);
    }
    for (const answer of owner) a.send("one", "/forkex/settle", a.settling(at, answer, "a-nonce-of-its-own"));
    twoLives([station.report("r")], "msg-1", "msg-2", ...owner);
  }
});
test("Q12: with the owner's own answer under that nonce there are three calls, in every order", async () => {
  const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const at = a.claim("one"), b = a.copy("b"), again = a.copy("b");
  cluster.expect("r", ["b", "a"]);
  for (const [memory, worker, answer] of [[b, "two", "msg-1"], [a, "one", "msg-2"], [again, "three", "msg-3"]] as const) memory.hear(memory.send(worker, "/forkex/settle", memory.settling(at, answer, "one-nonce")));
  const reports = await inEveryOrder(cluster);
  twoLives(reports, "msg-1", "msg-2", "msg-3");
  for (const { count } of reports) assert.equal(count, 3);
});

for (const own of [false, true]) {
  test(`Q13: a close from before the fork, sent again by the fork, doesn't close it${own ? ", and one of its own after its last work does" : ""}, in every order`, async () => {
    const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a");
    cluster.expect("r", ["a", null]);
    const close = { ...a.closing([], "a-close-before-the-fork"), closes: 1, first: "a-close-before-the-fork" };
    a.send("one", "/forkex/present", close);
    // The close was the first request of all, and nobody has heard of the epoch that it began.
    const at = a.hear(a.send("two", "/forkex/claim", { ...a.claiming(), closes: 1, first: close.first })).granted!, b = a.copy("b");
    cluster.expect("r", ["b", "a"]);
    b.hear(b.send("three", "/forkex/settle", b.settling(at, "msg-1", "one-nonce")));
    a.hear(a.send("two", "/forkex/present", { ...close, attempt: 2, seen: { ...a.seen } }));
    a.hear(a.send("one", "/forkex/settle", a.settling(at, "msg-1", "one-nonce")));
    a.hear(a.send("two", "/forkex/present", { ...a.closing(), closes: 2 }));
    b.hear(b.send("two", "/forkex/present", { ...close, attempt: 2, seen: { ...b.seen } }));
    if (own) b.hear(b.send("three", "/forkex/present", { ...b.closing(), closes: 2 }));
    const reports = await inEveryOrder(cluster);
    assert.ok(reports.length > 1, "control: there is more than one order");
    for (const report of reports) {
      if (own) assertVerified(report, 1);
      else assertUnverified(report);
      assert.equal(report.count, 1, brief(report));
    }
  });
}

// Q7. Two closes at once

type Answer = Awaited<ReturnType<Outside["send"]>>;
/** `settled` gives the statuses that settlements are answered with, in turn. The last one stays. */
async function closedAtOnce(settled: readonly number[], closes: number): Promise<{ sent: number; after: number; told: number[]; open: number[] }> {
  let sent = 0, refused = false, afterwards = 0, seq = 0, drawn = 0;
  const open: number[] = [], told: number[] = [], problems: unknown[] = [];
  const answer = (status: number, body: object): Answer => ({ status, text: JSON.stringify(body) });
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => { problems.push(error); } }, {
    send: async (to, text) => {
      if (to.endsWith("/claim")) return answer(200, { granted: { epoch: "e", seq: ++seq } });
      if (to.endsWith("/present")) {
        open.push((JSON.parse(text) as { open: string[] }).open.length);
        return answer(200, { epoch: "e" });
      }
      const status = settled[Math.min(sent++, settled.length - 1)]!;
      if (refused) afterwards++;
      await tick();
      if (status >= 400 && status < 500) refused = true;
      return answer(status, status === 200 ? { settled: "recorded" } : { error: "no" });
    },
    random: () => `random-value-${++drawn}`,
    wait: async (_, idle) => { for (let n = 0; n < (idle ? 400 : 3); n++) await tick(); },
  });
  await forkex.operation("chat", async () => "msg-1", { responseId: (id) => id });
  await Promise.all(Array.from({ length: closes }, async () => { await forkex.close(); told.push(problems.length); }));
  return { sent, after: afterwards, told, open };
}
for (const [settled, closes] of [[[500, 503, 400], 2], [[500, 400, 503], 2], [[500, 503, 503, 400], 3], [[500, 503, 409, 503], 3]] as const) {
  test(`Q7, N8: ${closes} closes at once, and a settlement answered ${settled.join(", ")} is not sent again after the refusal`, async () => {
    // What was on its way when the refusal came may still be answered.
    const { sent, after: again, told, open } = await closedAtOnce([...settled, 503], closes);
    assert.ok(sent > settled.findIndex((status) => status < 500), "control: it was refused");
    assert.equal(again, 0, `it was sent ${sent} times, and ${again} of them after the refusal`);
    assert.ok(told.every((times) => times > 0), "each close says that it is not settled");
    assert.ok(open.every((names) => names === 1), "and what is sent names it");
  });
}
test("Q7: without a refusal two closes at once go on until it is recorded", async () => {
  const { sent, open } = await closedAtOnce([500, 503, 503, 503, 200], 2);
  assert.ok(sent >= 5, `it was sent ${sent} times`);
  assert.equal(open.at(-1), 0);
});

// Q9. How much one report lists

test("Q9: a worker's report lists no more problems than its limit, refused requests among them, and says that there are more", { timeout: 60_000 }, async () => {
  const Station = await loadStation();
  for (const [limits, most, others] of [[{}, 1_000, 1_002], [{ problems: 3 }, 3, 5], [{ problems: 3 }, 3, 2]] as const) {
    const cluster = await Cluster.of("one"), station = new Station(":memory:", { worker: "one", now: () => cluster.time.now, limits });
    cluster.stations.set("one", station);
    const a = new Memory(cluster, "a");
    station.expect("r", [{ machine: "a", from: null }]);
    a.call("one");
    a.close("one");
    assertVerified(station.report("r"), 1, "control: before it");
    for (let n = 0; n < others; n++) assert.throws(() => a.cluster.tell("one", `b${n}`, "/forkex/claim", JSON.stringify({ ...new Memory(cluster, `b${n}`).claiming(), name: "x".repeat(513) })), "control: it is refused");
    const report = station.report("r"), listed = kinds(report).filter((kind) => kind !== "more").length;
    assertUnverified(report);
    assert.ok(listed <= most, `${listed} problems are listed, and ${most} is the limit`);
    assert.equal(kinds(report).filter((kind) => kind === "more").length, others > most ? 1 : 0, "one line about the rest, if there is one");
    if (others <= most) assert.ok(listed >= others, `${listed} are listed of at least ${others}`);
    station.close();
  }
});
