// Requests that a limit refuses, what a close speaks of, hand-overs in every order, older clients over several workers, and
// what the client does with numbers and refusals. Each has its nearest neighbours beside it, which stay as they are.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Forkex, type Outside } from "../src/client/index.ts";
import { Ledger, type Limits } from "../src/core/ledger.ts";
import { serve, tell } from "../src/service/server.ts";
import { operationOf } from "./process.ts";
import { assertUnverified, assertVerified, brief, Cluster, detailsOf, from, kinds, loadCollector, loadHandOver, loadServeCollector, loadStation, Memory, nonce, Workers, type Collector, type Entry, type Reported, type Station } from "./workers.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-review-")), servers: Server[] = [];
/** Made for this test, and of use nowhere. */
const token = "token-of-this-test-0123456789";
after(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(scratch, { recursive: true, force: true });
});
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const orders = <T>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((one, index) => orders([...list.slice(0, index), ...list.slice(index + 1)]).map((rest) => [one, ...rest])));

/** A client that also says how many closes it has begun, as the real one does. */
class Client extends Memory {
  closes = 0;
  override copy(machine = this.machine): Client {
    return Object.assign(new Client(this.cluster, machine, this.run), structuredClone({ epoch: this.epoch, last: this.last, came: this.came, seen: this.seen, granted: this.granted, closes: this.closes }));
  }
  override claiming(id = nonce(), attempt = 1): object {
    return { ...super.claiming(id, attempt), closes: this.closes };
  }
  override closing(open: string[] = [], id = nonce(), attempt = 1): object {
    this.closes++;
    return { ...super.closing(open, id, attempt), closes: this.closes };
  }
}

// R1. A request that a limit refuses

/** Hands over all that a station has, as a service does it, to a collector that is told of this machine, and gives the report. */
const handedOver = (station: Station, run: string, machine: string): Promise<Reported> => allHandedOver([station], run, machine);
async function allHandedOver(stations: readonly Station[], run: string, machine: string): Promise<Reported> {
  const Collector = await loadCollector(), handOver = await loadHandOver(), collector = new Collector(":memory:"), stop = new AbortController();
  collector.expect(run, [{ machine, from: null }]);
  const url = await listen((await loadServeCollector())(collector, { token })), idle = stations.map(() => 0);
  const work = Promise.all(stations.map((station, index) => handOver(station, {
    url, token, signal: stop.signal, wait: tick,
    send: async (input, init) => {
      const { entries } = JSON.parse(String(init!.body)) as { entries: Entry[] }, answer = await fetch(input, init);
      if (entries.length === 0 && answer.ok) idle[index]!++;
      return answer;
    },
  })));
  for (const until = performance.now() + 20_000; idle.some((times) => times < 2); await tick()) assert.ok(performance.now() < until, "it is not handed over");
  stop.abort();
  await work;
  const report = collector.report(run);
  collector.close();
  return report;
}

