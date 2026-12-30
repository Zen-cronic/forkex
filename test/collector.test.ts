// C2, C4 to C12 and S1 to S4: many journals replayed into one report. Nothing here is on a network.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Limits } from "../src/core/ledger.ts";
import type { Pending } from "./process.ts";
import { answers, assertUnverified, assertVerified, brief, Cluster, detailsOf, from, heardAfter, kinds, loadCollector, loadStation, Memory, nonce, shuffled, Workers, type Collector, type Entry, type From, type Reported } from "./workers.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-collector-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A run over three workers: a fork with a call in flight, two moves, a rollback, and calls that end after a move. Eight calls reach the provider. */
async function history(skew: Record<string, number> = {}, random: () => number = from(1)): Promise<Workers> {
  const world = new Workers(new Cluster({ Station: await loadStation(), Collector: await loadCollector() }, ["one", "two", "three"], skew), "one");
  await world.work("A", "1");
  const point = await world.point("A");
  const call = await world.begin("A");
  await world.fork("A", "B", "two");
  // From here on A and B work side by side, and their steps may fall in any order.
  const steps = {
    A: [async () => world.end("A", call, "2 of A"), async () => world.move("A", "three"), async () => world.work("A", "3"), async () => world.close("A")],
    B: [async () => world.finish("B", "2 of B"), async () => world.work("B", "4"), async () => { const claim = await world.claim("B"); world.reach("B", claim); world.move("B", "one"); await world.run("B"); }, async () => world.finish("B", "5"), async () => world.close("B")],
  };
  while (steps.A.length + steps.B.length > 0) await (random() < steps.A.length / (steps.A.length + steps.B.length) ? steps.A : steps.B).shift()!();
  world.on.set("C", "three");
  await world.from(point, "C", "A");
  await world.work("C", "6");
  world.move("C", "two");
  await world.work("C", "7");
  await world.close("C");
  return world;
}
const calls = 8;
/** Gives a new collector these entries one by one, in this order, and then has every worker say up to when that was all. */
const given = (world: Workers, entries: readonly { from: From; entry: Entry }[]): Collector => {
  const collector = world.cluster.another();
  for (const { from: origin, entry } of entries) collector.take(origin, [entry]);
  world.cluster.still(collector);
  return collector;
};

// C2

test("C2: take says up to where nothing is missing, for entries that come twice, late and out of order", async () => {
  const world = await history(), station = world.cluster.at("one"), origin = { journal: station.journal, worker: "one" };
  const entries = station.entries(0), collector = world.cluster.another();
  const [first, second, third, fourth] = entries as [Entry, Entry, Entry, Entry];
  assert.deepEqual(collector.take(origin, []), { through: 0 });
  assert.deepEqual(collector.take(origin, [second]), { through: 0 });
  assert.deepEqual(collector.take(origin, [first, second]), { through: 2 });
  assert.deepEqual(collector.take(origin, [fourth]), { through: 2 });
  assert.deepEqual(collector.take(origin, [first]), { through: 2 });
  // An entry past a gap may be kept, or be left for the worker to send again.
  const { through } = collector.take(origin, [third]);
  assert.ok(through === 4 || through === 3, String(through));
  assert.deepEqual(collector.take(origin, entries), { through: entries.length });
  assert.deepEqual(collector.take(origin, []), { through: entries.length });
});

test("C2: entries that come twice change nothing", async () => {
  const world = await history(), once = world.cluster.all();
  const twice = given(world, [...once, ...once]).report("r");
  assertVerified(twice, calls);
  assert.deepEqual(twice, given(world, once).report("r"));
});

for (const [what, change] of [
  ["another body", (entry: Entry): Entry => ({ ...entry, body: entry.body.replace('"response":"1"', '"response":"9"').replace('"name":"chat"', '"name":"other"') })],
  ["another machine", (entry: Entry): Entry => ({ ...entry, machine: "B" })],
  ["another path", (entry: Entry): Entry => ({ ...entry, path: "/v1/traces" })],
  ["another time (derived)", (entry: Entry): Entry => ({ ...entry, at: entry.at + 1 })],
] as const) {
  test(`C2: an entry that comes again with ${what} is refused, and the run is UNVERIFIED from then on`, async () => {
    const world = await history(), { cluster } = world, station = cluster.at("one"), origin = { journal: station.journal, worker: "one" };
    const alone = new Memory(cluster, "z", "beside");
    cluster.expect("beside", ["z", null]);
    alone.call("one");
    alone.close("one");
    assertVerified(world.report(), calls);
    const [first] = station.entries(0, 1) as [Entry], wrong = change(first);
    assert.notDeepEqual(wrong, first, "control");
    // How it is refused is left open: it may throw, or only not take it.
    try { cluster.collector.take(origin, [wrong]); } catch { /* Refused. */ }
    const report = cluster.report();
    assertUnverified(report);
    assert.equal(report.count, calls, "the first content stands");
    cluster.deliverAll();
    assertUnverified(cluster.report(), "the right content once more does not take that back");
    assertVerified(cluster.report("beside"), 1, "a run that has no part in it");
  });
}

test("C2: an entry changed from one run to another leaves both UNVERIFIED", async () => {
  const cluster = await Cluster.of("one"), mine = new Memory(cluster, "a", "mine"), theirs = new Memory(cluster, "b", "theirs");
  for (const memory of [mine, theirs]) {
    cluster.expect(memory.run, [memory.machine, null]);
    memory.call("one");
    memory.close("one");
  }
  cluster.deliverAll();
  for (const { run } of [mine, theirs]) assertVerified(cluster.report(run), 1);
  const [first] = cluster.at("one").entries(0, 1) as [Entry], fourth = cluster.at("one").entries(3, 1)[0]!;
  try { cluster.collector.take({ journal: cluster.at("one").journal, worker: "one" }, [{ ...fourth, n: first.n }]); } catch { /* Refused. */ }
  for (const { run } of [mine, theirs]) assertUnverified(cluster.report(run), run);
});

