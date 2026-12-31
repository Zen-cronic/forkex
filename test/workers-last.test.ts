// What a close and a settlement of a fork say, entries with content that no client sends, a refusal beside other answers,
// how much a report lists, and which workers a collector knows after a restart. Each has its nearest neighbours beside it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Forkex, type Outside } from "../src/client/index.ts";
import { cameFrom, oddities, permutations, replayed, replays, type History } from "./orders.ts";
import { answers, assertUnverified, assertVerified, brief, Cluster, kinds, loadCollector, loadServeCollector, loadStation, Memory, nonce, type At, type Collector, type Entry, type Reported } from "./workers.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-last-")), servers: Server[] = [];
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

/** The reports over all orders of what these workers have. */
async function inEveryOrder(cluster: Cluster): Promise<Reported[]> {
  const classes = { Station: await loadStation(), Collector: await loadCollector() };
  const history: History = { steps: [], bare: false, limits: {}, entries: cameFrom(cluster.stations), expected: cluster.declared.flatMap(({ machines }) => machines), answers: 0, refused: 0 };
  return [...replays(history)].map((order) => replayed(classes, history, order));
}
const oneReport = (reports: readonly Reported[]): void => {
  assert.equal(new Set(reports.map(({ verdict, count }) => `${verdict} ${count}`)).size, 1, [...new Set(reports.map(brief))].join(" or "));
};
/** Machine a and its fork b, on these workers, which are all told of both. */
class Two {
  readonly cluster: Cluster;
  readonly a: Memory;
  constructor(cluster: Cluster) {
    [this.cluster, this.a] = [cluster, new Memory(cluster, "a")];
    cluster.expect("r", ["a", null]);
    for (const station of cluster.stations.values()) station.expect("r", [{ machine: "a", from: null }]);
  }
  static async of(...names: string[]): Promise<Two> { return new Two(await Cluster.of(...names)); }
  fork(): Memory {
    this.cluster.expect("r", ["b", "a"]);
    for (const station of this.cluster.stations.values()) station.expect("r", [{ machine: "b", from: "a", at: this.cluster.time.now }]);
    return this.a.copy("b");
  }
  /** What each has to say: the only worker, if there is one, and the collector in every order. */
  async reports(): Promise<Reported[]> {
    const own = this.cluster.stations.size === 1 ? [this.cluster.at("one").report("r")] : [];
    return [...own, ...await inEveryOrder(this.cluster)];
  }
}
const places: [string, string[]][] = [["one worker", ["one", "one", "one"]], ["three workers", ["one", "two", "three"]]];

// Z1. Closes that a fork has from its source

// One that did nothing leaves open what became of the call that it has, so its run is UNVERIFIED in any case.
type Ends = "sends the old close again" | "sends it again and then its own" | "sends its own and then the old one";
for (const [where, [one, two, three]] of places) for (const withEpoch of [true, false]) for (const works of [true, false]) for (const ends of ["sends the old close again", "sends it again and then its own", "sends its own and then the old one"] as Ends[]) {
  test(`Z1, Q13: on ${where} a fork that ${works ? "worked" : "did nothing"} ${ends} is ${ends === "sends the old close again" ? "not closed" : "closed by its own"}, and the old one had ${withEpoch ? "an" : "no"} epoch`, async () => {
    const world = await Two.of(...new Set([one!, two!, three!])), { a } = world;
    if (withEpoch) a.call(one!, "msg-0");
    const id = nonce(), close = { ...a.closing([], id), closes: 1, ...(withEpoch ? {} : { first: id }) };
    a.send(two!, "/forkex/present", close);
    const at = a.hear(a.send(one!, "/forkex/claim", { ...a.claiming(), closes: 1, ...(withEpoch ? {} : { first: id }) })).granted!, b = world.fork(), again = (memory: Memory): void => { memory.hear(memory.send(two!, "/forkex/present", { ...close, attempt: 2, seen: { ...memory.seen } })); };
    const nonceOfBoth = nonce(), own = (memory: Memory, worker: string, open: string[] = []): void => { memory.hear(memory.send(worker, "/forkex/present", { ...memory.closing(open), closes: 2 })); };
    a.hear(a.send(one!, "/forkex/settle", a.settling(at, "msg-1", nonceOfBoth)));
    // Its source sends the old one again too, as a client does, and that is its own.
    again(a);
    own(a, one!);
    if (works) b.hear(b.send(three!, "/forkex/settle", b.settling(at, "msg-1", nonceOfBoth)));
    if (ends === "sends its own and then the old one") own(b, three!, works ? [] : [`${at.epoch}#${at.seq}`]);
    again(b);
    if (ends === "sends it again and then its own") own(b, three!, works ? [] : [`${at.epoch}#${at.seq}`]);
    const count = withEpoch ? 2 : 1, reports = await world.reports();
    for (const report of reports) {
      if (ends === "sends the old close again" || !works) assertUnverified(report);
      else assertVerified(report, count);
      assert.equal(report.count, count, brief(report));
    }
  });
}