/** One worker, and a machine that did one call and closed. Its second life still has the memory from before the close. */
interface Kit { cluster: Cluster; station: Station; first: Client; second: Client; /** The clock goes on, so that what was told is over. */ later(): void }
async function kitOf(options: { limits?: Limits; most?: number }, file = ":memory:"): Promise<Kit> {
  const Station = await loadStation(), Collector = await loadCollector();
  const Small = class { constructor(_: string, given: object) { return new Station(file, { ...given, ...options } as never); } } as unknown as typeof Station;
  const cluster = new Cluster({ Station: Small, Collector }, ["one"]), station = cluster.at("one"), first = new Client(cluster, "a");
  // A while ago, whichever clock says up to when it has told all.
  cluster.time.now = Date.now() - 1_000_000;
  station.expect("r", [{ machine: "a", from: null }]);
  first.call("one", "msg-1");
  const second = first.copy();
  first.close("one");
  return { cluster, station, first, second, later: () => { cluster.time.now = Date.now(); } };
}
/** The smallest limit, in bytes, that lets all of the kit's history through. */
async function justFull(limit: (bytes: number) => { limits?: Limits; most?: number }): Promise<Kit> {
  for (let bytes = 200; bytes < 20_000; bytes += 40) try { return await kitOf(limit(bytes)); } catch { /* Too small. */ }
  return assert.fail("control: no such room");
}
const quotes = '"'.repeat(500);
const send = (memory: Client, path: "claim" | "settle" | "present", body: object): unknown => memory.send("one", `/forkex/${path}`, body);
const manyNames = (count: number): string[] => Array.from({ length: count }, (_, index) => `r/a/an-epoch#${index + 1}`);
const byRequest: Record<string, (kit: Kit) => void> = {
  "a claim": ({ second }) => send(second, "claim", second.claiming()),
  "a settlement": ({ second }) => send(second, "settle", second.settling({ epoch: second.epoch!, seq: 1 }, "another answer")),
  "a close": ({ second }) => send(second, "present", second.closing()),
};
const limited: Record<string, { kit: () => Promise<Kit>; act: (kit: Kit) => void }> = {
  ...Object.fromEntries(Object.entries(byRequest).map(([what, act]) => [`${what}, by the room for a machine's requests`, { kit: () => justFull((requests) => ({ limits: { requests } })), act }])),
  "a claim, by the epochs a machine may open": { kit: () => kitOf({ limits: { epochs: 1 } }), act: ({ cluster }) => { const anew = new Client(cluster, "a"); send(anew, "claim", anew.claiming()); } },
  "a close, by the epochs a machine may open": { kit: () => kitOf({ limits: { epochs: 1 } }), act: ({ cluster }) => { const anew = new Client(cluster, "a"); send(anew, "present", anew.closing()); } },
  "a claim, by the operations an epoch may hold": { kit: () => kitOf({ limits: { operations: 1 } }), act: byRequest["a claim"]! },
  "a claim, by its size on the way to the collector": { kit: () => justFull((most) => ({ most })), act: ({ second }) => send(second, "claim", { ...second.claiming(), name: quotes, input: quotes }) },
  "a settlement, by its size on the way to the collector": { kit: () => justFull((most) => ({ most })), act: ({ second }) => send(second, "settle", { ...second.settling({ epoch: second.epoch!, seq: 1 }, quotes), claim: quotes }) },
  "a close, by its size on the way to the collector": { kit: () => justFull((most) => ({ most })), act: ({ second }) => send(second, "present", second.closing(manyNames(200))) },
  "a claim, by the 10,000 operations it may name as open": { kit: () => kitOf({}), act: ({ second }) => send(second, "claim", { ...second.claiming(), open: manyNames(10_001) }) },
  "a claim, by the journals it may have seen": { kit: () => kitOf({}), act: ({ second }) => send(second, "claim", { ...second.claiming(), seen: Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`journal-${index}`, 1])) }) },
  "a close, by the 10,000 closes a machine may send": {
    kit: async () => { const kit = await kitOf({}); for (let n = 1; n < 10_000; n++) kit.first.close("one"); return kit; },
    act: ({ second }) => send(second, "present", second.closing()),
  },
};
for (const [what, { kit: made, act }] of Object.entries(limited)) {
  test(`R1, C8: ${what} that is refused leaves the run UNVERIFIED, on the worker and in the collector`, { timeout: 60_000 }, async () => {
    const kit = await made(), { station } = kit;
    assertVerified(station.report("r"), 1, "control: before it");
    assert.throws(() => act(kit), "control: it is refused");
    kit.later();
    assertUnverified(station.report("r"), "on the worker");
    assertUnverified(await handedOver(station, "r", "a"), "in the collector");
    station.close();
  });
}

const from127 = (url: string, address: string, path: string, body: string): Promise<number> => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(url);
  const asked = request({ hostname, port, path, method: "POST", localAddress: address, agent: false }, (answer) => { answer.resume().on("end", () => resolve(answer.statusCode ?? 0)).on("error", () => resolve(answer.statusCode ?? 0)); });
  // It may be cut off while it is still being sent, once it was answered.
  asked.on("error", (error: NodeJS.ErrnoException) => (["EPIPE", "ECONNRESET"].includes(error.code ?? "") ? setTimeout(() => resolve(0), 200) : reject(error))).end(body);
});
for (const what of ["a claim", "a settlement", "a close"] as const) {
  test(`R1, C8: ${what} over HTTP that is larger than a request may be leaves the run UNVERIFIED too`, { timeout: 60_000 }, async () => {
    const kit = await kitOf({}), { station, second } = kit, isHost = (address: string): boolean => address === "127.0.0.1";
    const url = await listen(serve(station as never, { whoIs: async () => ({ id: "a", labels: { "forkex.run": "r" } }) as never, isHost }));
    const [path, body] = what === "a claim" ? ["claim", second.claiming()] : what === "a settlement" ? ["settle", second.settling({ epoch: second.epoch!, seq: 1 }, "another answer")] : ["present", second.closing()];
    assertVerified(station.report("r"), 1, "control: before it");
    const status = await from127(url, "127.0.0.2", `/forkex/${path}`, JSON.stringify({ ...(body as object), filler: "x".repeat(17 * 1024 * 1024) }));
    assert.ok([0, 400, 413].includes(status), `control: it was answered ${status}`);
    kit.later();
    assertUnverified(station.report("r"), "on the worker");
    assertUnverified(await handedOver(station, "r", "a"), "in the collector");
    station.close();
  });
}