for (const [what, wrong] of [["0 for a number", { n: 0 }], ["half a number", { n: 1.5 }], ["no machine", { machine: undefined }], ["a path no machine may use", { path: "/forkex/expect" }], ["a body that is no text", { body: {} }]] as const) {
  test(`C2 (derived): an entry with ${what} is not taken`, async () => {
    const world = await history(), collector = world.cluster.another(), station = world.cluster.at("one");
    const [first] = station.entries(0, 1) as [Entry];
    let through = 0;
    try { ({ through } = collector.take({ journal: station.journal, worker: "one" }, [{ ...first, ...wrong } as unknown as Entry])); } catch { /* Refused. */ }
    assert.equal(through, 0);
    assertVerified(given(world, world.cluster.all()).report("r"), calls);
  });
}

// C4

test("C4: the same entries give the same report in whatever order they came", async () => {
  const world = await history(), all = world.cluster.all(), expected = given(world, all).report("r");
  assertVerified(expected, calls);
  assert.deepEqual(answers(expected), ["1", "2 of A", "2 of B", "3", "4", "5", "6", "7"]);
  for (let seed = 1; seed <= 40; seed++) assert.deepEqual(given(world, shuffled(all, from(seed))).report("r"), expected, `seed ${seed}`);
  assert.deepEqual(given(world, [...all].reverse()).report("r"), expected, "backwards");
  // Reading in between changes nothing either, nor does what comes in one request.
  const read = world.cluster.another();
  for (const { from: origin, entry } of shuffled(all, from(99))) {
    read.take(origin, [entry]);
    read.report("r");
  }
  world.cluster.still(read);
  assert.deepEqual(read.report("r"), expected);
  assert.deepEqual(read.report("r"), expected, "read twice");
});

test("C4: an incomplete set gives the same report in whatever order it came", async () => {
  const world = await history(), all = world.cluster.all();
  for (let seed = 1; seed <= 20; seed++) {
    const random = from(seed), some = all.filter(() => random() < 0.8), expected = given(world, some).report("r");
    for (let time = 0; time < 5; time++) assert.deepEqual(given(world, shuffled(some, random)).report("r"), expected, `seed ${seed}`);
  }
});

test("C4: the declarations may come after the entries, or between them", async () => {
  const world = await history(), { cluster } = world, Collector = await loadCollector();
  const expected = given(world, cluster.all()).report("r");
  const late = new Collector(":memory:", { now: () => 1_900_000_000_000 });
  for (const { from: origin, entry } of cluster.all()) late.take(origin, [entry]);
  cluster.still(late);
  assertUnverified(late.report("r"), "nobody declared it yet");
  for (const { run, machines } of cluster.declared) late.expect(run, machines);
  assert.deepEqual(late.report("r"), expected);
});

test("C4: verdict and count do not hang on the journals' ids, on the clocks, or on which of two machines came first", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const random = from(seed), skew = Object.fromEntries(["one", "two", "three"].map((name) => [name, Math.floor(random() * 1_800) - 900]));
    assertVerified((await history(skew, random)).report(), calls, `seed ${seed}`);
  }
});

// C5 to C7

test("C5: a worker that is behind is named, with how far it has got, how far it should be, and when it was heard", async () => {
  const Collector = await loadCollector(), world = await history(), { cluster } = world;
  let now = 1_000;
  const collector = new Collector(":memory:", { now: () => now });
  for (const { run, machines } of cluster.declared) collector.expect(run, machines);
  for (const name of ["one", "three"]) cluster.deliver(name, { to: collector });
  now = 7_000;
  const station = cluster.at("two"), needs = station.entries(0).length;
  // C closed there last, and nobody has seen the answer to that since.
  const seen = needs - 1;
  assert.equal(cluster.deliver("two", { most: 2, to: collector }), 2);
  now = 9_000;
  const report = collector.report("r"), absent = detailsOf(report, "absent");
  assertUnverified(report);
  assert.equal(absent.length, 1, brief(report));
  assert.ok(absent[0]!.includes("two"), absent[0]);
  const line = report.workers.find(({ journal }) => journal === station.journal)!;
  assert.deepEqual([line.worker, line.has, line.heard], ["two", 2, 7_000]);
  // Entries it is known to need come from what others have seen of it, and those are the ones that were delivered.
  assert.ok(line.needs > 2 && line.needs <= seen, `needs ${line.needs}`);
  for (const number of [line.has, line.needs]) assert.match(absent[0]!, new RegExp(`\\b${number}\\b`));
  now = 12_000;
  assert.equal(collector.take({ journal: station.journal, worker: "two" }, []).through, 2);
  assert.equal(collector.report("r").workers.find(({ journal }) => journal === station.journal)!.heard, 12_000, "a worker with nothing new says that it is still here");
});

test("C5: a journal nobody ever heard of is absent too, by its id", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("two");
  memory.call("one");
  memory.close("one");
  cluster.deliver("one");
  const report = cluster.report(), journal = cluster.at("two").journal;
  assertUnverified(report);
  assert.deepEqual(report.workers.find((line) => line.journal === journal), { journal, worker: null, has: 0, needs: 2, heard: null });
  const absent = detailsOf(report, "absent");
  assert.equal(absent.length, 1, brief(report));
  assert.ok(absent[0]!.includes(journal.slice(0, 8)), absent[0]);
});