// Z2. A second answer after one that both had

for (const [where, [one, two, three]] of places) for (const [what, given] of [["the shared answer and then another", ["msg-1", "msg-2"]], ["another and then the shared one", ["msg-2", "msg-1"]]] as const) {
  test(`Z2, Q11: on ${where} a fork that settles with ${what} under one nonce lived twice`, async () => {
    for (const ownerFirst of [true, false]) {
      const world = await Two.of(...new Set([one!, two!, three!])), { a } = world, at = a.claim(one!), b = world.fork(), id = nonce(), owner = (): void => {
        a.settle(one!, at, "msg-1");
        a.close(one!);
      };
      if (ownerFirst) owner();
      for (const [place, answer] of given.entries()) b.hear(b.send([two!, three!][place]!, "/forkex/settle", b.settling(at, answer, id, place + 1)));
      if (!ownerFirst) owner();
      b.close(two!);
      for (const report of await world.reports()) {
        assertUnverified(report);
        assert.ok(kinds(report).includes("twice"), brief(report));
        assert.deepEqual([report.count, answers(report)], [2, ["msg-1", "msg-2"]], brief(report));
      }
    }
  });
}
for (const [where, [one, two, three]] of places) {
  test(`Z2: on ${where} the shared answer sent again, and one other answer that is sent again, are no second life`, async () => {
    for (const answer of ["msg-1", "msg-2"]) {
      const world = await Two.of(...new Set([one!, two!, three!])), { a } = world, at = a.claim(one!), b = world.fork(), id = nonce();
      a.settle(one!, at, "msg-1");
      a.close(one!);
      for (const [place, worker] of [two!, three!].entries()) b.hear(b.send(worker, "/forkex/settle", b.settling(at, answer, id, place + 1)));
      b.close(three!);
      for (const report of await world.reports()) assertVerified(report, answer === "msg-1" ? 1 : 2);
    }
  });
}

// Z4 and Z5. Entries that no client sends

test("Z4: a settlement with an epoch in `current` that nobody knows leaves a report in every order, which names the entry", async () => {
  for (const seen of [true, false]) {
    const world = await Two.of("one", "two"), { a, cluster } = world, at = a.claim("one"), b = world.fork();
    b.send("two", "/forkex/settle", { ...b.settling(at, "msg-b"), current: "unknown", ...(seen ? {} : { seen: {} }) });
    a.settle("one", at, "msg-a");
    a.close("one");
    const reports = await inEveryOrder(cluster), journal = cluster.at("two").journal.slice(0, 8);
    for (const report of reports) {
      assertUnverified(report);
      assert.ok(report.problems.some(({ detail }) => /\bentry 1\b/.test(detail) && detail.includes(journal)), `nothing names the entry: ${brief(report)}`);
    }
    oneReport(reports);
  }
});
test("Z4: with the epoch it knows, whatever it has seen, it is no problem", async () => {
  const world = await Two.of("one", "two"), { a, cluster } = world, at = a.claim("one"), b = world.fork();
  b.hear(b.send("two", "/forkex/settle", b.settling(at, "msg-b")));
  a.settle("one", at, "msg-a");
  a.close("one");
  b.close("two");
  for (const report of await inEveryOrder(cluster)) assertVerified(report, 2);
});

