// C1, C3, C9 and I1 to I4, with W4, W6 and W7 as far as processes and requests go: the collector over HTTP, what a worker
// hands over to it, and both started as programs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import type { OciMachine } from "virtax";
import type { Report } from "../src/core/ledger.ts";
import { Run } from "../src/virtax.ts";
import { assertUnverified, assertVerified, brief, Cluster, kinds, loadHandOver, loadServeCollector, Memory, type Collector, type Entry, type Reported, type Station } from "./workers.ts";

/** Made for this test, and of use nowhere. */
const token = "token-of-this-test-0123456789";
const scratch = mkdtempSync(join(tmpdir(), "forkex-collect-"));
const servers: Server[] = [], children: ChildProcess[] = [], standIns: grpc.Server[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  for (const standIn of standIns) standIn.forceShutdown();
  rmSync(scratch, { recursive: true, force: true });
});
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const soon = async <T>(what: string, work: Promise<T>, ms = 10_000): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
};
/** All that is written to the terminal meanwhile. */
async function overheard(work: () => Promise<void>): Promise<string> {
  let text = "";
  const real = [process.stdout.write, process.stderr.write] as const;
  const listenIn = (which: 0 | 1) => function (this: unknown, ...args: unknown[]): boolean { text += String(args[0]); return (real[which] as (...all: unknown[]) => boolean).apply(this, args); };
  [process.stdout.write, process.stderr.write] = [listenIn(0) as typeof process.stdout.write, listenIn(1) as typeof process.stderr.write];
  try {
    await work();
  } finally {
    [process.stdout.write, process.stderr.write] = real;
  }
  return text;
}