test("C5: with two workers behind there is one problem for each", async () => {
  const cluster = await Cluster.of("one", "two", "three"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  for (const name of ["one", "two", "three"]) for (const time of [1, 2]) memory.call(name, `${name} ${time}`);
  memory.close("three");
  cluster.deliver("one", { most: 1 });
  cluster.deliver("three");
  const report = cluster.report(), absent = detailsOf(report, "absent");
  assert.equal(absent.length, 2, brief(report));
  const line = (name: string): number[] => report.workers.filter(({ journal }) => journal === cluster.at(name).journal).map(({ has, needs }) => [has, needs]).flat();
  assert.deepEqual([line("one"), line("two"), line("three")[0]], [[1, 4], [0, 4], 5]);
});

test("C5 (derived): one entry missing in the middle is an absence, though the ones after it are there", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a"), other = new Memory(cluster, "b", "other");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  other.send("one", "/forkex/claim", other.claiming());
  memory.call("one");
  memory.call("two");
  memory.close("two");
  const station = cluster.at("one");
  cluster.deliver("two");
  cluster.collector.take({ journal: station.journal, worker: "one" }, station.entries(0).filter(({ n }) => n !== 3));
  const report = cluster.report();
  // Nobody can know that the missing entry belongs to another run.
  assertUnverified(report);
  const { has, needs } = report.workers.find(({ journal }) => journal === station.journal)!;
  assert.deepEqual([has, needs], [2, 5]);
  cluster.deliver("one");
  assertVerified(cluster.report(), 3);
});

test("C6: once the missing entries arrive, the report is what it would have been with no loss", async () => {
  const world = await history(), { cluster } = world, whole = given(world, cluster.all()).report("r");
  for (const missing of ["one", "two", "three"]) {
    for (const had of [0, 1, 3]) {
      const collector = cluster.another();
      for (const name of cluster.stations.keys()) if (name !== missing) cluster.deliver(name, { to: collector });
      if (had > 0) cluster.deliver(missing, { most: had, to: collector });
      assertUnverified(collector.report("r"), `${missing} had sent ${had}`);
      cluster.deliver(missing, { after: had, to: collector });
      assert.deepEqual(collector.report("r"), whole, `${missing} came back`);
    }
  }
});

test("C7: a worker that no machine of the run has seen may be away", async () => {
  const cluster = await Cluster.of("one", "two", "away"), memory = new Memory(cluster, "a"), other = new Memory(cluster, "b", "other");
  for (const { run, machine } of [memory, other]) cluster.expect(run, [machine, null]);
  other.call("one");
  other.call("away");
  other.call("one");
  other.close("one");
  memory.call("one");
  memory.call("two");
  memory.close("one");
  for (const name of ["one", "two"]) cluster.deliver(name);
  assertVerified(cluster.report(), 2, "never heard of");
  cluster.deliver("away", { most: 1 });
  const report = cluster.report();
  assertVerified(report, 2, "behind");
  assert.deepEqual(report.workers.map(({ worker }) => worker).sort(), ["one", "two"]);
  assert.deepEqual(report.quiet.map(({ worker, journal }) => [worker, journal]), [["away", cluster.at("away").journal]]);
  assertUnverified(cluster.report("other"));
});

// C8

test("C8: whatever is missing at the ends of the journals, a VERIFIED report is that of the full set", async () => {
  const world = await history(), { cluster } = world, whole = given(world, cluster.all()).report("r");
  const [one, two, three] = [...cluster.stations.keys()].map((name) => ({ from: { journal: cluster.at(name).journal, worker: name }, entries: cluster.at(name).entries(0) })) as [Part, Part, Part];
  let verified = 0;
  for (let first = 0; first <= one.entries.length; first++) for (let second = 0; second <= two.entries.length; second++) for (let third = 0; third <= three.entries.length; third++) {
    const collector = cluster.another();
    for (const [part, had] of [[one, first], [two, second], [three, third]] as const) collector.take(part.from, part.entries.slice(0, had), cluster.upto(part.from.worker, had));
    const report = collector.report("r");
    collector.close();
    if (report.verdict !== "VERIFIED") continue;
    verified++;
    assert.deepEqual([report.count, answers(report)], [whole.count, answers(whole)], `with ${first}, ${second} and ${third} entries`);
  }
  assert.ok(verified >= 1, "the full set is verified");
});
interface Part { from: From; entries: Entry[] }

test("C8: whatever else is missing, too", async () => {
  const world = await history(), all = world.cluster.all(), whole = given(world, all).report("r");
  const check = (some: typeof all, what: string): void => {
    const report = given(world, some).report("r");
    if (report.verdict === "VERIFIED") assert.deepEqual([report.count, answers(report)], [whole.count, answers(whole)], what);
  };
  for (const [index, { entry, from: origin }] of all.entries()) check(all.filter((_, at) => at !== index), `without ${origin.worker} ${entry.n}`);
  for (let seed = 1; seed <= 300; seed++) {
    const random = from(seed), kept = 0.5 + random() / 2;
    check(all.filter(() => random() < kept), `seed ${seed}`);
  }
});

test("C8: work after a machine's close is counted once its worker is back, whether it closes again or not", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.close("one");
  cluster.deliverAll();
  assertVerified(cluster.report(), 1);
  // Until the worker is back nobody can know of this.
  memory.call("two");
  cluster.deliver("two");
  assertUnverified(cluster.report(), "open again");
  memory.close("two");
  cluster.deliver("two");
  assert.deepEqual(kinds(cluster.report()), ["unheard"], "the other worker may have more of it by now");
  cluster.deliver("one");
  assertVerified(cluster.report(), 2);
});