const madeUp: Record<string, (at: At, answer: string) => string> = {
  "of the operation, a space and the answer": ({ epoch, seq }, answer) => `${epoch}#${seq} ${answer}`,
  "of the operation": ({ epoch, seq }) => `${epoch}#${seq}`,
};
for (const [where, [one, two, three]] of places) for (const [what, make] of Object.entries(madeUp)) for (const claimsFirst of [true, false]) {
  test(`Z5: on ${where} a fork's claim that has the nonce ${what} is a call of its own, claimed ${claimsFirst ? "before" : "after"} it settles`, async () => {
    const world = await Two.of(...new Set([one!, two!, three!])), { a } = world, at = a.claim(one!), b = world.fork(), id = nonce(), name = make(at, "msg-b");
    let own: At | undefined;
    const claim = (): void => { assert.doesNotThrow(() => { own = b.claim(two!, name); }); }, settle = (): void => { assert.doesNotThrow(() => b.hear(b.send(three!, "/forkex/settle", b.settling(at, "msg-b", id)))); };
    if (claimsFirst) claim();
    settle();
    if (!claimsFirst) claim();
    b.settle(two!, own!, "msg-of-its-own");
    a.settle(one!, at, "msg-a");
    a.close(one!);
    b.close(two!);
    for (const report of await world.reports()) {
      assertVerified(report, 3);
      assert.deepEqual(answers(report), ["msg-a", "msg-b", "msg-of-its-own"]);
    }
  });
}

test("Z5: a claim with the nonce of the same machine's settlement ends in no error of the database, and in one report", async () => {
  for (const [, [one, two, three]] of places) for (const claimsFirst of [true, false]) {
    const world = await Two.of(...new Set([one!, two!, three!])), { a } = world, at = a.claim(one!), b = world.fork();
    const acts = [(): void => { b.claim(two!, "one-nonce-for-two"); }, (): void => { b.hear(b.send(three!, "/forkex/settle", b.settling(at, "msg-b", "one-nonce-for-two"))); }];
    for (const act of claimsFirst ? acts : acts.toReversed()) assert.doesNotThrow(act);
    a.settle(one!, at, "msg-a");
    a.close(one!);
    oneReport(await world.reports());
  }
});