for (const [by, limits] of [["the epochs", { epochs: 1 }], ["the room", { requests: 2_000 }]] as const) {
  test(`R1, C8: a claim refused by ${by} on a worker that has nothing else of the run leaves it UNVERIFIED too`, async () => {
    const kit = await kitOf({}), { cluster, station, second } = kit, Station = await loadStation(), there = new Station(":memory:", { worker: "two", now: () => cluster.time.now, limits });
    assertVerified(station.report("r"), 1, "control: before it");
    // The machine used it up in another run.
    const other = new Client(cluster, "a", "other"), told = (memory: Client): void => { there.tell("a", "/forkex/claim", JSON.stringify(memory.claiming())); };
    told(other);
    if (by === "the room") assert.throws(() => { for (let n = 0; n < 100; n++) told(other); }, "control: it is full");
    assert.throws(() => told(second), "control: it is refused");
    kit.later();
    assertUnverified(await allHandedOver([station, there], "r", "a"));
    there.close();
    station.close();
  });
}

test("R1: what was refused is still known when the worker's file is opened again", async () => {
  const Station = await loadStation();
  for (const [index, what] of ["a claim, by the operations an epoch may hold", "a claim, by the 10,000 operations it may name as open"].entries()) {
    const file = join(scratch, `refused-${index}.sqlite`), options = { limits: { operations: 1 } }, kit = await kitOf(options, file);
    assert.throws(() => limited[what]!.act(kit), "control: it is refused");
    kit.station.close();
    const station = new Station(file, { worker: "one", ...options });
    assertUnverified(station.report("r"), what);
    assertUnverified(await handedOver(station, "r", "a"), what);
    station.close();
  }
});

/** Bytes of all that a station would hand over. */
const weight = (station: Station): number => JSON.stringify(station.entries(0, 1e9)).length;
test("R1: refusals fill nothing: a run that was refused once more leaves nothing more, and a machine's runs are not all listed", { timeout: 60_000 }, async () => {
  // Refused requests may be kept as long as there is room for the machine's requests. It is full after the first thousand.
  const kit = await kitOf({ limits: { operations: 1, epochs: 2, requests: 200_000 } }), { station, second, cluster } = kit;
  const refuse = (run: string, count: number): void => { for (let n = 0; n < count; n++) assert.throws(() => send(second, "claim", { ...second.claiming(), run, ...(run === "r" ? {} : { epoch: null, last: 0 }) })); };
  refuse("r", 1_000);
  const once = weight(station);
  refuse("r", 5_000);
  assert.ok(weight(station) - once < 10_000, `5,000 more refusals weigh ${weight(station) - once} bytes`);
  // A machine that isn't labelled for a run may name any. After 15,000 of them something has to give.
  const grown: number[] = [];
  for (let part = 0; part < 2; part++) {
    const before = weight(station);
    for (let n = 0; n < 15_000; n++) refuse(`run-${part}-${n}`, 1);
    grown.push(weight(station) - before);
  }
  assert.ok(grown[1]! < 100_000 && grown[1]! <= grown[0]!, `the first 15,000 runs weigh ${grown[0]} bytes, and the next ${grown[1]}`);
  // What is past the limit makes more runs UNVERIFIED, and never fewer.
  const late = new Client(cluster, "b", "late");
  station.expect("late", [{ machine: "b", from: null }]);
  late.call("one");
  const again = late.copy();
  late.close("one");
  // This machine's room is filled in another run first.
  const filler = new Client(cluster, "b", "filler");
  filler.call("one");
  for (let n = 0; n < 1_000; n++) try { send(filler, "claim", filler.claiming()); } catch { /* Refused. */ }
  assertVerified(station.report("late"), 1, "control: before it");
  assert.throws(() => send(again, "claim", again.claiming()), "control: it is refused");
  kit.later();
  assertUnverified(station.report("late"));
  assertUnverified(await handedOver(station, "late", "b"));
  station.close();
});

test("R1: a refusal harms no run of another machine, and neither traces without room nor a request that is no request count as one", async () => {
  const kit = await kitOf({ limits: { operations: 1, perMachine: 100 } }), { cluster, station, second } = kit, beside = new Client(cluster, "b", "beside");
  station.expect("beside", [{ machine: "b", from: null }]);
  beside.call("one");
  beside.close("one");
  assert.throws(() => cluster.tell("one", "a", "/v1/traces", JSON.stringify({ resourceSpans: [], filler: "x".repeat(200) })), "control: no room for traces");
  assert.throws(() => send(second, "claim", { ...second.claiming(), attempt: 0 }), "control: no request");
  kit.later();
  assertVerified(station.report("r"), 1);
  assertVerified(await handedOver(station, "r", "a"), 1);
  assert.throws(() => byRequest["a claim"]!(kit));
  assertVerified(station.report("beside"), 1);
  assertVerified(await handedOver(station, "beside", "b"), 1);
  station.close();
});

// R2. What a close speaks of

