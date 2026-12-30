// W1 to W7: one worker's service answers its machines by itself, and keeps what it was told in a journal.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "../src/core/ledger.ts";
import { assertUnverified, assertVerified, brief, Cluster, loadStation, Memory, nonce, pause, Workers, type Reported, type Station } from "./workers.ts";
import { World } from "./world.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-station-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// W1

for (const [run, mine, other] of [["r", "mch_1", "mch_10"], ["r", "mch_10", "mch_1"], ["nightly/review", "mch_a", "mch_b"], ["a/mch_a", "mch_a", "mch_b"], ["n".repeat(128), "mch_a", "mch_b"]] as const) {
  test(`W1: a service that never heard of an epoch of ${run.slice(0, 20)} tells ${mine}'s own from ${other}'s`, async () => {
    const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, mine, run);
    const { epoch } = memory.call("one");
    assert.ok(epoch.startsWith(`${run}/${mine}/`), epoch);
    assert.match(epoch.slice(`${run}/${mine}/`.length), /^[^/]+$/);
    const theirs = memory.copy(other);
    const { granted } = memory.send("two", "/forkex/claim", memory.claiming());
    assert.deepEqual(granted, { epoch, seq: 2 });
    const { forked } = theirs.send("two", "/forkex/claim", theirs.claiming());
    assert.deepEqual([forked?.parent, forked?.at], [epoch, 1]);
    assert.ok(forked!.epoch.startsWith(`${run}/${other}/`), forked!.epoch);
  });
}

// W2

test("W2: a fork on another worker is told so at its first claim, with its source's worker gone", async () => {
  const cluster = await Cluster.of("one", "two"), source = new Memory(cluster, "a");
  source.call("one");
  source.call("one");
  const fork = source.copy("b");
  cluster.at("one").close();
  const first = fork.hear(fork.send("two", "/forkex/claim", fork.claiming()));
  assert.deepEqual([first.granted, first.forked?.parent, first.forked?.at], [undefined, source.epoch, 2]);
  assert.deepEqual(fork.claim("two"), { epoch: first.forked!.epoch, seq: 1 });
});

test("W2: a fork's new epoch has the same id whichever worker makes it, and another fork has another", async () => {
  const cluster = await Cluster.of("one", "two", "three"), source = new Memory(cluster, "a");
  source.call("one");
  const told = (machine: string, worker: string, last = 1): string | undefined => {
    const fork = source.copy(machine);
    fork.last = last;
    return fork.send(worker, "/forkex/claim", fork.claiming()).forked?.epoch;
  };
  const id = told("b", "one");
  assert.ok(id);
  assert.equal(told("b", "two"), id);
  assert.equal(told("b", "three"), id);
  // Derived: the claims a memory had in flight were written at different numbers, and are still one memory's.
  assert.equal(told("b", "two", 0), id);
  assert.notEqual(told("c", "two"), id);
  const closing = source.copy("b");
  assert.equal(closing.send("three", "/forkex/present", closing.closing()).epoch, id, "it may close before it claims anything");
});

test("W2: the same fork asked of two workers is one epoch in the report", async () => {
  const cluster = await Cluster.of("one", "two", "three"), source = new Memory(cluster, "a");
  source.call("one");
  cluster.expect("r", ["a", null], ["b", "a"]);
  const fork = source.copy("b");
  // The first worker's answer is lost, and the machine moves on.
  fork.send("two", "/forkex/claim", fork.claiming("the-forks-first", 1));
  const at = fork.claim("three", "the-forks-first", 2);
  fork.settle("three", at, "msg-of-the-fork");
  fork.close("three");
  source.close("one");
  cluster.deliverAll();
  const report = cluster.report();
  assertVerified(report, 2);
  assert.deepEqual(report.epochs.map(({ machine, parent, at: from }) => [machine, parent, from]).sort(), [["a", null, null], ["b", source.epoch, 1]]);
});

test("W2: a fork of a source that had not claimed anything begins on another worker, and is verified", async () => {
  const world = await Workers.of("one", "two");
  await world.fork("A", "B", "two");
  await world.work("B", "of B");
  await world.work("A", "of A");
  await world.close("A", "B");
  assertVerified(world.report(), 2);
});

// W3

test("W3: a machine that moves goes on in its epoch, after the last number it knows, also when it comes back", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const where = ["one", "one", "two", "two", "two", "one", "two"];
  const given = where.map((worker) => memory.call(worker));
  assert.deepEqual(given, where.map((_, index) => ({ epoch: given[0]!.epoch, seq: index + 1 })));
  memory.close("one");
  cluster.deliverAll();
  assertVerified(cluster.report(), 7);
  assert.equal(cluster.report().epochs.length, 1);
});

