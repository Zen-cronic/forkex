// A run over several workers, where the other tests do not look: clients from before, how far a report reaches, and what is refused.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Collector } from "../src/core/collector.ts";
import { Ledger, TooMuch } from "../src/core/ledger.ts";
import { Station, type Entry } from "../src/core/station.ts";
import { mostHandedOver, serveCollector } from "../src/service/collect.ts";
import { handOver } from "../src/service/hand-over.ts";
import { tokenIn } from "../src/service/token.ts";
import { serve } from "../src/service/server.ts";
import { Run } from "../src/virtax.ts";
import { assertUnverified, assertVerified, brief, Cluster, kinds, Memory, type Reported } from "./workers.ts";

/** Made for this test, and of use nowhere. */
const token = "token-of-this-test-0123456789";
const servers: Server[] = [];
after(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** A client from before a run could have several workers: it says neither what it has seen nor how often it asked. */
class Before extends Memory {
  override send(worker: string, path: string, body: object): ReturnType<Memory["send"]> {
    const { seen: _seen, attempt: _attempt, granted: _granted, ...told } = body as Record<string, unknown>;
    return super.send(worker, path, told);
  }
}

test("a client from before, on one worker that hands over, is VERIFIED", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Before(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.call("one");
  memory.close("one");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
});

test("a client from before that leaves a worker and comes back is never VERIFIED, though the other worker tells nothing", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Before(cluster, "a");
  cluster.expect("r", ["a", null]);
  cluster.at("one").expect("r", [{ machine: "a", from: null }]);
  memory.call("one");
  memory.call("two");
  memory.call("one");
  memory.close("one");
  cluster.deliver("one");
  assertUnverified(cluster.report());
  assert.ok(kinds(cluster.report()).includes("gap"), brief(cluster.report()));
  assertUnverified(cluster.at("one").report("r"), "nor by the worker itself");
});

test("a client from before that comes back only to close is never VERIFIED either", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Before(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.call("two");
  memory.close("one");
  cluster.deliver("one");
  assertUnverified(cluster.report());
});

test("an entry that the ledger refuses leaves its run UNVERIFIED, with a report, and harms no other", async () => {
  const cluster = await Cluster.of("one"), good = new Memory(cluster, "good");
  cluster.expect("r", ["good", null]);
  good.call("one");
  good.close("one");
  cluster.deliverAll();
  // An epoch as it was named before a run could have several workers.
  const body = JSON.stringify({ run: "old", epoch: "old/0123456789abcdef01234567", last: 1, nonce: "a-claim-of-before", name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 });
  cluster.collector.take({ journal: "another-journal", worker: "two" }, [{ n: 1, at: cluster.time.now, machine: "m", path: "/forkex/claim", body }], cluster.time.now + 1e6);
  const report = cluster.report("old");
  assertUnverified(report);
  assert.ok(report.problems.some(({ detail }) => detail.includes("0123456789abcdef01234567")), brief(report));
  assertVerified(cluster.report(), 1);
});

// Up to when a report speaks

test("a report speaks up to the earliest moment that the workers of its run have told of", async () => {
  const cluster = await Cluster.of("one", "two", "three"), memory = new Memory(cluster, "a"), until = (): number | null | undefined => (cluster.report() as Reported & { until?: number | null }).until;
  cluster.expect("r", ["a", null]);
  assert.equal(until(), null, "nobody has told anything");
  memory.call("two");
  memory.call("one");
  memory.close("two");
  const end = cluster.time.now;
  cluster.deliver("one", { upto: end + 50_000 });
  assert.equal(until(), null, "the other worker is missing");
  cluster.deliver("two", { upto: null });
  assert.equal(until(), null, "it has not said up to when that is all");
  cluster.deliver("two", { upto: end + 20_000 });
  assert.equal(until(), end + 20_000);
  cluster.deliver("three", { upto: end + 5_000 });
  assert.equal(until(), end + 20_000, "a worker that the run never touched does not count");
  cluster.deliver("two", { upto: end + 90_000 });
  assert.equal(until(), end + 50_000);
  assertVerified(cluster.report(), 2);
});

