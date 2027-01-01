// Quiet points when something goes on beside them: another host that opens the gate, a service that was restarted, another
// process in the machine, answers that are lost or late.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Forkex, type Outside } from "../src/client/index.ts";
import { Ledger } from "../src/core/ledger.ts";
import { Station } from "../src/core/station.ts";
import { serve, type Telling } from "../src/service/server.ts";
import { Clock } from "./clock.ts";
import { Agent, askAt, caught, closeAll, Cluster, Hand, host, neverRan, nonce, pause, Place, runOn, until, waits, type Memory, type Operation, type Said } from "./quiet-of.ts";

const servers: Server[] = [];
after(() => {
  closeAll();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
});
const quiet = { quiet: { within: 5_000 } };
async function setting() {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), agent = new Hand(place, "mch_a"), run = await runOn(place, cluster);
  await agent.call("msg-1");
  const gate = (): string => JSON.parse(place.of(host, "gate").at(-1)?.body ?? assert.fail("no gate was asked for")).id;
  return { place, cluster, source, agent, run, gate };
}

// Another host

test("when somebody else opens the gate while the point is saved, the point is removed, whether or not a call began", { timeout: 20_000 }, async () => {
  for (const begins of [true, false]) {
    const { place, cluster, source, agent, run, gate } = await setting();
    cluster.onCapture = async () => {
      assert.equal((await place.open(gate())).json.held, true, "control: it held until then");
      if (begins) await agent.claim();
    };
    assert.match((await caught(run.point(source, quiet))).message, /gate/);
    assert.equal(cluster.points.size, 0);
  }
});

test("how a gate ended is told again to the request that opened it, and to no other", async () => {
  const { place } = await setting(), open = async (request?: string): Promise<unknown> => (await place.ask(host, "DELETE", `/forkex/gate?run=r&id=gate-1${request === undefined ? "" : `&request=${request}`}`)).json;
  await place.close("mch_a");
  const [held, not] = [{ gate: "gate-1", held: true }, { gate: "gate-1", held: false }];
  assert.deepEqual([await open("one"), await open("one"), await open("other"), await open(), await open("one")], [held, held, not, not, held]);
  await place.close("mch_a", { id: "gate-2" });
  assert.equal((await place.open("gate-2")).json.held, true);
  assert.equal((await place.ask(host, "DELETE", "/forkex/gate?run=r&id=gate-2&request=one")).json.held, false, "the first did not say who it was");
});

test("without an id, or with an empty one, a gate is neither shown nor opened, and the request is malformed", async () => {
  const { place } = await setting();
  await place.close("mch_a");
  for (const method of ["GET", "DELETE"]) for (const id of ["", "&id="]) assert.equal((await place.ask(host, method, `/forkex/gate?run=r${id}`)).status, 400, method + id);
  assert.equal((await place.ask(host, "DELETE", "/forkex/gate?run=r&id=gate-1&request=")).status, 400);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
});

// A restarted service