type Came = { from: { journal: string; worker: string }; entry: Entry };
/** The report of these entries as they arrive one by one, once each worker has said long after that this was all. */
const reportOf = (cluster: Cluster, entries: readonly Came[]): Reported => {
  const collector = cluster.another();
  for (const { from: origin, entry } of entries) collector.take(origin, [entry]);
  for (const [worker, { journal }] of cluster.stations) collector.take({ journal, worker }, [], cluster.time.now + 1_000_000);
  const report = collector.report("r");
  collector.close();
  return report;
};
/** With the second worker's clock ahead or behind by so much, and with every order of arrival. */
const everyWay = (cluster: Cluster, check: (report: Reported, why: string) => void): void => {
  const entries = cluster.all();
  assert.ok(entries.length <= 6, "control: few enough for every order");
  for (const ahead of [-60_000, -25_000, -15_000, -1_999, -500, 0, 500, 1_999, 15_000, 25_000, 60_000]) {
    const moved = entries.map(({ from: origin, entry }): Came => ({ from: origin, entry: origin.worker === "two" ? { ...entry, at: entry.at + ahead } : entry }));
    for (const some of [moved, [...moved].reverse()]) check(reportOf(cluster, some), `the second clock is ${ahead} ms ahead`);
  }
  for (const some of orders(entries)) check(reportOf(cluster, some), `in the order ${some.map(({ from: { worker }, entry: { n } }) => `${worker} ${n}`).join(", ")}`);
};
/** Machine a, and two workers whose clocks are less than a second apart at each step. */
async function two(): Promise<{ cluster: Cluster; first: Client }> {
  const cluster = await Cluster.of("one", "two"), first = new Client(cluster, "a");
  cluster.expect("r", ["a", null]);
  return { cluster, first };
}

test("R2, S2: a close that knows of fewer operations than another life did is `twice`, whichever clock is ahead", async () => {
  const { cluster, first } = await two();
  first.call("one");
  const second = first.copy();
  first.call("one");
  first.close("one");
  second.close("two");
  everyWay(cluster, (report, why) => {
    assertUnverified(report, why);
    assert.ok(detailsOf(report, "twice").length > 0, `${why}: ${brief(report)}`);
    assert.equal(report.count, 2, why);
  });
});

test("R2, S2: so is one that closed first and never heard of the other's work", async () => {
  const { cluster, first } = await two();
  first.call("one");
  const second = first.copy();
  second.close("two");
  first.call("one");
  first.close("one");
  everyWay(cluster, (report, why) => {
    assertUnverified(report, why);
    assert.ok(detailsOf(report, "twice").length > 0, `${why}: ${brief(report)}`);
  });
});

test("R2: work that one life begins after a close is not held against that close, though its answer was lost", async () => {
  const { cluster, first } = await two();
  first.call("one");
  // Nobody hears that it was closed, so nothing says that the claim after it came later, but the claim itself.
  first.send("two", "/forkex/present", first.closing());
  first.call("one");
  first.close("two");
  everyWay(cluster, (report, why) => assertVerified(report, 2, why));
});

test("R2: a claim that the close names as unanswered is no other life's", async () => {
  const { cluster, first } = await two();
  first.call("one");
  first.send("one", "/forkex/claim", first.claiming("never-answered"));
  first.send("two", "/forkex/present", { ...first.closing(), missed: 1, unanswered: ["never-answered"] });
  everyWay(cluster, (report, why) => {
    assertUnverified(report, why);
    assert.deepEqual(detailsOf(report, "twice"), [], why);
  });
});

// R3. Hand-overs in every order

/** What a service posted to the collector, of two runs on one worker. The entries of the second run came after the first had ended. */
async function posted(): Promise<{ cluster: Cluster; bodies: string[] }> {
  const cluster = await Cluster.of("one"), mine = new Client(cluster, "a"), other = new Client(cluster, "b", "other"), handOver = await loadHandOver(), stop = new AbortController(), bodies: string[] = [];
  cluster.expect("r", ["a", null]);
  mine.call("one");
  mine.close("one");
  const station = cluster.at("one"), next = [() => { cluster.time.now += 60_000; }, () => { other.claim("one"); }, () => { other.claim("one"); }, () => { cluster.time.now += 60_000; }];
  let held = 0;
  await handOver(station, {
    url: "http://collector.invalid", token, signal: stop.signal, wait: tick,
    send: async (_, init) => {
      const body = String(init!.body), { entries } = JSON.parse(body) as { entries: Entry[] };
      // It may begin with a question of how far the collector is. That says nothing.
      if (entries.length > 0 || held > 0) bodies.push(body);
      held = entries.at(-1)?.n ?? held;
      const through = held;
      if (held === station.entries(0).length) {
        const step = next.shift();
        if (step) step();
        else stop.abort();
      }
      return new Response(JSON.stringify({ through }), { headers: { "content-type": "application/json" } });
    },
  });
  return { cluster, bodies };
}
test("R3, C4, C12: the same hand-overs give the same report in every order, and a gap that belongs to another run changes nothing", { timeout: 60_000 }, async () => {
  const { cluster, bodies } = await posted(), serveCollector = await loadServeCollector();
  const said = bodies.map((body) => JSON.parse(body) as { entries: Entry[]; upto: number }), end = cluster.at("one").entries(0)[2]!.at;
  assert.deepEqual(said.map(({ entries }) => entries.map(({ n }) => n)), [[1, 2, 3], [], [4], [5], []], "control: these are the requests");
  assert.ok(said[0]!.upto < end + 2_000 && said[1]!.upto >= end + 2_000, "control: only the second says that the run is over");
  const reports = new Map<string, Reported>();
  for (const order of orders(bodies.map((_, index) => index))) {
    const collector = cluster.another(), url = await listen(serveCollector(collector, { token })), had: number[] = [];
    for (const index of order) {
      const { status } = await fetch(`${url}/forkex/journal`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: bodies[index]! });
      assert.equal(status, 200);
      had.push(index);
      const key = [...had].sort().join(), report = collector.report("r"), before = reports.get(key), why = `requests ${had.join(", ")}`;
      if (before) assert.deepEqual(report, before, `${why}: another order gives another report`);
      else reports.set(key, report);
      if (had.includes(0) && had.includes(1)) assertVerified(report, 1, why);
      if (!had.includes(0) || had.length === 1) assertUnverified(report, why);
    }
    const server = servers.pop()!;
    server.closeAllConnections();
    server.close();
    collector.close();
  }
  assert.equal(reports.size, 2 ** bodies.length - 1);
});