/** What a collector may be handed over for this run, whatever wrote it. Each is an entry between two good ones. */
const odd: Record<string, (good: Record<string, unknown>) => { path?: string; body: string }> = {
  "no JSON": () => ({ body: "{" }), nothing: () => ({ body: "" }), null: () => ({ body: "null" }), "a list": () => ({ body: "[]" }), "a number": () => ({ body: "7" }),
  "no fields but the run": () => ({ body: '{"run":"r"}' }),
  "an unknown path": (good) => ({ path: "/forkex/other", body: JSON.stringify(good) }),
  "the body of another path": (good) => ({ path: "/forkex/present", body: JSON.stringify(good) }),
  "numbers for text": (good) => ({ body: JSON.stringify({ ...good, epoch: 5, nonce: 7 }) }),
  "text for numbers": (good) => ({ body: JSON.stringify({ ...good, seq: "1", last: "x" }) }),
  "an operation that isn't there": (good) => ({ body: JSON.stringify({ ...good, seq: 99 }) }),
  "an epoch that isn't there": (good) => ({ body: JSON.stringify({ ...good, epoch: "r/a/none" }) }),
  "names of an object's own": (good) => ({ body: `{"__proto__":{"run":"x"},${JSON.stringify({ ...good, current: "__proto__", nonce: "constructor" }).slice(1)}` }),
  "half of a letter": (good) => ({ body: JSON.stringify({ ...good, response: "\ud800", nonce: "\u0000" }) }),
};
for (const [what, make] of Object.entries(odd)) {
  test(`Z4: with ${what} in an entry there is still a report, the same in every order, and other runs are as they were`, async () => {
    const world = await Two.of("one", "two"), { a, cluster } = world, at = a.claim("one"), b = world.fork(), other = new Memory(cluster, "c", "beside");
    b.hear(b.send("two", "/forkex/settle", b.settling(at, "msg-b")));
    b.close("two");
    a.settle("one", at, "msg-a");
    a.close("one");
    cluster.expect("beside", ["c", null]);
    other.call("two");
    other.close("two");
    const all = cluster.all(), [first] = all.filter(({ from: { worker }, entry: { n } }) => worker === "two" && n === 1), { path = first!.entry.path, body } = make(JSON.parse(first!.entry.body) as Record<string, unknown>), changed: Entry = { ...first!.entry, path, body };
    const reports: Reported[] = [];
    // The odd one before everything, in its place, and after everything, by the clock of its worker.
    for (const by of [-60_000, 0, 60_000]) {
      const collector = cluster.another();
      try {
        for (const { from, entry } of all) {
          const put = entry === first!.entry ? changed : entry;
          // It may refuse what no worker writes. Then the entry is missing, and that is enough.
          try { collector.take(from, [from.worker === "two" ? { ...put, at: put.at + by } : put], cluster.time.now + 200_000); } catch (error) { if (entry !== first!.entry) throw error; }
        }
        assert.doesNotThrow(() => reports.push(collector.report("r")), what);
        // An answer may be any text, so that entry is as good as another.
        if (what !== "half of a letter") assertUnverified(reports.at(-1)!, what);
        let beside: Reported | undefined;
        assert.doesNotThrow(() => { beside = collector.report("beside"); }, "the other run");
        if (beside!.verdict === "VERIFIED") assert.equal(beside!.count, 1);
      } finally { collector.close(); }
    }
    oneReport(reports);
  });
}

// The first copy is as a client sends it. The second goes to another worker, and one thing in it is not as in the first.
for (const [path, what] of [["claim", "a claim"], ["settle", "a settlement"], ["present", "a close"]] as const) {
  test(`C4: a second copy of ${what} that differs from the first has one report in every order`, async () => {
    const wrong: string[] = [];
    for (const { what: how, change } of oddities.filter((one) => one.path === `/forkex/${path}`)) {
      const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a"), id = nonce();
      cluster.expect("r", ["a", null]);
      const twice = (body: object, about: Parameters<typeof change>[1]): void => {
        const copy = { ...body, attempt: 2 };
        a.send("two", `/forkex/${path}`, body);
        // What a worker refuses is no matter of the report.
        try { a.hear(a.send("three", `/forkex/${path}`, { ...copy, ...change(copy, about) })); } catch (error) { if (/constraint/i.test(String(error))) wrong.push(`${how}: ${String(error)}`); }
      };
      if (path === "claim") twice(a.claiming(id), { id: "unknown#1", epoch: "unknown", answer: "msg-1" });
      else {
        const at = a.claim("one"), op = `${at.epoch}#${at.seq}`, about = { id: op, epoch: at.epoch, answer: "msg-1" };
        if (path === "settle") twice(a.settling(at, "msg-1", id), about);
        else {
          twice({ ...a.closing([op], id), closes: 1 }, about);
          a.hear(a.send("three", "/forkex/settle", { ...a.settling(at, "msg-1"), closes: 1 }));
        }
        a.send("one", "/forkex/present", { ...a.closing(), closes: path === "settle" ? 1 : 2 });
      }
      const found = new Set<string>();
      try { for (const report of await inEveryOrder(cluster)) found.add(brief(report)); } catch (error) { found.add(String(error)); }
      if (new Set([...found].map((text) => text.split(" ").slice(0, 2).join(" "))).size > 1 || [...found].some((text) => text.startsWith("Error"))) wrong.push(`${how}: ${[...found].map((text) => text.slice(0, 160)).join(" or ")}`);
    }
    assert.deepEqual(wrong, []);
  });
}
test("C4: one answer that three machines settle with is counted alike in every order, whatever letters it has", async () => {
  const wrong: string[] = [];
  for (const answer of ["msg-1", "\u0000", "\ud83d\ude00", "\ufffd", "\ud800"]) for (const apart of [false, true]) {
    const cluster = await Cluster.of("one", "two", "three"), a = new Memory(cluster, "a"), id = nonce();
    cluster.expect("r", ["a", null], ["b", "a"], ["c", "a"]);
    const at = a.claim("one"), all = [a, a.copy("b"), a.copy("c")];
    for (const [place, memory] of all.entries()) memory.send(["one", "two", "three"][place]!, "/forkex/settle", memory.settling(at, answer, apart ? nonce() : id));
    for (const memory of all) memory.close("one");
    const found = new Set((await inEveryOrder(cluster)).map(({ verdict, count }) => `${verdict} ${count}`));
    if (found.size > 1) wrong.push(`${JSON.stringify(answer)}, ${apart ? "a nonce for each" : "one nonce"}: ${[...found].join(" or ")}`);
  }
  assert.deepEqual(wrong, []);
});