for (const first of [true, false]) {
  test(`W3: a claim repeated on another worker with the same nonce is one operation, ${first ? "also the first of all" : "later in the epoch"}`, async () => {
    const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
    cluster.expect("r", ["a", null]);
    if (!first) memory.call("one");
    memory.send("one", "/forkex/claim", memory.claiming("repeated", 1));
    const at = memory.claim("two", "repeated", 2);
    memory.settle("two", at, "msg-repeated");
    memory.call("one");
    memory.close("two");
    cluster.deliverAll();
    assertVerified(cluster.report(), first ? 2 : 3);
  });
}

// W4

test("W4: a settlement for an epoch the service does not know is deferred, and decided in the report", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const at = memory.claim("one");
  assert.equal(memory.settle("two", at, "msg-elsewhere"), "deferred");
  memory.close("two");
  cluster.deliverAll();
  const report = cluster.report();
  assertVerified(report, 1);
  assert.deepEqual(report.operations.map(({ outcome, response }) => [outcome, response]), [["ok", "msg-elsewhere"]]);
});

test("W4 (derived): so is one for an operation that another worker granted, in an epoch this one knows", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const early = memory.claim("one"), late = memory.claim("two");
  assert.equal(memory.settle("two", early, "msg-early"), "deferred");
  assert.equal(memory.settle("two", late, "msg-late"), "recorded");
  memory.close("two");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
});