test("R3: entries of a run that are missing before what was handed over still stand in its way", async () => {
  const cluster = await Cluster.of("one"), mine = new Client(cluster, "a"), { collector } = cluster, origin = { journal: cluster.at("one").journal, worker: "one" };
  cluster.expect("r", ["a", null]);
  mine.call("one");
  mine.close("one");
  mine.call("one");
  mine.close("one");
  const entries = cluster.at("one").entries(0), later = cluster.time.now + 60_000;
  // The second call's claim and settlement are missing, and all six are said to be told.
  collector.take(origin, entries.slice(0, 3));
  collector.take(origin, entries.slice(5), later);
  assertUnverified(cluster.report());
  collector.take(origin, entries.slice(3, 5));
  assertVerified(cluster.report(), 2);
});

test("R3: what the collector keeps of hand-overs does not grow with their number", { timeout: 60_000 }, async () => {
  const cluster = await Cluster.of("one"), mine = new Client(cluster, "a"), Collector = await loadCollector(), file = join(scratch, "kept.sqlite"), origin = { journal: cluster.at("one").journal, worker: "one" };
  mine.call("one");
  mine.call("one");
  mine.close("one");
  const entries = cluster.at("one").entries(0), sizes: number[] = [];
  let upto = cluster.time.now;
  for (const count of [100, 1_600]) {
    const collector = new Collector(file);
    collector.take(origin, entries.slice(0, 2), upto);
    // With nothing in them, and with an entry that comes after a gap.
    for (let n = 0; n < count; n++) collector.take(origin, n % 2 === 0 ? [] : [entries[4]!], ++upto);
    collector.close();
    sizes.push(statSync(file).size);
  }
  assert.ok(sizes[1]! - sizes[0]! <= 12_000, `1,500 more take ${sizes[1]! - sizes[0]!} bytes`);
});

// R4. Older clients

for (const [path, field] of [["claim", "seen"], ["claim", "attempt"], ["settle", "seen"], ["settle", "attempt"], ["present", "seen"], ["present", "attempt"], ["present", "granted"]] as const) {
  test(`R4: one ${path} without \`${field}\` leaves a run on two workers UNVERIFIED, and one on a single worker as it was`, async () => {
    class Older extends Client {
      left = 1;
      override send(worker: string, to: string, body: object): ReturnType<Memory["send"]> {
        const { [field]: _, ...rest } = body as Record<string, unknown>;
        return super.send(worker, to, to.endsWith(path) && this.left-- > 0 ? rest : body);
      }
    }
    for (const [there, verified] of [["two", false], ["one", true]] as const) {
      const cluster = await Cluster.of("one", "two"), memory = new Older(cluster, "a");
      cluster.expect("r", ["a", null]);
      cluster.at("one").expect("r", [{ machine: "a", from: null }]);
      memory.call("one");
      memory.call(there);
      memory.close("one");
      cluster.deliverAll();
      if (verified) assertVerified(cluster.report(), 2);
      else assertUnverified(cluster.report(), `count ${cluster.report().count}`);
      if (verified) assertVerified(cluster.at("one").report("r"), 2, "by the worker itself");
      else assertUnverified(cluster.at("one").report("r"), "by the worker itself");
    }
  });
}

test("R4: two machines of one run, each on a worker of its own, need a newer client as well", async () => {
  for (const older of [true, false]) {
    const cluster = await Cluster.of("one", "two"), [a, b] = [new Client(cluster, "a"), new Client(cluster, "b")];
    cluster.expect("r", ["a", null], ["b", null]);
    if (older) b.send = (worker, path, { attempt: _, ...body }: any) => Client.prototype.send.call(b, worker, path, body);
    for (const [memory, worker] of [[a, "one"], [b, "two"]] as const) {
      memory.call(worker);
      memory.close(worker);
    }
    cluster.deliverAll();
    if (older) assertUnverified(cluster.report());
    else assertVerified(cluster.report(), 2);
  }
});