/** A ledger with a service on it that can be restarted: the next one knows only what the ledger does. */
class Restarted {
  readonly kept: Ledger | Station;
  #port = 0;
  constructor(kept: Ledger | Station = new Station(":memory:", { worker: "worker-1" })) { this.kept = kept; }
  async start(over: Partial<Telling> = {}): Promise<this> {
    const { kept } = this, told: Ledger | Telling = Object.keys(over).length === 0 ? kept : new Proxy(kept as Station, { get: (_, name) => { const value = Reflect.get(over, name) ?? Reflect.get(kept, name); return typeof value === "function" && !Object.hasOwn(over, name) ? value.bind(kept) : value; } });
    const server = serve(told, { whoIs: async (address) => ({ id: `mch_${address.split(".").at(-1)}` }), isHost: (address) => address === "127.0.0.1" });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.#port = (server.address() as AddressInfo).port;
    return this;
  }
  ask(who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Said> {
    return askAt(this.#port, who === host ? "127.0.0.1" : `127.0.0.${who.slice(4)}`, method, path, body === undefined ? undefined : JSON.stringify(body), headers);
  }
  /** A process of a machine. */
  hand(machine: string, memory: Memory = neverRan): Hand { return new Hand(this as unknown as Place, machine, { memory }); }
  close(machine: string): Promise<Said> { return this.ask(host, "POST", "/forkex/gate?run=r", { machine, id: "gate-1", for: 60_000 }); }
  async open(): Promise<number> { return (await this.ask(host, "GET", "/forkex/gate?run=r&id=gate-1")).json.open; }
}

for (const [what, make] of [["a station", () => new Station(":memory:", { worker: "worker-1" })], ["a ledger", () => new Ledger(":memory:")]] as const) {
  test(`a call that was granted before a restart is waited for, though the claims after it do not name it: ${what}`, async () => {
    const world = await new Restarted(make()).start(), a = world.hand("mch_2");
    await a.call("msg-1");
    // Both are written before either is granted.
    const [one, two] = [a.written(), a.written()], first = await a.granted(await a.send(one));
    await world.start();
    const second = await a.granted(await a.send(two));
    await a.settle(second, "msg-3");
    assert.deepEqual((await world.close("mch_2")).json, { gate: "gate-1", open: 1 });
    await a.settle(first, "msg-2");
    assert.equal(await world.open(), 0);
  });

  test(`a source's call that a copy has in its memory is waited for after a restart, also when another process claims next: ${what}`, async () => {
    const world = await new Restarted(make()).start(), a = world.hand("mch_2");
    const inherited = await a.claim(), b = world.hand("mch_3", a.memory);
    await b.call("msg-2");
    await world.start();
    await world.hand("mch_3").call("msg-3");
    assert.deepEqual((await world.close("mch_3")).json, { gate: "gate-1", open: 1 });
    await b.settle(inherited, "msg-1");
    assert.equal(await world.open(), 0);
  });

  test(`a call that ended before a restart is not waited for, whatever a late copy of an older claim names: ${what}`, async () => {
    const world = await new Restarted(make()).start(), a = world.hand("mch_2");
    const inherited = await a.claim(), b = world.hand("mch_3", a.memory), own = await b.claim(), late = b.written();
    await b.settle(inherited, "msg-1");
    await b.settle(own, null);
    await world.start();
    await b.settle(await b.granted(await b.send(late)), "msg-2");
    assert.deepEqual((await world.close("mch_3")).json, { gate: "gate-1", open: 0 });
  });
}

test("when the ledger cannot say which calls are open, no gate is closed", async () => {
  const world = new Restarted();
  for (const report of [() => { throw new Error("the disk is gone"); }, () => ({ ...world.kept.report("r"), problems: [{ kind: "more" as const, detail: "the run has more" }] })]) {
    const a = (await world.start({ report })).hand("mch_2");
    await a.call(`msg-${nonce()}`);
    const { status, json } = await world.close("mch_2");
    assert.equal(status, 409);
    assert.match(json.error, /mch_2 .*counted/);
    assert.ok(!("wait" in (await a.send(a.written())).json), "calls go on");
  }
});

// Another process

test("an inherited call is waited for until it is settled, whatever another process of the machine says", async () => {
  const { place, agent } = await setting(), inherited = await agent.claim(), copy = new Hand(place, "mch_b", { memory: agent.memory });
  await copy.call("msg-3");
  await place.close("mch_b");
  const other = new Hand(place, "mch_b");
  assert.ok((await other.send(other.written())).json.wait, "control");
  await other.present();
  assert.equal((await place.gate()).json.open, 1);
  await copy.settle(inherited, null);
  assert.equal((await place.gate()).json.open, 0);
});

test("a machine that names more calls than can be kept is refused a gate, and one that was closed has not held", async () => {
  const { place, agent } = await setting(), names = (from: number): string[] => Array.from({ length: 10_000 }, (_, nth) => `r/another/000000000000000000000000#${from + nth}`);
  await place.close("mch_a");
  for (let from = 0; from < 30_000; from += 10_000) await agent.send({ ...agent.written(), open: names(from) });
  assert.equal((await place.gate()).json.held, false);
  await place.open();
  const { status, json } = await place.close("mch_a", { id: "gate-2" });
  assert.equal(status, 409);
  assert.match(json.error, /counted/);
});

// Answers that are lost or late

test("the repeat of a claim whose call was granted and is over passes a closed gate", async () => {
  const { place, agent } = await setting(), claim = agent.written(), first = await agent.send(claim);
  await agent.settle(await agent.granted(first), "msg-2");
  await place.close("mch_a");
  assert.deepEqual((await agent.send({ ...claim, attempt: 2 })).json.granted, first.json.granted);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
});

test("nothing is captured after the time, also when the last call ended while the service was asked", { timeout: 20_000 }, async () => {
  const { place, cluster, source, agent, run } = await setting(), open = await agent.claim();
  place.instead = async ({ path, method }, nth) => {
    if (path === "/forkex/gate" && method === "GET" && nth === 2) {
      await pause(1_200);
      await agent.settle(open, "msg-2");
    }
    return undefined;
  };
  assert.match((await caught(run.point(source, { quiet: { within: 1_000 } }))).message, /1 of its calls had not been reported as ended after 1000 ms/);
  assert.ok(!place.log.includes("capture"));
  assert.ok((await agent.send(agent.written())).json.granted, "the gate is open again");
});

test("nor when the first word that no call is open comes too late", { timeout: 20_000 }, async () => {
  const { place, source, run } = await setting();
  place.instead = async ({ path, method }) => { if (path === "/forkex/gate" && method === "GET") await pause(1_200); return undefined; };
  assert.match((await caught(run.point(source, { quiet: { within: 1_000 } }))).message, /1000 ms/);
  assert.ok(!place.log.includes("capture"));
});

test("when the answers to the first three requests that open the gate are lost, and the fourth says that it held, the point stays", { timeout: 20_000 }, async () => {
  const { place, cluster, source, run } = await setting();
  place.instead = ({ path, method }, nth) => (path === "/forkex/gate" && method === "DELETE" && nth <= 3 ? "lose" : undefined);
  assert.equal((await run.point(source, quiet)).quiet, true);
  assert.equal(cluster.points.size, 1);
});

test("each settlement without an answer is sent again before the waiting claim, whatever comes of the others", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a")), settled = ({ body }: { body: string }): string => JSON.parse(body).response;
  let back = false;
  place.instead = (asked) => (asked.path !== "/forkex/settle" ? undefined : settled(asked) === "msg-1" ? "lose" : settled(asked) === "msg-2" && !back ? "drop" : undefined);
  await Promise.all([agent.start("msg-1"), agent.start("msg-2")]);
  assert.equal((await place.close("mch_a")).json.open, 1, "the service has the first one");
  back = true;
  const from = place.of("mch_a", "claim").length, call = agent.start("msg-3");
  await until("a second claim", () => place.of("mch_a", "claim").length >= from + 2);
  assert.equal((await place.gate()).json.open, 0);
  await place.open();
  assert.equal(await call, "msg-3");
});

test("the 11 minutes that a claim waits at most are those of the settlements too that are sent meanwhile", { timeout: 60_000 }, async () => {
  const clock = new Clock(), real = performance.now, began = performance.now(), many = 9_000;
  let drawn = 0, seq = 0, isUp = false, start = -1, settling = 0;
  const outside: Outside = {
    send: async (path, body) => {
      if (path === "/forkex/claim" && seq === many) return { status: 200, text: '{"wait":100}' };
      if (path === "/forkex/claim") return { status: 200, text: JSON.stringify({ granted: { epoch: "e", seq: ++seq } }) };
      if (!isUp) throw new Error("lost");
      settling++;
      await clock.wait(900);
      return { status: 200, text: '{"settled":"recorded"}' };
    },
    random: () => `random-value-${++drawn}`, wait: clock.wait,
  };
  performance.now = () => began + clock.now;
  try {
    const client = new Forkex({ url: "", run: "r", waits: true, onProblem: () => {} }, outside);
    let over = 0;
    while (over < many) {
      const before = over;
      for (let nth = 0; nth < 1_000; nth++) void client.operation("chat", async () => "msg").then(() => over++);
      assert.ok(await clock.until(() => over === before + 1_000));
    }
    isUp = true;
    const from = clock.now;
    void client.operation("chat", async () => { start = clock.now - from; return "msg"; });
    assert.ok(await clock.until(() => start >= 0, 1_200_000), "it never began");
    assert.ok(settling > 100, "control");
    assert.ok(start > 659_000 && start < 666_000, `it began after ${start} ms`);
  } finally {
    performance.now = real;
  }
});
