// A run over several workers, where the other tests do not look: clients from before, how far a report reaches, and what is refused.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Collector } from "../src/core/collector.ts";
import { Forkex } from "../src/client/index.ts";
import { Ledger, TooMuch } from "../src/core/ledger.ts";
import { memoryOf, undoneIn } from "../src/core/memory.ts";
import { Station, type Entry } from "../src/core/station.ts";
import { mostHandedOver, serveCollector } from "../src/service/collect.ts";
import { handOver } from "../src/service/hand-over.ts";
import { tokenIn } from "../src/service/token.ts";
import { serve, tell } from "../src/service/server.ts";
import { Run } from "../src/virtax.ts";
import { play } from "./play.ts";
import { Spread } from "./spread.ts";
import { answers, assertUnverified, assertVerified, brief, Cluster, kinds, Memory, type Reported } from "./workers.ts";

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

// More open operations than a request may name

/** A client that works against a real ledger, with all that it sends. */
function crowded(ledger: Ledger) {
  const sent: { path: string; body: any }[] = [], problems: unknown[] = [];
  let drawn = 0;
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => { problems.push(error); } }, {
    send: async (path, text) => {
      sent.push({ path, body: JSON.parse(text) });
      try {
        return { status: 200, text: JSON.stringify(tell(ledger, "a", path, text)) };
      } catch (error) {
        return { status: 400, text: JSON.stringify({ error: String(error) }) };
      }
    },
    random: () => `random-value-${++drawn}`,
    wait: (_, idle) => (idle ? new Promise(() => {}) : new Promise((resolve) => setImmediate(resolve))),
  });
  /** Has this many operations under way, and gives what ends them. */
  const hold = async (count: number): Promise<() => Promise<unknown>> => {
    let end = (): void => {}, started = 0;
    const gate = new Promise<void>((resolve) => { end = resolve; });
    const all = Array.from({ length: count }, (_, n) => forkex.operation("chat", async () => { started++; await gate; return `msg-${n}`; }, { responseId: (id) => id }));
    while (started < count) await new Promise((resolve) => setImmediate(resolve));
    return () => { end(); return Promise.all(all); };
  };
  return { forkex, sent, problems, hold, of: (path: string): any[] => sent.filter((one) => one.path.endsWith(path)).map(({ body }) => body) };
}
const most = 10_000;
test("one open operation more than a request may name stays counted, though all have ended by the close", { timeout: 120_000 }, async () => {
  const ledger = new Ledger(":memory:"), { forkex, problems, hold, of } = crowded(ledger);
  ledger.expect("r", [{ machine: "a", from: null }]);
  await (await hold(most + 1))();
  await forkex.close();
  const { verdict, count, problems: listed } = ledger.report("r");
  assert.deepEqual([verdict, count, problems.length], ["UNVERIFIED", most + 1, 0]);
  assert.deepEqual(listed.map(({ kind }) => kind), ["missed"]);
  assert.match(listed[0]!.detail, /^1 operation\(s\)/);
  assert.ok(of("/settle").length === most + 1 && of("/settle").every((body) => !("open" in body)), "a settlement has no list");
});

test("a claim and a close that cannot name every open operation are taken, and count the highest overflow there was", { timeout: 120_000 }, async () => {
  const ledger = new Ledger(":memory:"), { forkex, problems, hold, of } = crowded(ledger);
  const end = await hold(most + 3), one = await hold(1);
  assert.deepEqual([of("/claim").at(-1).open.length, of("/claim").at(-1).missed], [most, 3]);
  await one();
  await end();
  await forkex.operation("chat", async () => "msg-later", { responseId: (id) => id });
  await forkex.close();
  assert.deepEqual(problems, [], "nothing was refused");
  assert.deepEqual([of("/claim").at(-1).missed, of("/present").at(-1).missed, of("/present").at(-1).open], [4, 4, []]);
});

test("exactly as many as a request may name are no overflow", { timeout: 120_000 }, async () => {
  const ledger = new Ledger(":memory:"), { forkex, hold } = crowded(ledger);
  ledger.expect("r", [{ machine: "a", from: null }]);
  await (await hold(most))();
  await forkex.close();
  assert.deepEqual([ledger.report("r").verdict, ledger.report("r").count], ["VERIFIED", most]);
});

// One claim with two numbers, and two claims with one

for (const seed of [2051, 2987, 3265, 4159, 4464]) {
  test(`history ${seed}: a copy that holds a call under a number its source does not go on with is no gap, and the lists of calls are right`, async () => {
    const { problems, mistakes, run, verified } = await play(seed, false, memoryOf, undoneIn, (random) => new Spread(random, false, { Station: Station as never, Collector }, {}));
    assert.deepEqual([verified, problems, mistakes, run.mistakes], [true, [], [], []]);
  });
}

/**
 * A machine asks for `one` on the first worker, which gives it number 1. The answer is in a copy's memory alone. The machine
 * moves, is given 1 for another call, `two`, and 2 for `one`.
 */