test("C8: a second close elsewhere shows that a worker between the two is missing", async () => {
  const cluster = await Cluster.of("one", "lost", "three"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.close("one");
  memory.call("lost");
  memory.close("lost");
  memory.close("three");
  for (const name of ["one", "three"]) cluster.deliver(name);
  assertUnverified(cluster.report());
  assert.ok(kinds(cluster.report()).includes("absent"), brief(cluster.report()));
});

test("C8: a fork carries what its source has seen, also when the source is never heard again", async () => {
  const cluster = await Cluster.of("lost", "two"), source = new Memory(cluster, "a");
  source.call("lost");
  const fork = source.copy("b");
  cluster.expect("r", ["a", null], ["b", "a"]);
  fork.call("two");
  fork.close("two");
  cluster.deliver("two");
  const absent = detailsOf(cluster.report(), "absent");
  assert.equal(absent.length, 1);
  assertUnverified(cluster.report());
});

// C9, as far as the file goes. The process and its death are tried in collect-service.test.ts.

test("C9: what the collector took, and what was declared to it, is there when its file is opened again", async () => {
  const world = await history(), { cluster } = world, Collector = await loadCollector(), file = join(scratch, "again.sqlite"), now = (): number => 1_900_000_000_000;
  const before = new Collector(file, { now });
  for (const { run, machines } of cluster.declared) before.expect(run, machines);
  before.forking("announced", { id: "fork-1", source: "a", count: 1 });
  cluster.deliver("one", { to: before });
  cluster.deliver("two", { most: 2, to: before });
  const report = before.report("r");
  before.close();
  const collector = new Collector(file, { now });
  assert.deepEqual(collector.report("r"), report);
  assert.ok(kinds(collector.report("announced")).includes("forking"));
  assert.equal(collector.take({ journal: cluster.at("two").journal, worker: "two" }, []).through, 2);
  cluster.deliver("two", { after: 2, to: collector });
  cluster.deliver("three", { to: collector });
  assertVerified(collector.report("r"), calls);
  collector.close();
});

// C10. A fork that begins with no memory of its source is right only if the source had not begun when its point was ready.

for (const [after, verified] of [[-60_000, false], [-2_001, false], [-1_999, false], [-1, false], [0, false], [1, false], [1_999, false], [2_000, true], [2_001, true], [60_000, true]] as const) {
  test(`C10: a source that began ${after} ms after its point was ready, by another clock, leaves its empty fork ${verified ? "VERIFIED" : "UNVERIFIED"}`, async () => {
    const cluster = await Cluster.of("one", "two"), source = new Memory(cluster, "a"), fork = new Memory(cluster, "b");
    // The source's first claim is told at the next tick of the clock.
    cluster.expect("r", ["a", null], { machine: "b", from: "a", at: cluster.time.now + 10_000 - after });
    source.call("one");
    cluster.time.now += 100_000;
    fork.call("two");
    source.close("one");
    fork.close("two");
    cluster.deliverAll();
    const report = cluster.report();
    assert.equal(report.count, 2);
    assert.equal(report.verdict, verified ? "VERIFIED" : "UNVERIFIED", brief(report));
  });
}

// C11

const traces = (size: number): string => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "00000000000000a1", name: "s".repeat(size), startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] });
async function limited(limits: Limits): Promise<{ cluster: Cluster }> {
  const [Station, Collector] = [await loadStation(), await loadCollector()];
  // As the classes are, with these limits given to each.
  const Small = class { constructor(file: string, options: object) { return new Station(file, { ...options, limits } as never); } } as unknown as typeof Station;
  const Few = class { constructor(file: string, options: object) { return new Collector(file, { ...options, limits }); } } as unknown as typeof Collector;
  return { cluster: new Cluster({ Station: Small, Collector: Few }, ["one", "two"]) };
}

test("C11: what one machine may store holds for each worker, and does not hold up its own report", async () => {
  const body = traces(1_000), { cluster } = await limited({ perMachine: body.length * 2 }), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  for (const worker of ["one", "two"]) {
    for (const time of [1, 2]) assert.doesNotThrow(() => cluster.tell(worker, "a", "/v1/traces", body), `${worker}, ${time}`);
    assert.throws(() => cluster.tell(worker, "a", "/v1/traces", body), `${worker} is full`);
    memory.call(worker);
  }
  memory.close("two");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
});

test("C11: one run at its limits does not stop another's report", async () => {
  const { cluster } = await limited({ epochs: 3, operations: 5, problems: 4 }), good = new Memory(cluster, "good"), greedy = new Memory(cluster, "greedy", "greedy");
  cluster.expect("r", ["good", null]);
  cluster.expect("greedy", ["greedy", null]);
  const quietly = (work: () => void): void => { try { work(); } catch { /* At its limit. */ } };
  for (let n = 0; n < 12; n++) for (const worker of ["one", "two"]) {
    quietly(() => greedy.claim(worker));
    quietly(() => new Memory(cluster, "greedy", "greedy").claim(worker));
  }
  good.call("one");
  good.call("two");
  good.close("two");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
  const report = cluster.report("greedy");
  assertUnverified(report);
  assert.ok(report.problems.length <= 10, `${report.problems.length} problems are listed`);
});

test("C11: a run whose machines lie about what they have seen harms no other", async () => {
  const cluster = await Cluster.of("one", "two"), good = new Memory(cluster, "good"), liar = new Memory(cluster, "liar", "lies");
  cluster.expect("r", ["good", null]);
  cluster.expect("lies", ["liar", null]);
  liar.seen = { [cluster.at("two").journal]: 1_000_000_000, "no-such-journal": 7 };
  try {
    liar.call("one");
    liar.close("one");
  } catch { /* The service may refuse it. */ }
  good.call("one");
  good.call("two");
  good.close("one");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
  assertUnverified(cluster.report("lies"));
});

test("C11 (derived): an entry that cannot be read stops no other run's report", async () => {
  const cluster = await Cluster.of("one"), good = new Memory(cluster, "good");
  cluster.expect("r", ["good", null]);
  good.call("one");
  good.close("one");
  cluster.deliverAll();
  for (const [index, body] of ["{", "null", "[]", '{"run":"r2"}', '{"run":7}', `{"run":"r2","seen":${"[".repeat(5_000)}${"]".repeat(5_000)}}`].entries()) {
    for (const path of ["/forkex/claim", "/forkex/settle", "/forkex/present", "/v1/traces"]) {
      try { cluster.collector.take({ journal: `strange-${index}-${path}`, worker: "strange" }, [{ n: 1, at: 1, machine: "m", path, body }]); } catch { /* Refused. */ }
      assertVerified(cluster.report(), 1, `after ${body.slice(0, 20)} for ${path}`);
    }
  }
});