test("a single worker's report has no such field", () => {
  const station = new Station(":memory:", { worker: "one" });
  assert.deepEqual(["until", "workers", "quiet"].filter((name) => name in station.report("r")), []);
  station.close();
});

const said = async (report: object): Promise<string> => {
  const url = await listen(createServer((_, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(report))));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "report", "r"], { env: { ...process.env, FORKEX_SERVICE: url, FORKEX_COLLECT_TOKEN: undefined } });
  let text = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { text += part; });
  await new Promise((resolve) => child.on("close", resolve));
  return text;
};
test("`forkex report` says in the line of the verdict up to when it speaks", async () => {
  const report = { run: "r", verdict: "VERIFIED", count: 4, operations: [], epochs: [], machines: [], carried: [], problems: [] };
  const [line] = (await said({ ...report, until: Date.UTC(2026, 11, 30, 12, 31, 5, 700), workers: [], quiet: [] })).split("\n");
  assert.equal(line, "VERIFIED: 4 operation(s), up to 12:31:05 UTC");
  for (const more of [{}, { until: null }]) assert.equal((await said({ ...report, ...more })).trim(), "VERIFIED: 4 operation(s)");
});

// What is refused, and with which status

const claim = (nonce: string, more: object = {}): string => JSON.stringify({ run: "r", epoch: null, last: 0, nonce, name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1, ...more });
const asMachine = async (kept: Ledger | Station): Promise<(path: string, body: string) => Promise<{ status: number; body: any }>> => {
  const url = await listen(serve(kept, { whoIs: async () => ({ id: "a" }), isHost: () => false }));
  return async (path, body) => {
    const answer = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    return { status: answer.status, body: await answer.json() };
  };
};
for (const [what, limits] of [["operations", { operations: 1 }], ["epochs", { epochs: 1 }], ["stored requests", { requests: 400 }]] as const) {
  test(`a claim that was counted is not answered with a 400 when it comes again with no more ${what} left`, async () => {
    for (const kept of [new Ledger(":memory:", Date.now, limits), new Station(":memory:", { worker: "one", limits })]) {
      const ask = await asMachine(kept), first = await ask("/forkex/claim", claim("counted"));
      assert.equal(first.status, 200, "control");
      for (let n = 0; n < 5; n++) await ask("/forkex/claim", claim(`beyond-${n}`, { first: `beyond-${n}` }));
      const again = await ask("/forkex/claim", claim("counted", { attempt: 2 }));
      assert.notEqual(again.status, 400, JSON.stringify(again.body));
      if (again.status === 200) assert.deepEqual(again.body.granted, first.body.granted);
      kept.close();
    }
  });
}

const spans = (name: string): string => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "00000000000000a1", name, startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] });
test("a service with a collector answers 413 to what it could never hand over, and keeps nothing of it", async () => {
  const collects = new Station(":memory:", { worker: "one", most: mostHandedOver }), alone = new Station(":memory:", { worker: "one" });
  // As JSON in JSON, each quote takes four characters.
  const large = spans('"'.repeat(7 * 1024 * 1024));
  assert.throws(() => collects.tell("a", "/v1/traces", large), TooMuch);
  const ask = await asMachine(collects);
  assert.equal((await ask("/v1/traces", large)).status, 413);
  assert.deepEqual([collects.entries(0), collects.deliveries(["a"])], [[], []]);
  assert.equal((await ask("/v1/traces", spans('"'.repeat(5 * 1024 * 1024)))).status, 200, "one that fits is taken");
  assert.equal((await ask("/forkex/claim", claim("later"))).body.at.n, 2);
  assert.deepEqual(alone.tell("a", "/v1/traces", large), {}, "without a collector it is taken as before");
  for (const station of [collects, alone]) station.close();
});

test("what a service took before it had a collector gets through all the same", { timeout: 60_000 }, async () => {
  const station = new Station(":memory:", { worker: "one" }), collector = new Collector(":memory:"), stop = new AbortController();
  station.tell("a", "/v1/traces", spans('"'.repeat(7 * 1024 * 1024)));
  station.tell("a", "/forkex/claim", claim("after-it"));
  const work = handOver(station, { url: await listen(serveCollector(collector, { token })), token, signal: stop.signal });
  while (collector.take({ journal: station.journal, worker: "one" }, []).through < 2) await new Promise((resolve) => setTimeout(resolve, 20));
  stop.abort();
  await work;
  assert.equal(collector.deliveries(["a"]).length, 1);
});