test("W4 (derived): two results for one deferred settlement are never verified", async () => {
  const cluster = await Cluster.of("one", "two", "three"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const at = memory.claim("one");
  for (const [worker, response] of [["two", "msg-x"], ["three", "msg-y"]] as const) memory.settle(worker, at, response);
  memory.close("one");
  cluster.deliverAll();
  assertUnverified(cluster.report());
});

test("W4: the client takes a deferred settlement for settled", async () => {
  const world = await Workers.of("one", "two");
  const call = await world.begin("A");
  world.move("A", "two");
  await world.end("A", call, "answered after the move");
  assert.deepEqual(world.sent.filter(({ path }) => path.endsWith("/settle")).map(({ answer }) => answer.settled), ["deferred"], "sent once");
  await world.close("A");
  assert.deepEqual(world.sent.at(-1)!.body.open, []);
  assertVerified(world.report(), 1);
});

// W5

test("W5: every answer names its journal and entry, and the journal holds what was told, in that order", async () => {
  const Station = await loadStation();
  let now = 5_000;
  const station = new Station(":memory:", { worker: "one", now: () => now });
  const told: [string, string, string][] = [];
  const tell = (machine: string, path: string, body: object): any => {
    now += pause;
    told.push([machine, path, JSON.stringify(body)]);
    return station.tell(machine, path, JSON.stringify(body));
  };
  const claim = { run: "r", epoch: null, last: 0, nonce: "claim-1", name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 };
  const first = tell("a", "/forkex/claim", claim), again = tell("a", "/forkex/claim", { ...claim, attempt: 2 });
  assert.deepEqual(again.granted, first.granted);
  tell("a", "/v1/traces", { resourceSpans: [] });
  const at = { ...first.granted, current: first.granted.epoch, last: 1 };
  const settled = tell("a", "/forkex/settle", { run: "r", ...at, nonce: "settle-1", outcome: "ok", response: "x", seen: {}, attempt: 1 });
  const closed = tell("a", "/forkex/present", { run: "r", epoch: at.epoch, last: 1, nonce: "close-1", came: null, missed: 0, open: [], seen: {}, attempt: 1, granted: { [at.epoch]: 1 } });
  assert.ok(typeof station.journal === "string" && station.journal.length >= 8);
  assert.deepEqual([first, again, settled, closed].map((answer) => answer.at), [1, 2, 4, 5].map((n) => ({ journal: station.journal, n })));
  const entries = station.entries(0);
  assert.deepEqual(entries.map(({ n, machine, path }) => [n, machine, path]), told.map(([machine, path], index) => [index + 1, machine, path]));
  assert.deepEqual(entries.map(({ body }) => JSON.parse(body)), told.map(([, , body]) => JSON.parse(body)));
  assert.deepEqual(entries.map((entry) => entry.at), told.map((_, index) => 5_000 + pause * (index + 1)));
  assert.deepEqual(station.entries(1, 2), entries.slice(1, 3));
  assert.deepEqual(station.entries(5), []);
  assert.equal(station.tell("a", "/forkex/expect", "[]"), undefined, "a machine may only send evidence");
  assert.equal(station.entries(0).length, 5);
});

test("W5: the client sends what each journal answered it with, and a fork inherits that", async () => {
  const world = await Workers.of("one", "two", "three");
  const journal = (name: string): string => world.cluster.at(name).journal;
  await world.work("A", "1");
  await world.fork("A", "B", "two");
  await world.work("B", "2");
  await world.work("A", "3");
  world.move("B", "three");
  await world.work("B", "4");
  await world.close("A", "B");
  /** What a correct client has heard by the time it sends each request. */
  const heard: Record<string, Record<string, number>> = { A: {} };
  for (const [index, { machine, path, body, answer }] of world.sent.entries()) {
    heard[machine] ??= { [journal("one")]: 2 };
    assert.deepEqual(body.seen, heard[machine], `request ${index + 1}, ${path} of ${machine}`);
    heard[machine][answer.at.journal] = answer.at.n;
  }
  assert.deepEqual(Object.keys(heard["B"]!).sort(), ["one", "two", "three"].map(journal).sort());
  assertVerified(world.report(), 4);
});

test("W5, S1, S2: the client numbers its attempts from 1, and says at its close how many operations were granted", async () => {
  const world = await Workers.of("one");
  await world.work("A", "1");
  const claim = await world.claim("A");
  world.reach("A", claim);
  world.move("A", "one");
  await world.run("A");
  await world.finish("A", "2");
  await world.fork("A", "B", "one");
  await world.work("B", "3");
  await world.close("A", "B");
  const attempts = new Map<string, number[]>();
  for (const { machine, body } of world.sent) attempts.set(`${machine} ${body.nonce}`, [...(attempts.get(`${machine} ${body.nonce}`) ?? []), body.attempt]);
  // The claim whose answer was lost was sent twice.
  assert.deepEqual(world.sent.filter(({ machine, path }) => machine === "A" && path.endsWith("/claim")).map(({ body }) => body.attempt), [1, 1, 2]);
  for (const [name, all] of attempts) assert.deepEqual(all, all.map((_, index) => index + 1), name);
  const closes = Object.fromEntries(world.sent.filter(({ path }) => path.endsWith("/present")).map(({ machine, body }) => [machine, body]));
  assert.equal(closes["A"].granted[closes["A"].epoch], 2);
  assert.equal(closes["B"].granted[closes["B"].epoch], 1);
  assertVerified(world.report(), 3);
});

for (const [journals, verified] of [[256, true], [257, false]] as const) {
  test(`W5: a run over ${journals} journals is ${verified ? "" : "not "}verified${verified ? "" : ", and says why"}`, async () => {
    const names = Array.from({ length: journals }, (_, index) => `worker-${index}`), world = await Workers.of(...names);
    for (const [index, name] of names.entries()) {
      if (index > 0) world.move("A", name);
      await world.work("A", `msg-${index}`);
    }
    await world.close("A");
    const report = world.report();
    if (verified) assertVerified(report, journals);
    else {
      assertUnverified(report);
      assert.ok(report.problems.some(({ detail }) => /journal|256/i.test(detail)), brief(report));
    }
  });
}

for (const [what, wrong] of [
  ["a list for seen", { seen: [1] }], ["text for seen", { seen: "x" }], ["a negative entry in seen", { seen: { j: -1 } }], ["half an entry in seen", { seen: { j: 1.5 } }], ["text for an entry in seen", { seen: { j: "1" } }],
  ["attempt 0", { attempt: 0 }], ["attempt 1.5", { attempt: 1.5 }], ["text for an attempt", { attempt: "1" }],
] as const) {
  test(`W5 (derived): a request with ${what} is refused, and the service goes on`, async () => {
    const cluster = await Cluster.of("one"), memory = new Memory(cluster, "a");
    cluster.expect("r", ["a", null]);
    assert.throws(() => memory.send("one", "/forkex/claim", { ...memory.claiming(), ...wrong }));
    memory.call("one");
    memory.close("one");
    cluster.deliverAll();
    assertVerified(cluster.report(), 1);
  });
}

test("W5 (derived): a close with a wrong `granted` is refused", async () => {
  const cluster = await Cluster.of("one"), memory = new Memory(cluster, "a");
  const { epoch } = memory.call("one");
  for (const granted of [[1], "x", { [epoch]: -1 }, { [epoch]: "1" }, { [epoch]: 0.5 }]) assert.throws(() => memory.send("one", "/forkex/present", { ...memory.closing(), granted }), JSON.stringify(granted));
});

// W6

test("W6: the journal, its id and what was answered are there when the file is opened again", async () => {
  const Station = await loadStation(), file = join(scratch, "again.sqlite");
  const claim = JSON.stringify({ run: "r", epoch: null, last: 0, nonce: "before-the-end", name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 });
  const before = new Station(file, { worker: "one" });
  const { granted } = before.tell("a", "/forkex/claim", claim) as { granted: { epoch: string; seq: number } };
  const [journal, entries] = [before.journal, before.entries(0)];
  before.close();
  const station = new Station(file, { worker: "one" });
  assert.equal(station.journal, journal);
  assert.deepEqual(station.entries(0), entries);
  const next = JSON.stringify({ ...JSON.parse(claim), epoch: granted.epoch, last: 1, nonce: "after-it", seen: { [journal]: 1 } });
  assert.deepEqual(station.tell("a", "/forkex/claim", next), { granted: { epoch: granted.epoch, seq: 2 }, at: { journal, n: 2 } });
  const repeated = station.tell("a", "/forkex/claim", JSON.stringify({ ...JSON.parse(claim), attempt: 2 })) as { granted: object };
  assert.deepEqual(repeated.granted, granted, "a claim answered before is answered alike after");
  station.close();
  const other = new Station(join(scratch, "other.sqlite"), { worker: "one" });
  assert.notEqual(other.journal, journal, "a new file is a new journal");
  other.close();
});

test("W6: what was answered survives a service that is killed right after", async () => {
  await loadStation();
  const file = join(scratch, "killed.sqlite");
  const program = `
    const { Station } = await import(${JSON.stringify(new URL("../src/core/station.ts", import.meta.url).href)});
    const station = new Station(${JSON.stringify(file)}, { worker: "one" });
    let epoch = null;
    for (let n = 0; n < 20; n++) {
      const answer = station.tell("a", "/forkex/claim", JSON.stringify({ run: "r", epoch, last: n, nonce: "claim-number-" + n, name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 }));
      epoch = answer.granted.epoch;
      require("node:fs").writeSync(1, JSON.stringify(answer.at) + "\\n");
    }
    process.kill(process.pid, "SIGKILL");`;
  const { signal, stdout, stderr } = spawnSync(process.execPath, ["-e", `(async () => {${program}})()`], { encoding: "utf8", timeout: 30_000 });
  assert.equal(signal, "SIGKILL", stderr);
  const answered = stdout.trim().split("\n").map((line) => JSON.parse(line) as { journal: string; n: number });
  assert.equal(answered.length, 20);
  const Station = await loadStation(), station = new Station(file, { worker: "one" });
  assert.equal(station.journal, answered[0]!.journal);
  assert.deepEqual(station.entries(0).map(({ n }) => n), answered.map(({ n }) => n));
  station.close();
});

// W7. That the service has the same routes without a collector is tried on the real process, in collect-service.test.ts.

/** The report without what is new in it, and with the epochs numbered, since their ids have another form. */
const plain = (report: Report | Reported): unknown => {
  let text = JSON.stringify({ ...report, workers: undefined, quiet: undefined });
  for (const [index, { id }] of report.epochs.entries()) text = text.replaceAll(id, `epoch-${index}`);
  return JSON.parse(text);
};
/** Real clients on one service that has no collector. */
class Alone extends World {
  readonly station: Station;
  #time = 0;
  constructor(station: Station) {
    super();
    this.station = station;
    station.expect("r", [{ machine: "A", from: null }]);
  }
  override answer(machine: string, path: string, body: string): object | undefined {
    return this.station.tell(machine, path, body);
  }
  override declare(machine: Parameters<World["declare"]>[0]): void {
    this.station.expect("r", [machine]);
  }
  override tick(): number {
    return ++this.#time;
  }
}
const histories: Record<string, { play: (world: World) => Promise<void>; verdict: string; count: number }> = {
  "a fork and a rollback": {
    verdict: "VERIFIED", count: 5,
    play: async (world) => {
      await world.work("A", "1");
      const point = await world.point("A");
      await world.work("A", "2");
      await world.from(await world.point("A"), "B");
      await world.work("B", "3");
      await world.from(point, "C", "A");
      await world.work("C", "4");
      await world.work("A", "5");
      await world.close("A", "B", "C");
    },
  },
  "a fork with a call in flight": {
    verdict: "VERIFIED", count: 2,
    play: async (world) => {
      await world.begin("A");
      await world.from(await world.point("A"), "B");
      await world.finish("A", "one answer");
      await world.finish("B", "another");
      await world.close("A", "B");
    },
  },
  "a machine that did not close": { verdict: "UNVERIFIED", count: 1, play: (world) => world.work("A", "1") },
  "a fork whose call gave no id": {
    verdict: "UNVERIFIED", count: 1,
    play: async (world) => {
      const call = await world.begin("A");
      await world.from(await world.point("A"), "B");
      await world.end("A", call, "1");
      await world.end("B", call, null);
      await world.close("A", "B");
    },
  },
};
for (const [what, { play, verdict, count }] of Object.entries(histories)) {
  test(`W7: a service that works alone reports ${what} as today`, async () => {
    const Station = await loadStation();
    let clock = 0;
    const alone = new Alone(new Station(":memory:", { worker: "one", now: () => ++clock })), today = new World();
    for (const world of [alone, today]) await play(world);
    const report = alone.station.report("r");
    assert.deepEqual([report.verdict, report.count], [verdict, count], brief(report));
    assert.deepEqual(plain(report), plain(today.ledger.report("r")));
  });
}

test("W7: a fork that was announced to a service that works alone leaves its run UNVERIFIED until it is declared", async () => {
  const cluster = await Cluster.of("one"), station = cluster.at("one"), memory = new Memory(cluster, "a");
  station.expect("r", [{ machine: "a", from: null }]);
  memory.call("one");
  station.forking("r", { id: "fork-1", source: "a", count: 1 });
  const fork = memory.copy("b"), at = cluster.time.now;
  fork.call("one");
  for (const one of [memory, fork]) one.close("one");
  assertUnverified(station.report("r"));
  station.expect("r", [{ machine: "b", from: "a", at }], "fork-1");
  assertVerified(station.report("r"), 2);
});

test("W7: a machine that has seen another journal makes that report UNVERIFIED, which names the journal", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  for (const name of ["one", "two"]) cluster.at(name).expect("r", [{ machine: "a", from: null }]);
  memory.call("one");
  memory.close("one");
  assertVerified(cluster.at("one").report("r"), 1, "while it has seen only this one");
  memory.call("two");
  memory.call("one");
  memory.close("one");
  const report = cluster.at("one").report("r"), other = cluster.at("two").journal;
  assertUnverified(report);
  assert.ok(report.problems.some(({ detail }) => detail.includes(other.slice(0, 8))), brief(report));
});