test("C3 (derived): an announced fork that nobody declared leaves the run UNVERIFIED, and its declaration mends that", async () => {
  const cluster = await Cluster.of("one"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  const fork = memory.copy("b"), at = cluster.time.now;
  cluster.collector.forking("r", { id: "fork-1", source: "a", count: 1 });
  fork.call("one");
  for (const one of [memory, fork]) one.close("one");
  cluster.deliverAll();
  assertUnverified(cluster.report());
  assert.ok(kinds(cluster.report()).includes("forking"));
  assert.throws(() => cluster.collector.expect("r", [{ machine: "b", from: "a", at }], "fork-9"));
  cluster.collector.expect("r", [{ machine: "b", from: "a", at }], "fork-1");
  assertVerified(cluster.report(), 2);
  assert.throws(() => cluster.collector.expect("r", [{ machine: "b", from: "z", at }]), "other facts are refused");
});

// C12: a worker that the run has touched is heard once more after the run

/** A machine that did a call on each of two workers and closed on the second. All of it was handed over, and nobody said up to when that was all. */
async function over(): Promise<{ cluster: Cluster; memory: Memory; last: number }> {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.call("two");
  memory.close("two");
  for (const name of ["one", "two"]) cluster.deliver(name, { upto: null });
  return { cluster, memory, last: cluster.at("two").entries(0).at(-1)!.at };
}
/** Exactly these workers are named as not heard, one problem for each, and nothing else is wrong. */
const onlyUnheard = (report: Reported, ...names: string[]): void => {
  assert.equal(report.verdict, "UNVERIFIED", brief(report));
  assert.deepEqual(kinds(report), names.map(() => "unheard"), brief(report));
  for (const name of names) assert.equal(detailsOf(report, "unheard").filter((detail) => new RegExp(`\\b${name}\\b`).test(detail)).length, 1, `${name}: ${brief(report)}`);
};

test("C12: each worker the run has touched must be heard after its last entry, and is named until then", async () => {
  const { cluster, last } = await over();
  onlyUnheard(cluster.report(), "one", "two");
  cluster.deliver("one", { upto: last + heardAfter });
  onlyUnheard(cluster.report(), "two");
  cluster.deliver("two", { upto: last + heardAfter });
  assertVerified(cluster.report(), 2);
});

for (const [after, enough] of [[-60_000, false], [0, false], [1_000, false], [heardAfter - 1, false], [heardAfter, true], [60_000, true]] as const) {
  test(`C12: heard ${after} ms after the last entry is ${enough ? "" : "not "}enough, on whichever worker`, async () => {
    for (const [late, other] of [["one", "two"], ["two", "one"]] as const) {
      const { cluster, last } = await over();
      cluster.deliver(other);
      cluster.deliver(late, { upto: last + after });
      if (enough) assertVerified(cluster.report(), 2, late);
      else onlyUnheard(cluster.report(), late);
    }
  });
}

test("C12: that a worker has just called is not enough: it says itself up to when it has told all", async () => {
  const { cluster } = await over(), Collector = await loadCollector();
  let now = 1_000;
  const collector = new Collector(":memory:", { now: () => now });
  for (const { run, machines } of cluster.declared) collector.expect(run, machines);
  for (const name of ["one", "two"]) cluster.deliver(name, { to: collector, upto: null });
  now = 2_000_000_000_000;
  for (const name of ["one", "two"]) collector.take({ journal: cluster.at(name).journal, worker: name }, []);
  onlyUnheard(collector.report("r"), "one", "two");
  assert.deepEqual(collector.report("r").workers.map(({ heard }) => heard), [now, now], "control: it did hear them");
  for (const name of ["one", "two"]) collector.take({ journal: cluster.at(name).journal, worker: name }, [], cluster.upto(name));
  assertVerified(collector.report("r"), 2);
});

test("C12: once heard it counts for good, though the worker is lost, and though an older request comes late", async () => {
  const { cluster, last } = await over(), Collector = await loadCollector(), file = join(scratch, "heard.sqlite"), now = (): number => 1_900_000_000_000;
  const before = new Collector(file, { now });
  for (const { run, machines } of cluster.declared) before.expect(run, machines);
  for (const name of ["one", "two"]) cluster.deliver(name, { to: before, upto: last + heardAfter });
  assertVerified(before.report("r"), 2);
  for (const upto of [last - 1, last + 1, 0, null]) {
    cluster.deliver("one", { to: before, most: 1, upto });
    assertVerified(before.report("r"), 2, `after ${upto}`);
  }
  before.close();
  const collector = new Collector(file, { now });
  assertVerified(collector.report("r"), 2, "opened again");
  // The other worker goes on with other runs, and the first is never heard again.
  const other = new Memory(cluster, "b", "other");
  other.call("two");
  cluster.deliver("two", { to: collector });
  assertVerified(collector.report("r"), 2, "while others go on");
  collector.close();
});

test("C12: a later entry of the run asks for every worker once more", async () => {
  const { cluster, memory } = await over();
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
  memory.call("two");
  memory.close("two");
  cluster.deliver("two");
  onlyUnheard(cluster.report(), "one");
  cluster.deliver("one");
  assertVerified(cluster.report(), 3);
});

test("C12: a worker that the run is only known to have seen is asked for as well", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.call("two");
  memory.close("two");
  cluster.deliver("two");
  const report = cluster.report();
  assertUnverified(report);
  assert.ok(kinds(report).some((kind) => kind === "absent"), brief(report));
  // Its entries arrive with a request from before the end.
  cluster.deliver("one", { upto: null });
  onlyUnheard(cluster.report(), "one");
});

test("C12: other runs and what their workers do change nothing", async () => {
  const { cluster } = await over(), other = new Memory(cluster, "b", "other");
  cluster.add("three");
  cluster.expect("other", ["b", null]);
  cluster.deliverAll();
  // Much later than the run, on one of its workers and on another one.
  other.call("one");
  other.call("three");
  assertVerified(cluster.report(), 2);
  cluster.deliver("one", { upto: null });
  cluster.deliver("three", { most: 1, upto: null });
  assertVerified(cluster.report(), 2, "the last entry of the other run is not this one's");
  assertUnverified(cluster.report("other"));
});