// R5. Handing over for a long time

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;
for (const [what, answer] of [["with nothing to send", (): Response => new Response('{"through":0}')], ["while nobody answers", (): Response => { throw new TypeError("fetch failed"); }]] as const) {
  test(`R5: memory stays flat over 100,000 pauses ${what}`, { timeout: 60_000 }, async () => {
    const cluster = await Cluster.of("one"), handOver = await loadHandOver(), stop = new AbortController(), heap: number[] = [];
    let pauses = 0, end = (): void => {};
    const enough = new Promise<void>((resolve) => { end = resolve; });
    const work = handOver(cluster.at("one"), {
      url: "http://collector.invalid", token, signal: stop.signal, send: async () => answer(),
      wait: async () => {
        pauses++;
        await tick();
        if (pauses === 20_000 || pauses === 120_000) {
          collectGarbage();
          heap.push(process.memoryUsage().heapUsed);
        }
        if (pauses === 120_000) end();
      },
    });
    await enough;
    stop.abort();
    await work;
    // One small thing kept for each pause is more than 5 MB.
    const grown = heap[1]! - heap[0]!;
    assert.ok(grown < 3_000_000, `100,000 pauses keep ${Math.round(grown / 100_000)} bytes each`);
  });
}

test("R5: stopping ends a pause at once, the first and a later one", { timeout: 20_000 }, async () => {
  const cluster = await Cluster.of("one"), handOver = await loadHandOver();
  for (const last of [1, 50]) {
    const stop = new AbortController();
    let pauses = 0, reached = (): void => {};
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const work = handOver(cluster.at("one"), {
      url: "http://collector.invalid", token, signal: stop.signal, send: async () => new Response('{"through":0}'),
      wait: () => (++pauses === last ? (reached(), new Promise<void>(() => {})) : tick()),
    });
    await waiting;
    stop.abort();
    await work;
    assert.equal(pauses, last);
  }
});

// R6. A lost number, after a move

/** All replies are lost, though each request arrives, until the operation runs without one. */
async function loseReplies(world: Workers): Promise<void> {
  const machine = world.processes.get("A")!, calls = (): number => world.waiting("A", ({ kind }) => kind === "call").length, before = calls();
  for (let round = 0; round < 60 && calls() === before; round++) {
    const [n, { kind }] = [...machine.pending].find(([, pending]) => pending.kind === "send" || pending.kind === "wait")!;
    if (kind === "send") world.reach("A", n);
    await machine.take({ end: n, value: undefined, failed: kind === "send" });
  }
  assert.equal(calls(), before + 1, "control: it runs without a claim");
}
for (const [which, earlier] of [["first", 0], ["third", 2]] as const) for (const [where, to] of [["on another worker", "two"], ["on the same worker, without a move", "one"]] as const) {
  test(`R6: the number of the ${which} claim, of which every reply was lost, is not given to the next operation ${where}`, async () => {
    const world = await Workers.of("one", "two"), keys: string[] = [];
    for (let n = 1; n <= earlier; n++) await world.work("A", `earlier ${n}`);
    await world.processes.get("A")!.take({ do: "start" });
    await loseReplies(world);
    const lost = world.sent.findLast(({ answer }) => answer.granted)!.answer.granted as { epoch: string; seq: number };
    assert.equal(lost.seq, earlier + 1, "control");
    await world.finish("A", "without a claim");
    if (to === "two") world.move("A", "two");
    for (const answer of ["next", "last"]) {
      const call = await world.begin("A");
      keys.push(world.processes.get("A")!.pending.get(call)!.path);
      await world.end("A", call, answer);
    }
    assert.ok(!keys.map(operationOf).includes(`${lost.epoch}#${lost.seq}`), `${keys.join(" and ")}: that number was lost`);
    assert.equal(new Set(keys).size, 2);
    await world.close("A");
    const report = world.report();
    assert.ok(report.operations.filter(({ seq }) => seq === lost.seq).every(({ response }) => response !== "next" && response !== "last"), brief(report));
    assert.ok(!kinds(report).includes("restarted") && !kinds(report).includes("twice"), brief(report));
    if (report.verdict === "VERIFIED") assert.equal(report.count, earlier + 3, brief(report));
  });
}