test("W7 (derived): a run that never left this worker is verified beside one that did", async () => {
  const cluster = await Cluster.of("one", "two"), stays = new Memory(cluster, "a"), goes = new Memory(cluster, "b", "other");
  cluster.at("one").expect("r", [{ machine: "a", from: null }]);
  goes.call("two");
  goes.call("one");
  stays.call("one");
  stays.close("one");
  assertVerified(cluster.at("one").report("r"), 1);
});

test("W1 to W7: a client from before, without `seen` and `attempt`, is answered as ever, and is verified on one worker only", async () => {
  const cluster = await Cluster.of("one", "two");
  const old = (run: string, workers: readonly string[]): void => {
    const memory = new Memory(cluster, `of-${run}`, run);
    cluster.expect(run, [memory.machine, null]);
    const strip = (body: object): object => ({ ...body, seen: undefined, attempt: undefined, granted: undefined });
    for (const worker of workers) {
      const at = memory.hear(memory.send(worker, "/forkex/claim", strip(memory.claiming()))).granted!;
      memory.send(worker, "/forkex/settle", strip(memory.settling(at, nonce())));
    }
    memory.send(workers.at(-1)!, "/forkex/present", strip(memory.closing()));
  };
  old("stays", ["one", "one"]);
  old("moves", ["one", "two"]);
  cluster.deliverAll();
  assertVerified(cluster.report("stays"), 2);
  assertUnverified(cluster.report("moves"), "nothing says what it has seen");
});

test("W1 to W7: a machine labelled for one run may not write into another", async () => {
  const cluster = await Cluster.of("one"), memory = new Memory(cluster, "a", "theirs");
  assert.throws(() => cluster.at("one").tell("a", "/forkex/claim", JSON.stringify(memory.claiming()), "mine"));
  assert.deepEqual(cluster.at("one").entries(0).filter(({ body }) => body.includes("theirs")), [], "and nothing of it is kept");
});

test("control: today's ledger gives these histories the verdicts written here", async () => {
  for (const [what, { play, verdict, count }] of Object.entries(histories)) {
    const today = new World();
    await play(today);
    const report = today.ledger.report("r");
    assert.deepEqual([report.verdict, report.count], [verdict, count], what);
  }
});