test("C12: work and a second close that were lost after an earlier close arrived", async () => {
  for (const where of ["one", "two"]) {
    const { cluster, memory } = await over();
    // Only what was answered up to the first close has arrived, and the worker is gone.
    cluster.deliver(where === "one" ? "two" : "one");
    memory.call(where);
    memory.close(where);
    onlyUnheard(cluster.report(), where);
  }
});

test("C12: work of one life that was lost with its worker, while the other closed elsewhere", async () => {
  const { cluster, first, second } = await lives("one", "two");
  cluster.deliver("one");
  first.call("one", "msg-of-the-first");
  second.call("two", "msg-of-the-second");
  second.close("two");
  cluster.deliver("two");
  onlyUnheard(cluster.report(), "one");
});

test("C12: work of a process that was replaced, and whose worker is lost", async () => {
  const cluster = await Cluster.of("one", "two"), beside = new Memory(cluster, "b");
  cluster.expect("r", ["a", null], ["b", null]);
  beside.call("one");
  cluster.deliver("one");
  // The machine's program worked on the first worker, and was started anew on the second.
  new Memory(cluster, "a").call("one");
  const again = new Memory(cluster, "a");
  again.call("two");
  for (const memory of [again, beside]) memory.close("two");
  cluster.deliver("two");
  onlyUnheard(cluster.report(), "one");
});

for (const [what, upto] of [["text", "1900000000000"], ["no number", NaN], ["one without an end", Infinity], ["less than nothing", -1]] as const) {
  test(`C12 (derived): an \`upto\` that is ${what} is not believed`, async () => {
    const { cluster } = await over();
    cluster.deliver("one");
    try { cluster.deliver("two", { upto: upto as number }); } catch { /* Refused. */ }
    onlyUnheard(cluster.report(), "two");
  });
}

test("C12: a worker of which this run shows nothing, and that was not heard since, is `quiet`, and the verdict stays", async () => {
  const { cluster, last } = await over(), other = new Memory(cluster, "b", "other"), Collector = await loadCollector();
  cluster.expect("other", ["b", null]);
  cluster.add("away");
  other.call("away");
  other.close("away");
  const collector = new Collector(":memory:", { now: () => 7_000 }), { journal } = cluster.at("away"), quiet = { worker: "away", journal, heard: 7_000 };
  for (const { run, machines } of cluster.declared) collector.expect(run, machines);
  for (const name of ["one", "two"]) cluster.deliver(name, { to: collector });
  assertVerified(collector.report("r"), 2);
  assert.deepEqual(collector.report("r").quiet, [], "the collector does not know of it");
  for (const upto of [null, last, last + heardAfter - 1]) {
    if (upto === null) collector.take({ journal, worker: "away" }, []);
    else collector.take({ journal, worker: "away" }, [], upto);
    assertVerified(collector.report("r"), 2, `heard at ${upto}`);
    assert.deepEqual(collector.report("r").quiet, [quiet], `heard at ${upto}`);
  }
  collector.take({ journal, worker: "away" }, [], last + heardAfter);
  assert.deepEqual(collector.report("r").quiet, []);
  assertVerified(collector.report("r"), 2);
  assert.deepEqual(collector.report("r").workers.map(({ worker }) => worker).sort(), ["one", "two"]);
});

test("C12: a worker that the run has touched is never `quiet`: it stands in the way", async () => {
  const { cluster } = await over();
  assert.deepEqual(cluster.report().quiet, []);
  onlyUnheard(cluster.report(), "one", "two");
});

// S1 to S3: two lives of one machine

const namesTwice = (report: Reported, machine: string): void => {
  assertUnverified(report);
  const twice = detailsOf(report, "twice");
  assert.ok(twice.length > 0 && twice.every((detail) => new RegExp(`\\b${machine}\\b`).test(detail)), brief(report));
};
/** A machine that has done one call, and the same machine once more. */
async function lives(...names: string[]): Promise<{ cluster: Cluster; first: Memory; second: Memory }> {
  const cluster = await Cluster.of(...names), first = new Memory(cluster, "mch_a");
  cluster.expect("r", ["mch_a", null]);
  first.call(names[0]!);
  return { cluster, first, second: first.copy() };
}

for (const [where, names] of [["one worker", ["one"]], ["two workers", ["one", "two"]]] as const) {
  const [here, there] = [names[0], names.at(-1)!];

  test(`S1: one request sent by two lives on ${where}, with the same number, is \`twice\``, async () => {
    for (const what of ["claim", "settle", "close"] as const) {
      const { cluster, first, second } = await lives(...names);
      if (what === "claim") {
        // Both had this claim in memory, not yet sent.
        const [at] = [first, second].map((life, index) => life.claim([here, there][index]!, "in-both-memories", 1));
        // Only one of them comes to an end, so nothing else gives them away.
        second.settle(there, at!, "msg-of-the-second");
      } else if (what === "settle") {
        const at = first.claim(here), again = Object.assign(second, first.copy());
        const body = first.settling(at, "one answer", "in-both-memories", 1);
        for (const [life, worker] of [[first, here], [again, there]] as const) life.hear(life.send(worker, "/forkex/settle", body));
      } else {
        const body = first.closing([], "in-both-memories", 1);
        first.send(here, "/forkex/present", body);
        second.send(there, "/forkex/present", body);
      }
      second.close(there);
      cluster.deliverAll();
      namesTwice(cluster.report(), "mch_a");
    }
  });

  test(`S2, S3: two lives on ${where} that each did work of their own are \`twice\`, whichever ends`, async () => {
    for (const ends of ["first", "second", "both"] as const) {
      const both = await lives(...names), { cluster, first, second } = both;
      first.call(here, "msg-of-the-first");
      second.call(there, "msg-of-the-second");
      if (ends !== "second") first.close(here);
      if (ends !== "first") second.close(there);
      cluster.deliverAll();
      namesTwice(cluster.report(), "mch_a");
    }
  });
}