for (const [where, [one, two]] of places) {
  test(`C1: on ${where} two answers that differ only in letters that are hard to keep are two`, async () => {
    const wrong: string[] = [];
    for (const [first, second] of [["msg-1", "msg-2"], ["msg\u0000-1", "msg\u0000-2"], ["msg", "msg\u0000"], ["\ud800", "\ud801"], ["\ud800", "\ufffd"], ["\u00e9", "e\u0301"], ["msg", "msg "], ["a", "a\u0000b"]] as const) {
      const world = await Two.of(...new Set([one!, two!])), { a } = world, at = a.claim(one!), b = world.fork();
      a.settle(one!, at, first);
      b.hear(b.send(two!, "/forkex/settle", b.settling(at, second)));
      a.close(one!);
      b.close(two!);
      const bad = (await world.reports()).filter(({ verdict, count }) => verdict === "VERIFIED" && count !== 2);
      if (bad.length > 0) wrong.push(`${JSON.stringify([first, second])}: ${brief(bad[0]!)}`);
    }
    assert.deepEqual(wrong, []);
  });
}

/** What the version before this one had in its file: a call of a, and an answer of its own that its fork b gave to it. */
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
INSERT INTO epochs VALUES ('r/0dbb26914999a7a9ba815b98', 'r', 'a', NULL, NULL, 'nonce-of-the-first-claim', 1800000000000, 0), ('r/381479723781ca4152af81d9', 'r', 'b', 'r/0dbb26914999a7a9ba815b98', 1, NULL, 1800000000000, 0);
INSERT INTO operations VALUES ('r/0dbb26914999a7a9ba815b98', 1, 'nonce-of-the-first-claim', 'chat', 'h', 'ok', 'msg-1', 'nonce-of-a', NULL), ('r/381479723781ca4152af81d9', 1, 'nonce-of-b', 'chat', 'h', 'ok', 'msg-2', 'nonce-of-b', 'r/0dbb26914999a7a9ba815b98#1');
INSERT INTO held VALUES ('r', 'b', 'r/0dbb26914999a7a9ba815b98#1', 1, 'msg-2');
INSERT INTO expected VALUES ('r', 'a', NULL, NULL, NULL, NULL), ('r', 'b', 'a', 1800000000000, NULL, NULL);
PRAGMA user_version = 7;`;
test("Z5: a file of the version before goes on: what a fork answered is known when it comes again, and is no nonce of a claim", async () => {
  const Station = await loadStation(), file = join(scratch, "earlier.sqlite"), db = new DatabaseSync(file), epoch = "r/0dbb26914999a7a9ba815b98", its = "r/381479723781ca4152af81d9";
  db.exec(earlier);
  db.close();
  for (const time of [1, 2]) {
    const station = new Station(file, { worker: "one" }), tell = (machine: string, path: string, body: object): any => station.tell(machine, `/forkex/${path}`, JSON.stringify({ run: "r", ...body }));
    tell("b", "settle", { epoch, seq: 1, current: epoch, last: 1, nonce: "nonce-of-b", outcome: "ok", response: "msg-2" });
    assert.equal(station.report("r").count, time === 1 ? 2 : 3, brief(station.report("r")));
    if (time === 1) {
      const { granted } = tell("b", "claim", { epoch: its, last: 1, nonce: `${epoch}#1 msg-2`, name: "chat", input: "h", missed: 0, open: [] });
      assert.equal(granted.epoch, its);
      tell("b", "settle", { ...granted, current: its, last: granted.seq, nonce: "nonce-of-its-settlement", outcome: "ok", response: "msg-3" });
    } else {
      tell("a", "present", { epoch, last: 1, nonce: "a-closes", came: null, missed: 0, open: [] });
      tell("b", "present", { epoch: its, last: 2, nonce: "b-closes", came: { epoch, last: 1 }, missed: 0, open: [] });
      assertVerified(station.report("r"), 3);
    }
    station.close();
  }
});