type Said = { status: number; text: string };
type Ask = (path: string, body?: unknown, headers?: Record<string, string>) => Promise<Said>;
const asking = (url: string): Ask => async (path, body, headers = { authorization: `Bearer ${token}` }) => {
  const answer = await fetch(url + path, { method: body === undefined ? "GET" : "POST", headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return { status: answer.status, text: await answer.text() };
};
const serving = async (collector: Collector): Promise<{ url: string; ask: Ask }> => {
  const url = await listen((await loadServeCollector())(collector, { token }));
  return { url, ask: asking(url) };
};
const span = (spanId: string, name = `call ${spanId}`): object => ({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId, name, startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] });
/** A machine that did two calls on two workers a while ago, and a span on each. Nothing of it was handed over yet. */
async function ran(): Promise<{ cluster: Cluster; memory: Memory }> {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.time.now = Date.now() - 1_000_000;
  for (const [index, worker] of ["one", "two"].entries()) {
    memory.call(worker);
    cluster.tell(worker, "a", "/v1/traces", JSON.stringify(span(`000000000000000${index + 1}`)));
  }
  memory.close("two");
  return { cluster, memory };
}
const bundle = (cluster: Cluster, name: string): { journal: string; worker: string; entries: Entry[]; upto: number } => ({ journal: cluster.at(name).journal, worker: name, entries: cluster.at(name).entries(0), upto: cluster.upto(name) });

// C1

const routes: [path: string, body?: unknown][] = [
  ["/forkex/expect?run=r", [{ machine: "a", from: null }]], ["/forkex/forking?run=r", { id: "fork-1", source: "a", count: 1 }],
  ["/forkex/report?run=r"], ["/forkex/deliveries?run=r"], ["/forkex/traces?run=r"],
];
for (const [what, headers] of Object.entries<Record<string, string>>({
  "no token": {},
  "an empty header": { authorization: "" },
  "no token after Bearer": { authorization: "Bearer" },
  "an empty token": { authorization: "Bearer " },
  "a wrong token of the same length": { authorization: `Bearer ${token.slice(0, -1)}X` },
  "a shorter one": { authorization: `Bearer ${token.slice(0, -1)}` },
  "a longer one": { authorization: `Bearer ${token}0` },
  "a much longer one": { authorization: `Bearer ${token.repeat(100)}` },
  "one with other characters": { authorization: `Bearer ${"\u00e9".repeat(token.length)}` },
  "the token without Bearer": { authorization: token },
  "the token under another scheme": { authorization: `Basic ${Buffer.from(`x:${token}`).toString("base64")}` },
  "the token in another header": { "x-token": token },
})) {
  test(`C1: ${what} is a 401 on every route, and nothing is kept`, async () => {
    const { cluster } = await ran(), { ask } = await serving(cluster.collector), sent = bundle(cluster, "one");
    for (const [path, body] of [["/forkex/journal", sent] as const, ...routes, ["/forkex/journal", "{"] as const]) {
      const { status, text } = await ask(path, body, headers);
      assert.equal(status, 401, path);
      assert.ok(!text.includes(token), `the answer to ${path} tells the token`);
    }
    assert.equal((await ask(`/forkex/report?run=r&token=${token}&access_token=${token}`, undefined, headers)).status, 401, "nor does the address carry one");
    assert.deepEqual(JSON.parse((await ask("/forkex/journal", { ...sent, entries: [] })).text), { through: 0 });
    const report = JSON.parse((await ask("/forkex/report?run=r")).text) as Reported;
    assert.deepEqual([report.count, report.machines, kinds(report).includes("undeclared")], [0, [], true]);
  });
}

test("C3: the collector says that it is up, and what time it is, without a token", async () => {
  const cluster = await Cluster.of(), { ask } = await serving(cluster.collector);
  for (const headers of [{}, { authorization: `Bearer ${token.slice(0, -1)}X` }]) {
    const { status, text } = await ask("/healthz", undefined, headers as Record<string, string>);
    assert.equal(status, 200);
    assert.equal(typeof (JSON.parse(text) as { now: unknown }).now, "number");
    assert.ok(!text.includes(token));
  }
});

test("C1: the token never appears in an answer, an error or a log, whatever is asked", async () => {
  const { cluster } = await ran(), sent = bundle(cluster, "one");
  let answers = "";
  const heard = await overheard(async () => {
    const { ask } = await serving(cluster.collector);
    for (const [path, body] of [
      ["/forkex/journal", sent], ["/forkex/journal", { ...sent, entries: [{ ...sent.entries[0]!, machine: "z" }] }], ["/forkex/journal", "{"], ["/forkex/journal", null], ["/forkex/journal", { ...sent, entries: "x" }],
      ...routes, ["/forkex/expect?run=r", "{"], ["/forkex/expect?run=r", [{ machine: "a", from: "b", at: 1 }]], ["/forkex/report"], ["/no-such-route"], ["/healthz"], ["/forkex/claim", {}],
    ] as [string, unknown?][]) {
      const { status, text } = await ask(path, body);
      assert.ok(status < 500, `${path} answered ${status}`);
      answers += text;
    }
  });
  assert.ok(!answers.includes(token) && !heard.includes(token));
});

test("C1 (derived): a collector is not served with an empty token", async () => {
  const serveCollector = await loadServeCollector(), cluster = await Cluster.of();
  let server: Server | undefined;
  try {
    server = serveCollector(cluster.collector, { token: "" });
  } catch {
    return;
  }
  const ask = asking(await listen(server));
  for (const headers of [{}, { authorization: "Bearer " }, { authorization: "Bearer" }]) assert.equal((await ask("/forkex/report?run=r", undefined, headers as Record<string, string>)).status, 401);
});

// The journal's route, and C3

test("C1, C2: the journal's route takes entries, says how far it has all of them, and takes none for `still here`", async () => {
  const { cluster } = await ran(), { ask } = await serving(cluster.collector), { entries, ...origin } = bundle(cluster, "one");
  const post = async (some: Entry[]): Promise<unknown> => {
    const { status, text } = await ask("/forkex/journal", { ...origin, entries: some });
    assert.equal(status, 200, text);
    return JSON.parse(text);
  };
  assert.deepEqual(await post([]), { through: 0 });
  assert.deepEqual(await post(entries.slice(0, 2)), { through: 2 });
  assert.deepEqual(await post(entries.slice(0, 2)), { through: 2 });
  assert.deepEqual(await post(entries), { through: entries.length });
  assert.deepEqual(await post([]), { through: entries.length });
  const changed = await ask("/forkex/journal", { ...origin, entries: [{ ...entries[0]!, machine: "z" }] });
  assert.ok(changed.status >= 400 && changed.status < 500, `other content was answered ${changed.status}`);
});

test("C12: the journal's route takes `upto`, with entries and without", async () => {
  const { cluster } = await ran(), { ask } = await serving(cluster.collector), one = bundle(cluster, "one"), two = bundle(cluster, "two");
  cluster.expect("r", ["a", null]);
  const post = async (body: object): Promise<string[]> => {
    const { status, text } = await ask("/forkex/journal", body);
    assert.equal(status, 200, text);
    return kinds(cluster.report());
  };
  await post(one);
  assert.deepEqual(await post({ ...two, upto: undefined }), ["unheard"]);
  assert.deepEqual(await post({ ...two, entries: [], upto: two.entries.at(-1)!.at }), ["unheard"], "that is too soon after its last entry");
  assert.deepEqual(await post({ ...two, entries: [] }), []);
  assertVerified(cluster.report(), 2);
});

/** One entry whose request is this many bytes long. */
const sized = (cluster: Cluster, bytes: number): string => {
  const { entries: [first], ...origin } = bundle(cluster, "one"), body = (filler: number): string => JSON.stringify({ ...origin, entries: [{ ...first, path: "/v1/traces", body: JSON.stringify(span("0000000000000001", "s".repeat(filler))) }] });
  return body(bytes - body(0).length);
};
test("C3: a body of 24 MiB is taken, and a larger one is refused with nothing kept", { timeout: 60_000 }, async () => {
  const { cluster } = await ran(), limit = 24 * 1024 * 1024;
  for (const [bytes, taken] of [[limit, 1], [limit + 1, 0], [limit * 2, 0]] as const) {
    const collector = cluster.another(), { ask } = await serving(collector), text = sized(cluster, bytes);
    assert.equal(Buffer.byteLength(text), bytes, "control");
    // It may refuse a large one before it has read all of it.
    const status = await ask("/forkex/journal", text).then((said) => said.status, () => 0);
    assert.ok(taken ? status === 200 : status === 0 || (status >= 400 && status < 500), `${bytes} bytes were answered ${status}`);
    assert.deepEqual(collector.take({ journal: cluster.at("one").journal, worker: "one" }, []), { through: taken });
  }
});

test("C2 (derived): what is no part of a journal is a 400, and nothing is kept", async () => {
  const { cluster } = await ran(), { ask } = await serving(cluster.collector), sent = bundle(cluster, "one"), [first] = sent.entries as [Entry];
  for (const [what, body] of Object.entries<unknown>({
    "no JSON": "{", "null": null, "a list": [], "no journal": { ...sent, journal: undefined }, "an empty journal": { ...sent, journal: "" }, "a journal that is a number": { ...sent, journal: 7 },
    "no worker": { ...sent, worker: undefined }, "no entries": { ...sent, entries: undefined }, "entries that are text": { ...sent, entries: "x" }, "an entry that is null": { ...sent, entries: [null] },
    "a number of 0": { ...sent, entries: [{ ...first, n: 0 }] }, "a number that is text": { ...sent, entries: [{ ...first, n: "1" }] }, "no machine": { ...sent, entries: [{ ...first, machine: undefined }] },
    "no time": { ...sent, entries: [{ ...first, at: undefined }] }, "a path of the host": { ...sent, entries: [{ ...first, path: "/forkex/expect" }] }, "a body that is an object": { ...sent, entries: [{ ...first, body: {} }] },
    "an `upto` that is text": { ...sent, upto: "1900000000000" }, "an `upto` below nothing": { ...sent, upto: -1 }, "an `upto` too large to be one": JSON.stringify(sent).replace(/"upto":\d+/, '"upto":1e400'),
  })) assert.equal((await ask("/forkex/journal", body)).status, 400, what);
  assert.deepEqual(JSON.parse((await ask("/forkex/journal", { ...sent, entries: [] })).text), { through: 0 });
});

test("C3: with the token, the collector answers the host's routes from anywhere", async () => {
  const { cluster } = await ran(), { ask } = await serving(cluster.collector);
  const read = async <Body>(path: string, body?: unknown): Promise<Body> => {
    const { status, text } = await ask(path, body);
    assert.equal(status, 200, `${path}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as Body;
  };
  assert.deepEqual(await read("/forkex/expect?run=r", [{ machine: "a", from: null }]), { expected: ["a"] });
  for (const name of ["one", "two"]) await read("/forkex/journal", bundle(cluster, name));
  const report = await read<Reported>("/forkex/report?run=r");
  assertVerified(report, 2);
  assert.deepEqual(report, cluster.collector.report("r"));
  assert.deepEqual((await read<{ machine: string }[]>("/forkex/deliveries?run=r")).map(({ machine }) => machine), ["a", "a"], "from both workers");
  const traces = JSON.stringify(await read("/forkex/traces?run=r"));
  for (const id of ["0000000000000001", "0000000000000002"]) assert.ok(traces.includes(id), id);
  assert.deepEqual(await read("/forkex/forking?run=r", { id: "fork-1", source: "a", count: 1 }), { forking: "fork-1" });
  assert.ok(kinds(await read<Reported>("/forkex/report?run=r")).includes("forking"));
  assert.deepEqual(await read("/forkex/expect?run=r&forking=fork-1", [{ machine: "b", from: "a", at: cluster.time.now }]), { expected: ["b"] });
  assert.ok(!kinds(await read<Reported>("/forkex/report?run=r")).includes("forking"));
  // Whoever forks asks for the clock first.
  assert.equal(typeof (await read<{ now: unknown }>("/healthz")).now, "number");
});

test("C3 (derived): the collector refuses what a service refuses, and takes no claim from anyone", async () => {
  const { cluster, memory } = await ran(), { ask } = await serving(cluster.collector);
  for (const [path, body] of [
    ["/forkex/expect", []], ["/forkex/expect?run=r", {}], ["/forkex/expect?run=r", [{ machine: "", from: null }]], [`/forkex/expect?run=${"n".repeat(129)}`, []],
    ["/forkex/expect?run=r&forking=nobody", [{ machine: "b", from: "a", at: 1 }]], ["/forkex/forking?run=r", { id: "fork-1", source: "a", count: 0 }], ["/forkex/report"], ["/forkex/traces?run=nobody"],
  ] as [string, unknown?][]) assert.equal((await ask(path, body)).status, 400, path.slice(0, 60));
  assert.notEqual((await ask("/forkex/claim", memory.claiming())).status, 200);
  assert.deepEqual(cluster.collector.report("r").workers, []);
});

// C9: handing over

interface Handing { url: string; station: Station; send?: typeof fetch; wait?: (ms: number) => Promise<void> }
/**
 * Hands over until `enough` says so. No request may say that it is all up to a moment when the service had answered more
 * than what is in it or was acknowledged before.
 */
async function handing({ url, station, send: post = fetch, wait = tick }: Handing, enough: () => boolean, ms = 20_000): Promise<void> {
  const handOver = await loadHandOver(), stop = new AbortController();
  let acknowledged = 0, wrong: string | undefined;
  const send: typeof fetch = async (input, init) => {
    const { entries, upto } = await new Request(input, init).json() as { entries: Entry[]; upto?: number };
    const told = Math.max(acknowledged, entries.at(-1)?.n ?? 0), more = station.entries(told, 1)[0];
    if (upto !== undefined && more && more.at < upto) wrong = `it says that ${told} entries are all it had at ${upto}, and the next is of ${more.at}`;
    const answer = await post(input, init);
    if (answer.ok) acknowledged = Math.max(acknowledged, Number(await answer.clone().json().then((said: { through?: number } | null) => said?.through, () => 0)) || 0);
    return answer;
  };
  const work = handOver(station, { url, token, wait, signal: stop.signal, send });
  let failed: unknown;
  work.catch((error: unknown) => { failed = error; });
  const until = performance.now() + ms;
  try {
    while (!enough()) {
      if (failed !== undefined) throw failed;
      assert.ok(performance.now() < until, "it is not handed over");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  } finally {
    stop.abort();
    await soon("handing over, once told to stop,", work);
  }
  assert.equal(wrong, undefined);
}
const through = (cluster: Cluster, name: string): number => cluster.collector.take({ journal: cluster.at(name).journal, worker: name }, []).through;

test("C9: a worker hands over all it has, and what comes later, and says that it is still here", async () => {
  const { cluster, memory } = await ran(), { url } = await serving(cluster.collector), requests: { path: string; authorization: string | null; entries: number; upto: unknown; waited: number }[] = [];
  let waited = 0;
  cluster.expect("r", ["a", null]);
  const send: typeof fetch = async (input, init) => {
    const asked = new Request(input, init), body = await asked.clone().json() as { journal: string; worker: string; entries: Entry[]; upto?: number };
    requests.push({ path: new URL(asked.url).pathname, authorization: asked.headers.get("authorization"), entries: body.entries.length, upto: body.upto, waited });
    waited = 0;
    assert.equal(body.worker, "one");
    assert.equal(body.journal, cluster.at("one").journal);
    return fetch(asked);
  };
  cluster.live();
  let more = false;
  await handing({ url, station: cluster.at("one"), send, wait: async (ms) => { assert.ok(ms > 0, "it never stops asking"); waited += ms; await tick(); } }, () => {
    if (!more && through(cluster, "one") === 3) {
      more = true;
      memory.call("one");
      memory.close("one");
      cluster.deliver("two");
    }
    return more && through(cluster, "one") === cluster.at("one").entries(0).length && cluster.report().verdict === "VERIFIED";
  });
  for (const { path, authorization } of requests) assert.deepEqual([path, authorization], ["/forkex/journal", `Bearer ${token}`]);
  assertVerified(cluster.report(), 3);
  const idle = requests.filter(({ entries }) => entries === 0);
  assert.ok(idle.length > 0 && idle.every(({ upto }) => Number.isSafeInteger(upto)), "a request with nothing in it says up to when that is all");
  assert.ok(requests.every((one) => one.waited <= 2_000), `with nothing to send it is heard every ${Math.max(...requests.map((one) => one.waited))} ms`);
});

test("C9: while nobody answers, the pauses grow to at most 5 s, machines are answered, and nothing is lost", async () => {
  const { cluster, memory } = await ran(), { url } = await serving(cluster.collector), waits: number[] = [];
  cluster.expect("r", ["a", null]);
  cluster.live();
  let away = true, asked = 0;
  const failures: (() => Promise<Response>)[] = [
    async () => { throw new TypeError("fetch failed"); }, async () => new Response("bad gateway", { status: 502 }), async () => new Response('{"error":"who?"}', { status: 401 }),
    async () => new Response("<html>hello</html>"), async () => new Response("{}"), async () => new Response('{"through":"all"}'), async () => new Response("null"),
  ];
  await handing({
    url, station: cluster.at("one"), wait: async (ms) => { if (away) waits.push(ms); await tick(); },
    send: (input, init) => (away ? failures[asked++ % failures.length]!() : fetch(input, init)),
  }, () => {
    if (away && waits.length >= 30) {
      assert.equal(through(cluster, "one"), 0, "control");
      memory.call("one");
      memory.close("one");
      cluster.deliver("two");
      away = false;
    }
    return !away && through(cluster, "one") === cluster.at("one").entries(0).length && cluster.report().verdict === "VERIFIED";
  });
  assert.ok(waits.every((ms) => ms > 0 && ms <= 5_000), `waits of ${Math.min(...waits)} to ${Math.max(...waits)} ms`);
  assert.ok(waits[0]! < waits.at(-1)!, "they grow");
  assert.ok(waits.at(-1)! >= 1_000, `after 30 failures it still asks every ${waits.at(-1)} ms`);
  assertVerified(cluster.report(), 3);
});

test("W4: the service answers its machines while the collector takes a request and never answers it", async () => {
  const { cluster, memory } = await ran();
  let asked = 0, settled = false;
  const handOver = await loadHandOver(), stop = new AbortController();
  const work = handOver(cluster.at("one"), {
    url: "http://collector.invalid", token, wait: tick, signal: stop.signal,
    send: (_, init) => new Promise((_resolve, reject) => { asked++; init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); }),
  }).finally(() => { settled = true; });
  for (let n = 0; n < 5; n++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(asked, 1, "one request at a time");
  assert.ok(!settled);
  assert.equal(typeof memory.call("one").seq, "number");
  stop.abort();
  await soon("handing over, stopped in the middle of a request,", work);
});

test("C9: a service started again hands over what an earlier one left, also to a collector that has a part or nothing of it", async () => {
  const { cluster } = await ran(), station = cluster.at("one");
  for (const had of [0, 2, 3]) {
    const collector = cluster.another(), { url } = await serving(collector), origin = { journal: station.journal, worker: "one" };
    collector.take(origin, station.entries(0, had));
    await handing({ url, station }, () => collector.take(origin, []).through === 3);
  }
});

test("C9 (derived): a long backlog goes in several requests of a size the collector takes", async () => {
  const cluster = await Cluster.of("one"), { url } = await serving(cluster.collector), sizes: number[] = [];
  const mebibyte = JSON.stringify(span("0000000000000001", "s".repeat(1024 * 1024)));
  for (let n = 0; n < 40; n++) cluster.tell("one", `m${n}`, "/v1/traces", mebibyte);
  await handing({ url, station: cluster.at("one"), send: (input, init) => { sizes.push(String(init?.body ?? "").length); return fetch(input, init); } }, () => through(cluster, "one") === 40, 60_000);
  assert.ok(sizes.length > 1 && Math.max(...sizes) <= 24 * 1024 * 1024, `one request had ${Math.max(...sizes)} characters`);
});

for (const [what, letter, count] of [["grows on its way, since its text is written as JSON once more,", '"', 5], ["is larger than what the collector takes, or grows to that,", '"', 9], ["is that large by itself", "s", 30]] as const) {
  test(`C9, C11 (derived): an entry that ${what} does not hold up what comes after it`, { timeout: 90_000 }, async () => {
    const cluster = await Cluster.of("one"), { url } = await serving(cluster.collector), good = new Memory(cluster, "good");
    cluster.expect("r", ["good", null]);
    // The service may refuse what it could never hand over. What it answers has to get through.
    try { cluster.tell("one", "large", "/v1/traces", JSON.stringify(span("0000000000000001", letter.repeat(count * 1024 * 1024)))); } catch { assert.ok(count > 5, "that is not too large"); }
    good.call("one");
    good.close("one");
    await handing({ url, station: cluster.at("one") }, () => through(cluster, "one") === cluster.at("one").entries(0).length, 60_000);
    cluster.deliver("one", { after: through(cluster, "one") });
    assertVerified(cluster.report(), 1);
  });
}

test("C1: a worker that hands over never tells the token, whatever goes wrong", async () => {
  const { cluster } = await ran();
  let asked = 0;
  const heard = await overheard(() => handing({
    url: "http://collector.invalid", station: cluster.at("one"),
    send: async () => { if (asked++ % 2 === 0) throw new Error("connect ECONNREFUSED"); return new Response("no", { status: 401 }); },
  }, () => asked >= 20));
  assert.ok(!heard.includes(token));
});

// I2: the collector as a program

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
/** A port that was free a moment ago. */
/** A port that is free and stays so: below those that Linux gives to whoever asks for any, as the test files beside this one do. */
const freePort = async (): Promise<number> => {
  for (let tries = 1; ; tries++) {
    const server = createServer(), port = 20_000 + Math.floor(Math.random() * 10_000);
    const error = await new Promise<NodeJS.ErrnoException | undefined>((resolve) => server.once("error", resolve).listen(port, "127.0.0.1", () => resolve(undefined)));
    if (error?.code === "EADDRINUSE" && tries < 20) continue;
    if (error) throw error;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }
};
interface Program { child: ChildProcess; said: () => string; ended: Promise<number | null> }
const run = (args: string[], env: Record<string, string | undefined>): Program => {
  const child = spawn(process.execPath, args, { env: { ...process.env, FORKEX_COLLECT_TOKEN: undefined, FORKEX_SERVICE: undefined, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let text = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { text += part; });
  return { child, said: () => text, ended: new Promise((resolve) => child.on("close", resolve)) };
};
/** Asks until somebody answers. */
async function up({ said, child }: Program, ask: () => Promise<Said>): Promise<void> {
  for (let time = 0; time < 200; time++) {
    if (child.exitCode !== null) break;
    if (await ask().then(({ status }) => status === 200, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`it did not come up: ${said().slice(0, 500)}`);
}
const killed = async ({ child, ended }: Program): Promise<void> => {
  child.kill("SIGKILL");
  await ended;
};

for (const [what, given] of [["no token", undefined], ["an empty token", ""]] as const) {
  test(`I2: \`forkex collect\` with ${what} does not start, and says which variable is missing`, async () => {
    const port = await freePort(), program = run([cli, "collect", "--listen", `127.0.0.1:${port}`, "--database", join(scratch, "none.sqlite")], { FORKEX_COLLECT_TOKEN: given });
    const code = await soon("forkex collect", program.ended);
    assert.ok(code !== null && code !== 0, `it exits ${code}`);
    assert.match(program.said(), /FORKEX_COLLECT_TOKEN/);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/forkex/report?run=r`));
  });
}

test("I2 (derived): `forkex collect` without an address or a file does not start", async () => {
  for (const args of [["--database", join(scratch, "none.sqlite")], ["--listen", `127.0.0.1:${await freePort()}`], ["--listen", "127.0.0.1", "--database", join(scratch, "none.sqlite")]]) {
    const program = run([cli, "collect", ...args], { FORKEX_COLLECT_TOKEN: token });
    assert.ok((await soon("forkex collect", program.ended)) !== 0, args.join(" "));
    assert.ok(!program.said().includes(token));
  }
});

test("I2, C9: `forkex collect` keeps what it acknowledged through its own death, and tells no token", async () => {
  const { cluster } = await ran(), port = await freePort(), file = join(scratch, "collected.sqlite"), ask = asking(`http://127.0.0.1:${port}`);
  const start = async (): Promise<Program> => {
    const program = run([cli, "collect", "--listen", `127.0.0.1:${port}`, "--database", file], { FORKEX_COLLECT_TOKEN: token });
    await up(program, () => ask("/forkex/report?run=r"));
    return program;
  };
  const first = await start();
  assert.equal((await ask("/forkex/report?run=r", undefined, {})).status, 401);
  assert.equal((await ask("/forkex/expect?run=r", [{ machine: "a", from: null }])).status, 200);
  assert.equal((await ask("/forkex/journal", bundle(cluster, "one"))).status, 200);
  await killed(first);
  const second = await start();
  assert.deepEqual(JSON.parse((await ask("/forkex/journal", { ...bundle(cluster, "one"), entries: [] })).text), { through: 3 });
  assertUnverified(JSON.parse((await ask("/forkex/report?run=r")).text) as Reported, "a worker is missing");
  assert.equal((await ask("/forkex/journal", bundle(cluster, "two"))).status, 200);
  assertVerified(JSON.parse((await ask("/forkex/report?run=r")).text) as Reported, 2);
  await killed(second);
  assert.ok(!first.said().includes(token) && !second.said().includes(token));
});

// I3

const collectedRun = (url: string, send: typeof fetch = fetch, own = token): Run => new Run({} as never, { run: "r", collect: { url, token: own }, fetch: send } as never);

test("I3: Run works with the collector's address and token, and sends the token with every request", async () => {
  const { cluster } = await ran(), { url } = await serving(cluster.collector), sent: (string | null)[] = [];
  const run = collectedRun(url, (input, init) => { sent.push(new Request(input, init).headers.get("authorization")); return fetch(input, init); });
  await run.expect({ id: "a", labels: run.labels } as unknown as OciMachine);
  cluster.deliverAll();
  const report = await run.report();
  assertVerified(report as unknown as Reported, 2);
  assert.ok(JSON.stringify(await run.traces()).includes("0000000000000002"));
  assert.ok(sent.length >= 3);
  assert.deepEqual([...new Set(sent)], [`Bearer ${token}`]);
});

test("I3, C1: Run's error for a wrong token does not tell the token", async () => {
  const cluster = await Cluster.of(), { url } = await serving(cluster.collector), wrong = `${token}-that-is-wrong`;
  await assert.rejects(collectedRun(url, fetch, wrong).report(), (error: Error) => {
    assert.match(String(error), /401/);
    assert.ok(!`${error.stack} ${String(error.cause)}`.includes(token));
    return true;
  });
});

// I4

test("I4, C12: `forkex report` prints the workers of a run, and one line for those that are quiet", async () => {
  const workers = [
    { journal: "1a2b3c4d-0000-4000-8000-000000000001", worker: "worker-one", has: 417, needs: 417, heard: 1_800_000_000_000 },
    { journal: "5e6f7a8b-0000-4000-8000-000000000002", worker: "worker-\u001b[31mtwo", has: 23, needs: 158, heard: 1_800_000_000_000 },
    { journal: "9c0d1e2f-0000-4000-8000-000000000003", worker: null, has: 0, needs: 92, heard: null },
  ];
  const quiet = [{ journal: "7f8e9d0c-0000-4000-8000-000000000004", worker: "worker-quiet", heard: 1_800_000_000_000 }, { journal: "6b5a4c3d-0000-4000-8000-000000000005", worker: "worker-\u001b[31msilent", heard: null }];
  const report = { run: "r", verdict: "UNVERIFIED", count: 5, operations: [], epochs: [], machines: [], carried: [], problems: [{ kind: "absent", detail: "a worker is behind" }], workers, quiet } as unknown as Report;
  const url = await listen(createServer((_, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(report))));
  const program = run([cli, "report", "r"], { FORKEX_SERVICE: url });
  assert.equal(await soon("forkex report", program.ended), 1);
  const lines = program.said().split("\n");
  for (const [index, { journal }] of workers.entries()) {
    const line = lines.filter((one) => one.includes(journal.slice(0, 8)));
    assert.equal(line.length, 1, `one line for ${journal.slice(0, 8)}`);
    assert.ok(!line[0]!.includes(journal), "the first 8 characters are enough");
    assert.match(line[0]!, [/nothing of its ledger is known to be missing/, /: a part of its ledger is missing/, /: a part of its ledger is missing/][index]!);
  }
  assert.ok(lines.some((line) => line.includes("worker-one") && line.includes("1a2b3c4d")));
  assert.deepEqual(quiet.map(({ worker }) => lines.filter((line) => line.includes(worker.slice(-5))).length), [1, 1], "the quiet ones are named once");
  assert.equal(lines.findIndex((line) => line.includes("worker-quiet")), lines.findIndex((line) => line.includes("silent")), "in one line");
  assert.ok(!program.said().includes("\u001b"), "a name cannot steer the terminal");
});

test("I4, C3: `forkex report` asks a collector with the token in FORKEX_COLLECT_TOKEN", async () => {
  const { cluster } = await ran(), { url } = await serving(cluster.collector);
  cluster.expect("r", ["a", null]);
  cluster.deliverAll();
  const program = run([cli, "report", "r"], { FORKEX_SERVICE: url, FORKEX_COLLECT_TOKEN: token });
  assert.equal(await soon("forkex report", program.ended), 0, program.said());
  for (const text of ["one", "two", cluster.at("one").journal.slice(0, 8), cluster.at("two").journal.slice(0, 8)]) assert.ok(program.said().includes(text), text);
  const refused = run([cli, "report", "r"], { FORKEX_SERVICE: url, FORKEX_COLLECT_TOKEN: `${token}-that-is-wrong` });
  assert.equal(await soon("forkex report", refused.ended), 2);
  assert.ok(!program.said().includes(token) && !refused.said().includes(token));
});

// I1, W6 and W7: the host service as a program, with a stand-in for the worker that says who is at an address

const main = fileURLToPath(new URL("../src/service/main.ts", import.meta.url));
/** The machines are at loopback addresses of their own, and the host is at 127.0.0.1. */
const machineAt: Record<string, string> = { "127.0.0.2": "mch_a", "127.0.0.3": "mch_b" };
let workers = 0;
async function worker(): Promise<string> {
  const socket = join(scratch, `worker-${++workers}.sock`), server = new grpc.Server();
  standIns.push(server);
  const definition = loadSync("virtax/cluster/hosted.proto", { includeDirs: [fileURLToPath(new URL("../proto", import.meta.resolve("virtax")))], keepCase: true });
  server.addService(definition["virtax.cluster.Hosted"] as grpc.ServiceDefinition, {
    WhoIs: ({ request: { address } }: { request: { address: string } }, reply: grpc.sendUnaryData<object>) =>
      address in machineAt ? reply(null, { id: machineAt[address], labels: {}, shape: { cpus: 1, memory: 2 ** 28 }, made: { seconds: 1 } }) : reply({ code: grpc.status.NOT_FOUND, details: "no such caller" }),
  });
  await new Promise<void>((resolve, reject) => server.bindAsync(`unix://${socket}`, grpc.ServerCredentials.createInsecure(), (error) => (error ? reject(error) : resolve())));
  return socket;
}
const askFrom = (port: number) => (from: string, path: string, body?: unknown): Promise<Said> => new Promise((resolve, reject) => {
  const sent = request({ host: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST", localAddress: from, headers: { "content-type": "application/json" }, agent: false, timeout: 5_000 }, (answer) => {
    let text = "";
    answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => resolve({ status: answer.statusCode ?? 0, text }));
  });
  sent.on("timeout", () => sent.destroy(new Error(`${path} did not answer`))).on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
});
const claim = (nonce: string, epoch: string | null = null, last = 0): object => ({ run: "r", epoch, last, nonce, name: "chat", input: "h", missed: 0, open: [], attempt: 1 });
type AskFrom = ReturnType<typeof askFrom>;
/** One machine's call and close, over HTTP. */
async function callOnce(ask: AskFrom, from = "127.0.0.2"): Promise<void> {
  const read = async (path: string, body: object): Promise<any> => {
    const { status, text } = await ask(from, path, body);
    assert.equal(status, 200, text);
    return JSON.parse(text);
  };
  let seen: Record<string, number> = {};
  const hear = ({ at }: { at?: { journal: string; n: number } }): void => { if (at) seen = { ...seen, [at.journal]: at.n }; };
  const claimed = await read("/forkex/claim", { ...claim("service-claim-of-one"), seen });
  hear(claimed);
  const { epoch, seq } = claimed.granted;
  hear(await read("/forkex/settle", { run: "r", epoch, seq, current: epoch, last: seq, nonce: "service-settles-one", outcome: "ok", response: "msg-1", seen, attempt: 1 }));
  await read("/forkex/present", { run: "r", epoch, last: seq, nonce: "service-closes-once", came: null, missed: 0, open: [], seen, attempt: 1, granted: { [epoch]: 1 } });
}
const startService = async (config: object, env: Record<string, string | undefined>, socket: string): Promise<{ program: Program; ask: AskFrom }> => {
  const port = await freePort(), file = join(scratch, `config-${port}.json`);
  writeFileSync(file, JSON.stringify({ port, ...config }));
  const program = run([main, "--listen=127.0.0.1:0", `--config=${file}`, `--worker=${socket}`], env), ask = askFrom(port);
  await up(program, () => ask("127.0.0.1", "/healthz"));
  return { program, ask };
};

test("W7: a service with no `collect` in its config has the same routes, and a right report from its own ledger", { timeout: 60_000 }, async () => {
  const socket = await worker();
  const { program, ask } = await startService({ database: join(scratch, "alone.sqlite"), version: "v-test" }, {}, socket);
  const read = async (path: string, body?: unknown): Promise<any> => {
    const { status, text } = await ask("127.0.0.1", path, body);
    assert.equal(status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  assert.equal((await read("/healthz")).version, "v-test");
  assert.deepEqual(await read("/forkex/expect?run=r", [{ machine: "mch_a", from: null }]), { expected: ["mch_a"] });
  await callOnce(ask);
  assert.equal((await ask("127.0.0.2", "/v1/traces", span("0000000000000001"))).status, 200);
  const report = await read("/forkex/report?run=r");
  assert.deepEqual([report.verdict, report.count, report.operations[0].response], ["VERIFIED", 1, "msg-1"], brief(report));
  assert.equal((await read("/forkex/deliveries?run=r")).length, 1);
  assert.ok(JSON.stringify(await read("/forkex/traces?run=r")).includes("0000000000000001"));
  assert.deepEqual(await read("/forkex/forking?run=r", { id: "fork-1", source: "mch_a", count: 1 }), { forking: "fork-1" });
  assert.ok(kinds(await read("/forkex/report?run=r")).includes("forking"));
  assert.equal((await ask("127.0.0.2", "/forkex/report?run=r")).status, 403, "a machine reads nothing");
  await killed(program);
});

test("I1, W4, W6: a service with `collect` answers while the collector is away, and hands all over after its own death", { timeout: 60_000 }, async () => {
  const socket = await worker(), cluster = await Cluster.of(), port = await freePort();
  const config = { database: join(scratch, "handing.sqlite"), collect: { url: `http://127.0.0.1:${port}`, token: "TOKEN_OF_THIS_SERVICE" } }, env = { TOKEN_OF_THIS_SERVICE: token };
  const first = await startService(config, env, socket);
  await callOnce(first.ask);
  await killed(first.program);
  const second = await startService(config, env, socket);
  cluster.collector.expect("r", [{ machine: "mch_a", from: null }]);
  const server = (await loadServeCollector())(cluster.collector, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const until = performance.now() + 20_000;
  while (cluster.report().count === 0 || cluster.report().verdict !== "VERIFIED") {
    assert.ok(performance.now() < until, `not handed over: ${brief(cluster.report())} ${second.program.said().slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assertVerified(cluster.report(), 1);
  assert.deepEqual(cluster.report().workers.map(({ worker: name }) => name), [hostname()], "with no other name for its worker it gives the host's");
  await killed(second.program);
  for (const { program } of [first, second]) assert.ok(!program.said().includes(token));
});

test("I1 (derived: it is called `worker` in the config): a service gives the collector the name that its config has for the worker", { timeout: 60_000 }, async () => {
  const socket = await worker(), cluster = await Cluster.of(), { url } = await serving(cluster.collector);
  const { program, ask } = await startService({ database: join(scratch, "named.sqlite"), worker: "worker-seven", collect: { url, token: "TOKEN_OF_THIS_SERVICE" } }, { TOKEN_OF_THIS_SERVICE: token }, socket);
  await callOnce(ask);
  const until = performance.now() + 20_000;
  while (cluster.report().workers.length === 0) {
    assert.ok(performance.now() < until, `not handed over: ${program.said().slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(cluster.report().workers.map(({ worker: name }) => name), ["worker-seven"]);
  await killed(program);
});

test("I1 (derived): a service whose token is not in the environment says which variable is missing", { timeout: 60_000 }, async () => {
  const socket = await worker(), port = await freePort(), file = join(scratch, `config-${port}.json`);
  writeFileSync(file, JSON.stringify({ port, database: join(scratch, "missing.sqlite"), collect: { url: "http://collector.invalid", token: "TOKEN_THAT_IS_MISSING" } }));
  const program = run([main, "--listen=127.0.0.1:0", `--config=${file}`, `--worker=${socket}`], { TOKEN_THAT_IS_MISSING: undefined });
  for (let time = 0; time < 100 && !program.said().includes("TOKEN_THAT_IS_MISSING"); time++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(program.said(), /TOKEN_THAT_IS_MISSING/);
  await killed(program);
});