test("S2: operations a machine does not know of were done by another life, though their numbers do not clash", async () => {
  const { cluster, first, second } = await lives("one", "two");
  first.call("one", "msg-2");
  first.call("one", "msg-3");
  // The second life's operation follows theirs, since it is on the same worker.
  assert.equal(second.call("one", "msg-4").seq, 4);
  second.close("one");
  cluster.deliverAll();
  namesTwice(cluster.report(), "mch_a");
});

test("S3: the first life is found once its worker is back", async () => {
  const { cluster, first, second } = await lives("one", "two");
  cluster.deliver("one");
  first.call("one", "msg-of-the-first");
  second.call("two", "msg-of-the-second");
  second.close("two");
  cluster.deliver("two");
  // Nothing that has arrived tells of the first life yet, but its worker was not heard since.
  assert.deepEqual(kinds(cluster.report()), ["unheard"], brief(cluster.report()));
  cluster.deliver("one");
  namesTwice(cluster.report(), "mch_a");
});

test("S1 to S3: a second life in one run harms no other run, and a fork of either life is no way around it", async () => {
  const { cluster, first, second } = await lives("one", "two"), beside = new Memory(cluster, "z", "beside");
  cluster.expect("beside", ["z", null]);
  beside.call("one");
  beside.call("two");
  beside.close("two");
  first.call("one");
  second.call("two");
  const fork = second.copy("mch_b");
  cluster.expect("r", ["mch_b", "mch_a"]);
  fork.call("one");
  for (const [life, worker] of [[fork, "one"], [second, "two"]] as const) life.close(worker);
  cluster.deliverAll();
  assertVerified(cluster.report("beside"), 2);
  namesTwice(cluster.report(), "mch_a");
});

// S4, with the real client

type Way = "retry" | "fork" | "move";
const requests = { claim: "/claim", settle: "/settle", close: "/present" } as const;
for (const way of ["retry", "fork", "move"] as const satisfies Way[]) for (const what of ["claim", "settle", "close"] as const) for (const [lost, arrived] of [["the answer", true], ["the request", false]] as const) {
  if (way === "fork" && what === "close" && arrived) continue;
  test(`S4: a ${way} with a ${what} in flight is no second life, when ${lost} is lost`, async () => {
    const world = await Workers.of("one", "two"), is = ({ kind, path }: Pending): boolean => kind === "send" && path.endsWith(requests[what]);
    await world.work("A", "1");
    if (what === "claim") await world.claim("A");
    else if (what === "settle") await world.end("A", await world.begin("A"), "2", false);
    else await world.processes.get("A")!.take({ do: "close" });
    const [n] = world.waiting("A", is);
    assert.ok(n !== undefined, "control: it is in flight");
    if (arrived) world.reach("A", n);
    if (way === "fork") {
      // The source goes on as if nothing were.
      await world.fork("A", "B", "two");
      if (!arrived) world.processes.get("B")!.cut(false);
    } else world.move("A", way === "move" ? "two" : "one");
    const machines = way === "fork" ? ["A", "B"] : ["A"];
    for (const machine of machines) await world.run(machine);
    let expected = 1 + (what === "claim" ? machines.length : what === "settle" ? 1 : 0);
    if (what === "claim") for (const machine of machines) await world.finish(machine, `2 of ${machine}`);
    for (const machine of machines) {
      await world.work(machine, `3 of ${machine}`);
      expected++;
    }
    await world.close(...machines);
    const report = world.report();
    assert.deepEqual(detailsOf(report, "twice"), []);
    assertVerified(report, expected);
  });
}

test("S4: claims in flight at a move may be repeated in any order, and no two operations get one key", async () => {
  for (const [what, heard] of [["the first is answered", [0]], ["the second is answered", [1]], ["none is answered", []]] as const) for (const order of ["in order", "turned round"]) {
    const world = await Workers.of("one", "two"), keys: string[] = [], why = `${what}, ${order}`;
    await world.work("A", "1");
    const claims = [await world.claim("A"), await world.claim("A")];
    for (const n of claims) world.reach("A", n);
    for (const index of heard) await world.hear("A", claims[index]!);
    world.move("A", "two");
    // Both find their connections dead, pause, and send again.
    for (const n of claims) if (world.processes.get("A")!.pending.has(n)) await world.hear("A", n);
    for (const n of world.waiting("A", ({ kind }) => kind === "wait")) await world.processes.get("A")!.take({ end: n, value: undefined, failed: false });
    const again = world.waiting("A", ({ path }) => path.endsWith("/claim"));
    assert.equal(again.length, 2 - heard.length, `control: ${why}`);
    for (const n of order === "in order" ? again : again.reverse()) {
      world.reach("A", n);
      await world.hear("A", n);
    }
    for (const n of world.waiting("A", ({ kind }) => kind === "call")) keys.push(world.processes.get("A")!.pending.get(n)!.path);
    assert.equal(new Set(keys).size, 2, `${why}: ${keys.join(" and ")}`);
    await world.finish("A", "2", "3");
    await world.close("A");
    const report = world.report();
    assert.deepEqual(detailsOf(report, "twice"), [], why);
    // Which worker gave which number to which of the two may be told apart, or not.
    if (report.verdict === "VERIFIED") assertVerified(report, 3, why);
  }
});

test("S4: an answer that had arrived before a move, and is read after it, gives no number a second time", async () => {
  const world = await Workers.of("one", "two"), process = world.processes.get("A")!;
  await world.work("A", "1");
  const [early, late] = [await world.claim("A"), await world.claim("A")];
  world.reach("A", early);
  // Its answer is in the memory that moves, and nobody has read it yet. The other claim never left.
  process.cut(false, () => true);
  world.on.set("A", "two");
  await world.hear("A", late);
  await world.run("A", ({ buffered }) => !buffered);
  await world.hear("A", early);
  await world.run("A");
  const keys = world.waiting("A", ({ kind }) => kind === "call").map((n) => process.pending.get(n)!.path);
  assert.equal(keys.length, 2, "control");
  assert.equal(new Set(keys).size, 2, `the provider would take the second for a repeat of the first: ${keys.join(" and ")}`);
  await world.finish("A", "2", "3");
  await world.close("A");
  const report = world.report();
  if (report.verdict === "VERIFIED") assertVerified(report, 3);
});