// Z6. A refusal beside other answers

type Answer = Awaited<ReturnType<Outside["send"]>>;
/** The statuses that the settlement is answered with, in turn, over as many closes at once. A 200 is given if there are no more. */
async function settledWith(statuses: readonly number[], closes: number): Promise<{ sent: number; again: number }> {
  let sent = 0, refused = false, again = 0, seq = 0, drawn = 0;
  const answer = (status: number, body: object): Answer => ({ status, text: JSON.stringify(body) });
  const forkex = new Forkex({ url: "", run: "r", onProblem: () => {} }, {
    send: async (to) => {
      if (to.endsWith("/claim")) return answer(200, { granted: { epoch: "e", seq: ++seq } });
      if (to.endsWith("/present")) return answer(200, { epoch: "e" });
      const status = statuses[sent] ?? 200, place = ++sent;
      if (refused) again++;
      // Those that were sent at once are answered at once, each a little after the one before.
      for (let n = 0; n < place; n++) await tick();
      if (status >= 400 && status < 500) refused = true;
      return answer(status, status === 200 ? { settled: "recorded" } : { error: "no" });
    },
    random: () => `random-value-${++drawn}`,
    wait: async (_, idle) => { for (let n = 0; n < (idle ? 400 : 20); n++) await tick(); },
  });
  await forkex.operation("chat", async () => "msg-1", { responseId: (id) => id });
  for (const count of [closes, 1]) await Promise.all(Array.from({ length: count }, () => forkex.close()));
  return { sent, again };
}
for (const order of permutations([503, 400, 200])) {
  test(`Z6, Q7: three closes at once, answered ${order.join(", ")}: nothing sends the settlement after the refusal`, async () => {
    const { sent, again } = await settledWith([500, ...order], 3);
    assert.ok(sent >= 1 + order.indexOf(400) + 1, "control: it was refused");
    assert.equal(again, 0, `it was sent ${sent} times, and ${again} of them after the refusal`);
  });
}
test("Z6: four closes, of which two sleep when the others are answered, and a refusal that comes last", async () => {
  for (const order of [[503, 503, 400, 200], [503, 400, 200, 503], [400, 200, 503, 503]]) assert.equal((await settledWith([500, ...order], 4)).again, 0, order.join(", "));
});
test("Z6: without a refusal those that got no answer go on", async () => {
  const { sent, again } = await settledWith([500, 503, 503, 503], 3);
  assert.ok(sent > 4, `it was sent ${sent} times`);
  assert.equal(again, 0);
});

// Z7. How much a plain report lists