test("a compressed request that holds far more than any worker sends is refused", async () => {
  const collector = new Collector(":memory:"), url = await listen(serveCollector(collector, { token }));
  const answer = await fetch(`${url}/forkex/journal`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" }, body: gzipSync(" ".repeat(64 * 1024 * 1024)) });
  assert.equal(answer.status, 400);
});

test("a collector that lost its file does not believe `upto` for entries that only the earlier one had", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a"), { collector } = cluster;
  cluster.expect("r", ["a", null]);
  memory.call("two");
  const one = { journal: cluster.at("one").journal, worker: "one" };
  (collector as Collector).take(one, [], cluster.time.now + 1e6, 3);
  cluster.deliver("two");
  assert.deepEqual(cluster.report().quiet.map(({ worker }) => worker), ["one"], "it is still waited for");
});

test("one file is either a service's or a collector's", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { join } = await import("node:path"), { tmpdir } = await import("node:os");
  const directory = mkdtempSync(join(tmpdir(), "forkex-built-"));
  try {
    const [its, others] = [join(directory, "service.sqlite"), join(directory, "collector.sqlite")];
    new Station(its, { worker: "one" }).close();
    new Collector(others).close();
    assert.throws(() => new Collector(its), /file of its own/);
    assert.throws(() => new Station(others, { worker: "one" }), /file of its own/);
    new Station(its, { worker: "one" }).close();
    new Collector(others).close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a token that no header can carry is refused without being told", async () => {
  const wrong = "secret\nof-this-test", collector = new Collector(":memory:"), station = new Station(":memory:", { worker: "one" });
  const untold = (error: Error): boolean => !`${error.stack}`.includes("secret");
  assert.throws(() => serveCollector(collector, { token: wrong }), untold);
  assert.throws(() => new Run({} as never, { run: "r", collect: { url: "http://collector.invalid", token: wrong } }), untold);
  await assert.rejects(handOver(station, { url: "http://collector.invalid", token: wrong }), untold);
});

test("a token written where the name of its variable belongs is not told", () => {
  for (const wrong of ["5f0c1d2e3a4b5c6d", "af0c1d2e3a4b5c6d", "", undefined, 7]) {
    assert.throws(() => tokenIn({}, wrong), (error: Error) => /environment variable/.test(error.message) && (!wrong || !error.message.includes(String(wrong))));
  }
  assert.throws(() => tokenIn({}, "FORKEX_COLLECT_TOKEN"), /FORKEX_COLLECT_TOKEN/);
  assert.equal(tokenIn({ FORKEX_COLLECT_TOKEN: token }, "FORKEX_COLLECT_TOKEN"), token);
});

test("a run has the service or the collector, and traces that are forwarded do not carry the token", async () => {
  assert.throws(() => new Run({} as never, { run: "r", service: "http://service.invalid", collect: { url: "http://collector.invalid", token } }));
  const sent: { url: string; authorization: string | null }[] = [];
  const send = (async (input: string, init: RequestInit) => {
    sent.push({ url: input, authorization: new Headers(init.headers).get("authorization") });
    return new Response('{"resourceSpans":[]}');
  }) as typeof fetch;
  await new Run({} as never, { run: "r", collect: { url: "http://collector.invalid", token }, fetch: send }).forward("http://elsewhere.invalid");
  assert.deepEqual(sent.map(({ url, authorization }) => [new URL(url).host, authorization]), [["collector.invalid", `Bearer ${token}`], ["elsewhere.invalid", null]]);
});

test("a claim that got no answer on one worker and is asked for on another at the close is one operation, and no second life", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a"), stations = cluster.stations as unknown as Map<string, { entries(after: number): Entry[] }>;
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.send("one", "/forkex/claim", memory.claiming("lost", 1));
  memory.settle("two", memory.claim("two", "lost", 2), "msg-lost");
  memory.close("two");
  cluster.deliverAll();
  assertVerified(cluster.report(), 2);
  assert.deepEqual(stations.get("one")!.entries(0).map(({ granted }) => granted), [1, undefined, 2]);
});