test("S4: a source that goes on after its fork is no second life, though the fork's close names fewer operations", async () => {
  const cluster = await Cluster.of("one", "two"), source = new Memory(cluster, "a");
  source.call("one");
  const fork = source.copy("b");
  cluster.expect("r", ["a", null], ["b", "a"]);
  for (const worker of ["one", "two", "one"]) source.call(worker);
  fork.call("two");
  fork.close("two");
  source.close("one");
  cluster.deliverAll();
  assertVerified(cluster.report(), 5);
});

test("S4: a close that failed and is asked for again, and a settlement sent again at the close, go on counting their attempts", async () => {
  const world = await Workers.of("one"), process = world.processes.get("A")!;
  /** Each request reaches the service, and its answer never comes back, until the client gives up. */
  const allLost = async (): Promise<void> => {
    for (let round = 0; round < 60; round++) {
      const [next] = [...process.pending].filter(([, { kind }]) => kind === "send" || kind === "wait");
      if (!next) return;
      const [n, { kind }] = next;
      if (kind === "send") world.reach("A", n);
      await process.take({ end: n, value: undefined, failed: kind === "send" });
      // A close keeps asking for as long as it is given, so its limit ends it.
      if (round === 12) for (const limit of world.waiting("A", (pending) => pending.kind === "limit")) await process.take({ end: limit, value: undefined, failed: false });
    }
  };
  await world.end("A", await world.begin("A"), "1", false);
  await allLost();
  await process.take({ do: "close" });
  await allLost();
  await world.close("A");
  const sent = world.sent.map(({ body }) => `${body.nonce} ${body.attempt}`);
  assert.ok(sent.length > 4, "control: some were sent again");
  assert.equal(new Set(sent).size, sent.length, "no request was sent twice under one number");
  const report = world.report();
  assert.deepEqual(detailsOf(report, "twice"), [], brief(report));
  assertVerified(report, 1);
});

test("S2: a claim of which every answer is lost, at the close too, is missed, and no second life", async () => {
  const world = await Workers.of("one", "two"), process = world.processes.get("A")!;
  /** Requests reach the service, and no answer to a claim comes back. */
  const goOn = async (until: () => boolean): Promise<void> => {
    for (let round = 0; round < 200 && !until(); round++) {
      const [next] = [...process.pending].filter(([, { kind }]) => kind === "send" || kind === "wait");
      if (!next) break;
      const [n, { kind, path }] = next, lost = path.endsWith("/claim");
      if (kind === "send") world.reach("A", n);
      if (kind === "send" && !lost) await world.hear("A", n);
      else await process.take({ end: n, value: undefined, failed: lost });
      if (round === 100) for (const limit of world.waiting("A", (pending) => pending.kind === "limit")) await process.take({ end: limit, value: undefined, failed: false });
    }
    assert.ok(until(), "control: it came to an end");
  };
  await world.work("A", "1");
  await world.claim("A");
  await goOn(() => world.waiting("A", ({ kind }) => kind === "call").length > 0);
  await world.finish("A", "2, without a claim");
  world.move("A", "two");
  await process.take({ do: "close" });
  await goOn(() => ![...process.pending.values()].some(({ kind }) => kind === "send" || kind === "wait"));
  const report = world.report();
  assertUnverified(report);
  assert.ok(kinds(report).includes("missed"), brief(report));
  assert.deepEqual(detailsOf(report, "twice"), []);
});

test("S2: a fork's close says nothing about the epoch of its source, and what it answers of an inherited call is no second life", async () => {
  const cluster = await Cluster.of("one", "two"), source = new Memory(cluster, "a");
  source.call("one");
  const at = source.claim("one"), fork = source.copy("b");
  cluster.expect("r", ["a", null], ["b", "a"]);
  source.settle("one", at, "answer of the source");
  source.call("two");
  // The fork's own answer to the call that it inherited, and then a call of its own.
  fork.settle("two", at, "answer of the fork");
  fork.call("one");
  fork.close("one");
  source.close("two");
  cluster.deliverAll();
  const report = cluster.report();
  assert.deepEqual(detailsOf(report, "twice"), [], brief(report));
  if (report.verdict === "VERIFIED") assert.equal(report.count, 5);
});

test("S3: one number with two nonces is `twice`, though neither life has closed", async () => {
  const { cluster, first, second } = await lives("one", "two");
  assert.deepEqual(first.call("one", "msg-of-the-first"), second.call("two", "msg-of-the-second"), "control: one number");
  cluster.deliverAll();
  namesTwice(cluster.report(), "mch_a");
});

test("S3: only the latest attempt of a nonce counts, so one number that went to two requests of one life is not `twice`", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  // Asked for on the first worker, and the answer is lost at a move. There another one asks first.
  const lost = memory.send("one", "/forkex/claim", memory.claiming("asked-for-twice", 1)).granted!;
  const other = memory.claim("two", "asked-for-once"), again = memory.claim("two", "asked-for-twice", 2);
  assert.deepEqual([other.seq, again.seq], [lost.seq, lost.seq + 1], "control: the lost number was given again");
  memory.settle("two", other, "msg-once");
  memory.settle("two", again, "msg-twice");
  memory.close("two");
  cluster.deliverAll();
  const report = cluster.report();
  assert.deepEqual(detailsOf(report, "twice"), [], brief(report));
  if (report.verdict === "VERIFIED") assert.equal(report.count, 3);
});

test("C1 to C12: a run nobody has heard of is UNVERIFIED and has no workers", async () => {
  const cluster = await Cluster.of("one"), report = cluster.report("nobody");
  assertUnverified(report);
  assert.deepEqual([report.run, report.count, report.workers], ["nobody", 0, []]);
  assert.ok(nonce());
});