async function clash(): Promise<{ cluster: Cluster; source: Memory; copy: Memory }> {
  const cluster = await Cluster.of("one", "two"), source = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  const first = { first: "claim-one" };
  const heard = source.send("one", "/forkex/claim", { ...source.claiming("claim-one", 1), ...first });
  const copy = source.copy("b");
  copy.hear(heard);
  cluster.expect("r", ["b", "a"]);
  source.hear(source.send("two", "/forkex/claim", { ...source.claiming("claim-two", 1), ...first }));
  source.hear(source.send("two", "/forkex/claim", source.claiming("claim-one", 2)));
  return { cluster, source, copy };
}
const settling = (memory: Memory, worker: string, seq: number, claim: string, response: string): void => {
  memory.hear(memory.send(worker, "/forkex/settle", { ...memory.settling({ epoch: memory.epoch!, seq }, response), claim }));
};
test("a copy's answer goes to the call it was given for, though its source has another call of that number", async () => {
  const { cluster, source, copy } = await clash();
  settling(copy, "one", 1, "claim-one", "one, by the copy");
  settling(source, "two", 1, "claim-two", "two");
  settling(source, "two", 2, "claim-one", "one");
  source.close("two");
  copy.close("one");
  cluster.deliverAll();
  const report = cluster.report();
  assertVerified(report, 3);
  assert.deepEqual(answers(report), ["one", "one, by the copy", "two"]);
  const remembers = (machine: string): unknown => {
    const said = memoryOf(report as never, machine);
    return said.sure ? said.remembered.map(({ response }) => response).sort() : said.why;
  };
  assert.deepEqual([remembers("a"), remembers("b")], [["one", "two"], ["one, by the copy"]]);
});

test("a machine that settles a claim under a number it was not given last lived twice", async () => {
  const { cluster, source } = await clash();
  settling(source, "two", 1, "claim-one", "one, by another life");
  settling(source, "two", 2, "claim-one", "one");
  source.close("two");
  cluster.deliverAll();
  const report = cluster.report();
  assertUnverified(report);
  assert.ok(kinds(report).includes("twice"), brief(report));
});

// scripts/deploy, on a folder, with stand-ins for whatever builds, serves or installs

test("a deployment keeps the collector's address, the worker's name and the token's secret in Forkex's block, and nothing else of it", () => {
  const top = mkdtempSync(join(tmpdir(), "forkex-deploy-collect-"));
  try {
    const root = join(import.meta.dirname, ".."), [bin, folder, home, copy] = ["bin", "cluster", "home", "forkex"].map((name) => join(top, name)) as [string, string, string, string];
    for (const each of [bin, folder, home, copy]) mkdirSync(each);
    cpSync(join(root, "scripts"), join(copy, "scripts"), { recursive: true });
    for (const name of ["src", "node_modules", "package.json"]) symlinkSync(join(root, name), join(copy, name));
    const file = join(folder, "cluster.toml"), standIn = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    standIn(join(bin, "npm"), `mkdir -p dist; echo "// built" >dist/service.mjs`);
    standIn(join(bin, "crane"), "exit 0");
    standIn(join(bin, "sudo"), "exit 1");
    standIn(join(bin, "node"), `exec '${process.execPath}' "$@"`);
    standIn(join(bin, "curl"), String.raw`case "$*" in */v2/) ;; */healthz) sed -n 's/^config = .*version = "\([0-9a-f]*\)".*/\1/p' "$FILE" ;; *) exit 1 ;; esac`);
    standIn(join(folder, "virtax-install"), "exit 0");
    const extra = `variables = { FORKEX_COLLECT_TOKEN = { store = "sto_1", name = "the \\"token\\" ü" } }\n`;
    writeFileSync(file, `[cluster]\nat = "192.0.2.10"\n# forkex begin\n[[cluster.host_services]]\nname = "forkex"\nat = "10.64.255.201"\nimage = "old"\nconfig = { port = 1, version = "0123456789ab", other = 1, worker = "w", collect = { url = "http://10.0.0.10:7411", token = "FORKEX_COLLECT_TOKEN" } }\n${extra}# forkex end\n`);
    for (const time of ["first", "second"]) {
      const { status, stderr } = spawnSync("bash", [join(copy, "scripts/deploy"), folder], { encoding: "utf8", timeout: 30_000, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: top, FILE: file } });
      assert.equal(status, 0, `${time}: ${stderr}`);
      const now = readFileSync(file, "utf8");
      assert.match(now, /^config = \{ port = 4318, database = "[^"]+", version = "[0-9a-f]{12}", collect = \{ "url" = "http:\/\/10\.0\.0\.10:7411", "token" = "FORKEX_COLLECT_TOKEN" \}, worker = "w" \}$/m);
      assert.ok(now.includes(`variables = { "FORKEX_COLLECT_TOKEN" = { "store" = "sto_1", "name" = "the \\"token\\" ü" } }\n`), now);
      assert.ok(!now.includes("other"));
    }
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