test("Z7, Q9: a worker's report of one machine with calls that never ended lists as many problems as its limit, and one line about the rest", { timeout: 60_000 }, async () => {
  const Station = await loadStation();
  for (const [limits, most, calls] of [[{ problems: 3 }, 3, 2], [{ problems: 3 }, 3, 5], [{}, 1_000, 1_001]] as const) for (const named of [true, false]) {
    const cluster = await Cluster.of("one"), station = new Station(":memory:", { worker: "one", now: () => cluster.time.now, limits });
    cluster.stations.set("one", station);
    const a = new Memory(cluster, "a");
    if (named) station.expect("r", [{ machine: "a", from: null }]);
    for (let n = 0; n < calls; n++) a.claim("one");
    const report = station.report("r"), listed = kinds(report).filter((kind) => kind !== "more").length, why = `${calls} calls, ${most} problems, ${named ? "" : "not "}declared`;
    assertUnverified(report, why);
    assert.equal(report.count, calls, why);
    // Beside the calls, it has not closed. Whether it was declared may be one more.
    if (calls + 1 > most) assert.deepEqual([listed, kinds(report).at(-1)], [most, "more"], why);
    else if (named) assert.deepEqual([listed, kinds(report).includes("more")], [calls + 1, false], why);
    station.close();
  }
});

// Z8. Workers that a collector knew before it was started again

const cli = join(import.meta.dirname, "../src/cli.ts");
const forkex = (url: string): Promise<{ status: number | null; out: string; err: string }> => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--no-warnings", cli, "workers", "--service", url], { env: { PATH: "", FORKEX_COLLECT_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (part) => (out += part));
  child.stderr.on("data", (part) => (err += part));
  child.on("close", (status) => resolve({ status, out, err }));
});
for (const restart of ["the server", "the server, and the file is opened again"]) for (const [what, entries] of [["that had nothing to tell", false], ["that had told a run", true]] as const) {
  test(`Z8, SW5: a worker ${what} is listed as silent after a restart of ${restart}`, async () => {
    const Collector = await loadCollector(), serveCollector = await loadServeCollector(), file = join(scratch, `known-${servers.length}.sqlite`), time = { now: 1_800_000_000_000 }, open = (): Collector => new Collector(file, { now: () => time.now });
    let collector = open(), url = await listen(serveCollector(collector, { token }));
    const cluster = await Cluster.of("told");
    new Memory(cluster, "a").call("told");
    const call = async (worker: string, journal: string, some: readonly Entry[] = []): Promise<void> => {
      const { status } = await fetch(`${url}/forkex/journal`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ journal, worker, entries: some, upto: time.now, last: some.length }) });
      assert.equal(status, 200);
    }, told = entries ? cluster.at("told").entries(0) : [];
    // The west worker was set up anew once, and only its newer journal counts.
    await call("west", "older-journal-of-west", told);
    time.now += 1_000;
    await call("west", "newer-journal-of-west", told);
    await call("east", "journal-of-east");
    assert.equal((await forkex(url)).status, 0, "control: before the restart");
    if (restart !== "the server") {
      collector.close();
      collector = open();
    }
    time.now += 1_000;
    url = await listen(serveCollector(collector, { token }));
    time.now += 11_000;
    await call("east", "journal-of-east");
    const { status, out } = await forkex(url), lines = out.trim().split("\n");
    assert.equal(status, 1, out);
    assert.deepEqual([lines.length, lines.filter((line) => /^east\b/.test(line)).length, lines.filter((line) => /^west\b/.test(line)).length], [2, 1, 1], out);
    assert.match(lines.find((line) => line.startsWith("west"))!, /1[1-3](\.\d)? s/, "it says for how long");
    assert.ok(!out.includes("older-jo"), out);
    // Once it calls again it is well.
    await call("west", "newer-journal-of-west");
    const well = await forkex(url);
    assert.equal(well.status, 0, well.out);
    assert.equal(well.out.trim().split("\n").length, 2, well.out);
    collector.close();
  });
}