// A first claim goes alone, so there is an earlier one. The number that one of two claims lost may go to the other. No two calls have one key for all that, and the count is right.
for (const earlier of [1, 3]) for (const lost of [0, 1]) for (const [when, arrived] of [["it alone had arrived", [lost]], ["both had arrived", [0, 1]], ["both had arrived the other way round", [1, 0]]] as const) {
  test(`R6: two claims under way after ${earlier} earlier, a move, and claim ${lost + 1} is never answered, when ${when}`, async () => {
    for (const heard of [false, true]) for (const waits of [false, true]) {
      const why = `${heard ? "the second worker gets it too" : "the second worker never gets it"}, and the other claim ${waits ? "goes after it" : "goes first"}`;
      const world = await Workers.of("one", "two"), machine = world.processes.get("A")!, keys: string[] = [];
      const claims = (): [number, string][] => [...machine.pending].filter(([, { path }]) => path.endsWith("/claim")).map(([n, { body }]) => [n, (JSON.parse(body) as { nonce: string }).nonce]);
      const calls = (): number[] => world.waiting("A", ({ kind }) => kind === "call");
      for (let n = 1; n <= earlier; n++) {
        const call = await world.begin("A");
        keys.push(machine.pending.get(call)!.path);
        await world.end("A", call, `earlier ${n}`);
      }
      await world.claim("A");
      await world.claim("A");
      const both = claims();
      assert.equal(both.length, 2, "control: two claims are under way");
      for (const index of arrived) world.reach("A", both[index]![0]);
      assert.equal(world.sent.at(-arrived.length)!.answer.granted?.seq, earlier + 1, "control: a number was given");
      world.move("A", "two");
      for (let round = 0; round < 200 && calls().length < 2; round++) {
        for (const [n, nonce] of claims()) {
          if (nonce === both[lost]![1]) {
            const { dead } = machine.pending.get(n)!;
            if (heard && !dead) world.reach("A", n);
            await machine.take({ end: n, value: undefined, failed: true });
          } else if (!waits || calls().length > 0) {
            if (!machine.pending.get(n)!.dead) world.reach("A", n);
            await world.hear("A", n);
          }
        }
        for (const n of world.waiting("A", ({ kind }) => kind === "wait")) if (machine.pending.has(n)) await machine.take({ end: n, value: undefined, failed: false });
      }
      assert.equal(calls().length, 2, `control: both run, ${why}`);
      for (const [index, call] of calls().entries()) {
        keys.push(machine.pending.get(call)!.path);
        await world.end("A", call, `call ${index}`);
      }
      const last = await world.begin("A");
      keys.push(machine.pending.get(last)!.path);
      await world.end("A", last, "last");
      const given = keys.filter((key) => key !== "");
      assert.equal(new Set(given).size, given.length, `two calls have one key, ${why}`);
      assert.ok(given.length >= earlier + 2, `control: only the lost claim's call may have no key, ${why}`);
      await world.close("A");
      const report = world.report();
      assert.ok(report.verdict === "UNVERIFIED" || report.count === earlier + 3, `${why}: ${brief(report)}`);
    }
  });
}

// R7 and R8. A client whose outside is written by hand

type Answer = Awaited<ReturnType<Outside["send"]>>;
const ok = (body: unknown): Answer => ({ status: 200, text: JSON.stringify(body) });
const granted = (seq: number): Answer => ok({ granted: { epoch: "e", seq } }), recorded = ok({ settled: "recorded" }), confirmed = ok({ epoch: "e" });
/** `reply` answers a request with this path, or loses it when it gives nothing. A close that waits for long is told that its time is up. */
function client(reply: (path: string, body: any, text: string) => Answer | undefined) {
  const sent: { path: string; body: any }[] = [], problems: unknown[] = [], keys: (string | undefined)[] = [];
  let drawn = 0;
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => { problems.push(error); } }, {
    send: async (to, text) => {
      const path = to.slice(to.lastIndexOf("/") + 1), body = JSON.parse(text);
      sent.push({ path, body });
      return reply(path, body, text) ?? Promise.reject(new Error("no answer"));
    },
    random: () => `random-value-${++drawn}`,
    wait: async (_, idle) => { for (let n = 0; n < (idle ? 200 : 1); n++) await tick(); },
  });
  const work = (id: string): Promise<string> => forkex.operation("chat", async ({ key }) => { keys.push(key && operationOf(key)); return id; }, { responseId: (one) => one });
  return { forkex, problems, keys, work, of: (path: string): any[] => sent.filter((one) => one.path === path).map(({ body }) => body) };
}

test("R6: after a claim whose replies were all lost, the next operation asks once and waits for nothing else", async () => {
  let back = false, seq = 0;
  const { keys, of, work } = client((path) => (path === "claim" ? (back ? granted(++seq + 1) : undefined) : path === "settle" ? recorded : confirmed));
  await work("msg-1");
  const lost = of("claim").length;
  back = true;
  await work("msg-2");
  assert.equal(of("claim").length, lost + 1);
  assert.equal(keys.length, 2);
  assert.equal(keys[1], "e#2");
});

for (const wrong of [2, 1]) {
  test(`R7: a new claim that says last=3 and is granted ${wrong} has no answer, and is sent again`, async () => {
    const answers = [granted(1), granted(3), granted(wrong), granted(4)], { keys, of, work, problems } = client((path) => (path === "claim" ? answers.shift() : path === "settle" ? recorded : confirmed));
    for (const id of ["msg-1", "msg-2", "msg-3"]) await work(id);
    assert.equal(of("claim")[2].last, 3, "control");
    assert.deepEqual(keys, ["e#1", "e#3", "e#4"]);
    assert.equal(of("claim").length, 4);
    assert.equal(of("claim")[2].nonce, of("claim")[3].nonce, "it is still the same claim");
    assert.deepEqual(problems, []);
  });
}

test("R7: the answer to a claim that was sent before may be lower, since its first request may have been counted", async () => {
  const answers = [granted(1), granted(3), undefined, granted(2)], { keys, of, work } = client((path) => (path === "claim" ? answers.shift() : path === "settle" ? recorded : confirmed));
  for (const id of ["msg-1", "msg-2", "msg-3"]) await work(id);
  assert.deepEqual(keys, ["e#1", "e#3", "e#2"]);
  assert.equal(of("claim").length, 4);
});

for (const status of [400, 403, 409, 413]) {
  test(`R8: a settlement refused with a ${status} is sent once, and every close says that its operation is not settled`, async () => {
    const ledger = new Ledger(":memory:");
    ledger.expect("r", [{ machine: "a", from: null }]);
    const { forkex, problems, of, work } = client((path, _, text) => (path === "settle" ? { status, text: '{"error":"no"}' } : ok(tell(ledger, "a", `/forkex/${path}`, text))));
    await work("msg-1");
    for (const time of [1, 2, 3]) {
      const before = problems.length;
      await forkex.close();
      assert.ok(problems.length > before, `close ${time} said nothing`);
      assert.equal(of("settle").length, 1, `after close ${time}`);
    }
    for (const { open } of of("present")) assert.equal(open.length, 1, "each close that was sent names it");
    const { verdict, problems: [first] } = ledger.report("r");
    assert.equal(verdict, "UNVERIFIED", first?.kind);
    ledger.close();
  });
}

test("R8: a settlement without an answer is sent again at the next close, until it is answered", async () => {
  for (const nothing of [undefined, { status: 503, text: "" }]) {
    let back = false;
    const { forkex, of, work, problems } = client((path) => (path === "claim" ? granted(1) : path === "settle" ? (back ? recorded : nothing) : confirmed));
    await work("msg-1");
    await forkex.close();
    const before = of("settle").length;
    assert.ok(before > 1, "control: it was sent more than once");
    back = true;
    const told = problems.length;
    await forkex.close();
    assert.equal(of("settle").length, before + 1);
    assert.deepEqual(of("present").at(-1).open, []);
    assert.equal(problems.length, told, "nothing is left to tell");
  }
});

// R9. What an entry says it was granted

const contents = { "nothing about it": {}, undefined: { granted: undefined }, null: { granted: null }, 0: { granted: 0 }, "its number": { granted: 1 }, "another number": { granted: 2 } } as Record<string, object>;
for (const [one, first] of Object.entries(contents)) {
  test(`R9: a claim's entry with ${one} for \`granted\` is not the same as one with something else`, async () => {
    for (const [other, second] of Object.entries(contents)) {
      const cluster = await Cluster.of("one"), memory = new Client(cluster, "a"), origin = { journal: cluster.at("one").journal, worker: "one" };
      cluster.expect("r", ["a", null]);
      memory.call("one");
      memory.close("one");
      const [{ granted: _, ...claim }, ...rest] = cluster.at("one").entries(0) as (Entry & { granted?: unknown })[] as [Entry & { granted?: unknown }, ...Entry[]];
      const why = `${one}, then ${other}`, take = (content: object): boolean => { try { cluster.collector.take(origin, [{ ...claim, ...content } as Entry]); return true; } catch { return false; } };
      if (!take(first)) return assert.ok(one !== "its number", "an entry as the worker wrote it");
      cluster.collector.take(origin, rest, cluster.time.now + 60_000);
      const before = cluster.report();
      if (one === "its number") assertVerified(before, 1, "control");
      const taken = take(second), now = cluster.report();
      // Without the field and with nothing in it is one content: it is lost on the way over HTTP.
      const same = one === other || [one, other].every((name) => name === "undefined" || name === "nothing about it");
      if (same) assert.deepEqual([taken, now], [true, before], why);
      else {
        assertUnverified(now, why);
        assert.ok(!taken, `${why}: it was taken for the same`);
      }
    }
  });
}

test("R9: the same entry again, as its worker wrote it, changes nothing", async () => {
  const { cluster, first } = await two(), random = from(1);
  first.call("one");
  first.close("two");
  cluster.deliverAll();
  const before = cluster.report();
  assertVerified(before, 1);
  for (let time = 0; time < 5; time++) for (const { from: origin, entry } of cluster.all()) if (random() < 0.7) (cluster.collector as Collector).take(origin, [structuredClone(entry)]);
  assert.deepEqual(cluster.report(), before);
});
