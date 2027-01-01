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
  const { place } = await setting(), opened = async (id: string, request?: string): Promise<boolean> => (await place.open(id, "r", request)).json.held;
  await place.close("mch_a");
  assert.deepEqual([await opened("gate-1", "one"), await opened("gate-1", "one"), await opened("gate-1", "other"), await opened("gate-1"), await opened("gate-1", "one")], [true, true, false, false, true]);
  await place.close("mch_a", { id: "gate-2" });
  // The first did not say who it was, so nobody can be the same one.
  assert.deepEqual([await opened("gate-2"), await opened("gate-2"), await opened("gate-2", "one")], [true, false, false]);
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
  test(`a machine with a claim or a close from before a restart gets no gate, whatever it says since: ${what}`, async () => {
    const world = await new Restarted(make()).start(), a = world.hand("mch_2"), b = world.hand("mch_4");
    await a.call("msg-1");
    assert.equal((await b.present()).status, 200);
    await world.start();
    const refused = async (machine: string): Promise<void> => {
      const { status, json } = await world.close(machine);
      assert.equal(status, 409);
      assert.match(json.error, new RegExp(`^.*${machine}.*started again`));
    };
    await refused("mch_2");
    await a.call("msg-2");
    await b.call("msg-3");
    await a.present();
    for (const machine of ["mch_2", "mch_4"]) await refused(machine);
    assert.ok((await a.send(a.written())).json.granted, "calls go on");
  });

  test(`a copy that comes after a restart gets one, and its source's call is waited for: ${what}`, async () => {
    const world = await new Restarted(make()).start(), a = world.hand("mch_2"), inherited = await a.claim();
    await world.start();
    const b = world.hand("mch_3", a.memory);
    await b.call("msg-2");
    assert.deepEqual((await world.close("mch_3")).json, { gate: "gate-1", open: 1 });
    await b.settle(inherited, "msg-1");
    assert.equal(await world.open(), 0);
  });

  test(`a machine that was only declared before a restart gets one once it has claimed: ${what}`, async () => {
    const world = await new Restarted(make()).start();
    world.kept.expect("r", [{ machine: "mch_2", from: null }]);
    await world.start();
    assert.match((await world.close("mch_2")).json.error, /has begun no call/);
    await world.hand("mch_2").call("msg-1");
    assert.deepEqual((await world.close("mch_2")).json, { gate: "gate-1", open: 0 });
  });
}

test("a settlement that comes before its claim does not end the call, which is open until one that the ledger took", async () => {
  const world = await new Restarted().start(), a = world.hand("mch_2"), { epoch, seq } = await a.call("msg-1"), next = { epoch, seq: seq + 1 };
  assert.equal((await a.settle(next, "msg-2")).json.settled, "deferred", "control");
  assert.deepEqual(await a.claim(), next);
  assert.deepEqual((await world.close("mch_2")).json, { gate: "gate-1", open: 1 });
  assert.equal((await a.settle(next, "msg-2")).json.settled, "recorded");
  assert.equal(await world.open(), 0);
});

test("a claim's nonce passes a closed gate once more only in its own epoch", async () => {
  const { place, agent } = await setting(), claim = (first: string | undefined, epoch: string | null = null): object => ({ ...agent.written("same"), epoch, last: 0, open: [], ...(first === undefined ? {} : { first }) });
  const { granted } = (await agent.send(claim("first"))).json;
  await place.close("mch_a");
  for (const again of [claim("first"), claim(undefined, granted.epoch)]) assert.deepEqual((await agent.send(again)).json.granted, granted);
  for (const other of [claim("second"), claim(undefined), claim(undefined, agent.memory.epoch)]) assert.ok((await agent.send(other)).json.wait, JSON.stringify(other));
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: true });
});

test("when the ledger cannot say who was there before, no gate is closed", async () => {
  const a = (await new Restarted().start({ report: () => { throw new Error("the disk is gone"); } })), hand = a.hand("mch_2");
  await hand.call("msg-1");
  const { status, json } = await a.close("mch_2");
  assert.equal(status, 409);
  assert.match(json.error, /mch_2/);
  assert.ok((await hand.send(hand.written())).json.granted, "calls go on");
});

test("the words of a problem say nothing to a gate", async () => {
  const world = new Restarted(), detail = "the point was saved during r/mch_9/000000000000000000000000#1, and mch_2 has not said what came of that call";
  const a = (await world.start({ report: () => ({ ...world.kept.report("r"), problems: [{ kind: "uncertain" as const, detail }, { kind: "more" as const, detail: "the run has more" }] }) })).hand("mch_2");
  await a.call("msg-1");
  assert.deepEqual((await world.close("mch_2")).json, { gate: "gate-1", open: 0 });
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

test("when another process learns of a source's call while the point is saved, the point is removed, also when that call ends before it is ready", { timeout: 20_000 }, async () => {
  for (const names of [true, false]) {
    const { place, cluster, agent, run } = await setting(), inherited = await agent.claim(), copy = cluster.add("mch_b"), first = new Hand(place, "mch_b", { memory: { ...agent.memory, open: [] } });
    await first.call("msg-3");
    cluster.onCapture = async () => {
      const other = new Hand(place, "mch_b", { memory: { ...first.memory, open: [inherited] } });
      // Or its settlement is the first that is heard of it.
      if (names) assert.ok((await other.send(other.written())).json.wait, "control");
      assert.equal((await other.settle(inherited, "msg-2")).status, 200);
    };
    assert.match((await caught(run.point(copy, quiet))).message, /gate/);
    assert.equal(cluster.points.size, 0);
  }
});

test("a settlement that comes once more while the point is saved changes nothing", { timeout: 20_000 }, async () => {
  const { cluster, source, agent, run } = await setting(), one = await agent.call("msg-2");
  cluster.onCapture = () => agent.settle(one, "msg-2");
  assert.equal((await run.point(source, quiet)).quiet, true);
});

test("a machine that has 20,000 calls of others open gets a gate, and with one more none, however many of its own are over", { timeout: 60_000 }, async () => {
  const { place, agent } = await setting(), names = (from: number, many: number): string[] => Array.from({ length: many }, (_, nth) => `r/another/000000000000000000000000#${from + nth}`);
  const name = async (from: number, many: number): Promise<void> => void (await agent.settle(await agent.granted(await agent.send({ ...agent.written(), open: names(from, many) })), `msg-${nonce()}`));
  for (let nth = 0; nth < 20; nth++) await agent.call(`msg-${nonce()}`);
  for (const from of [1, 10_001]) await name(from, 10_000);
  assert.deepEqual((await place.close("mch_a")).json, { gate: "gate-1", open: 20_000 });
  assert.ok((await agent.send({ ...agent.written(), open: names(20_001, 1) })).json.wait, "control");
  assert.equal((await place.gate()).json.held, false);
  await place.open();
  const { status, json } = await place.close("mch_a", { id: "gate-2" });
  assert.equal(status, 409);
  assert.match(json.error, /mch_a .*counted/);
});

// Answers that are lost or late

test("the repeat of a claim whose call is over passes a closed gate when it is among the last 256, and an older one waits", { timeout: 30_000 }, async () => {
  const { place, agent } = await setting(), claims: { claim: object; granted: Operation }[] = [];
  const open = agent.written(), its = (await agent.send(open)).json.granted;
  for (let nth = 0; nth < 600; nth++) {
    const claim = agent.written(), granted = await agent.granted(await agent.send(claim));
    await agent.settle(granted, `msg-of-${nth}`);
    claims.push({ claim, granted });
  }
  await place.close("mch_a");
  const again = async (claim: object): Promise<unknown> => { const { granted, wait } = (await agent.send({ ...claim, attempt: 2 })).json; return granted ?? { wait }; };
  for (const nth of [599, 500, 344]) assert.deepEqual(await again(claims[nth]!.claim), claims[nth]!.granted, `call ${nth}`);
  for (const nth of [343, 0]) assert.deepEqual(await again(claims[nth]!.claim), { wait: 100 }, `call ${nth}`);
  assert.deepEqual(await again(open), its, "one that is open always does");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: true });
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

test("a claim that begins to wait while settlements are sent again for another one has each of them sent once more", { timeout: 20_000 }, async () => {
  /** What was sent, in order: a settlement by its answer, a claim by its nonce. */
  const sent: string[] = [], held = new Map<string, () => void>();
  let drawn = 0, seq = 0, phase: "lost" | "waiting" | "open" = "lost", told = 0;
  const outside: Outside = {
    send: async (path, body) => {
      const { nonce: its, response } = JSON.parse(body);
      sent.push(path === "/forkex/claim" ? its : response);
      if (path === "/forkex/claim") {
        if (phase !== "waiting") return { status: 200, text: JSON.stringify({ granted: { epoch: "e", seq: ++seq } }) };
        told++;
        return { status: 200, text: '{"wait":50}' };
      }
      if (phase !== "lost" && response === "msg-2") await new Promise<void>((resolve) => held.set(response, resolve));
      if (phase === "lost" || response === "msg-1") throw new Error("lost");
      return { status: 200, text: '{"settled":"recorded"}' };
    },
    random: () => `random-value-${++drawn}`, wait: (ms) => pause(Math.min(ms, 50)),
  };
  const client = new Forkex({ url: "", run: "r", waits: true, onProblem: () => {} }, outside), call = (answer: string): Promise<string> => client.operation("chat", async () => answer, { responseId: (id) => id });
  await Promise.all([call("msg-1"), call("msg-2")]);
  phase = "waiting";
  const a = call("msg-3");
  try {
    await until("both are sent for the first claim", () => held.has("msg-2"));
    await pause(20);
    const from = sent.length, b = call("msg-4");
    await until("the second claim is told to wait", () => told === 2);
    await pause(100);
    held.get("msg-2")!();
    const nonceOfB = sent[from]!;
    await until("the second claim is sent again", () => sent.indexOf(nonceOfB, from + 1) > 0);
    assert.ok(sent.slice(from, sent.indexOf(nonceOfB, from + 1)).includes("msg-1"), sent.slice(from).join(" "));
    phase = "open";
    assert.deepEqual(await Promise.all([a, b]), ["msg-3", "msg-4"]);
  } finally {
    phase = "open";
    held.get("msg-2")?.();
  }
});

test("a settlement that is on its way when a claim begins to wait is waited for, and sent again when it is lost", { timeout: 20_000 }, async () => {
  const sent: string[] = [];
  let drawn = 0, seq = 0, lose = (): void => {}, isHeld = false;
  const outside: Outside = {
    send: async (path, body) => {
      const { response } = JSON.parse(body), nth = sent.push(path === "/forkex/claim" ? "claim" : response);
      if (path === "/forkex/claim") return { status: 200, text: isHeld && nth <= 3 ? '{"wait":50}' : JSON.stringify({ granted: { epoch: "e", seq: ++seq } }) };
      if (response === "msg-1" && nth === 2) await new Promise<void>((_, reject) => { lose = () => reject(new Error("lost")); });
      return { status: 200, text: '{"settled":"recorded"}' };
    },
    random: () => `random-value-${++drawn}`, wait: (ms) => pause(Math.min(ms, 50)),
  };
  const client = new Forkex({ url: "", run: "r", waits: true, onProblem: () => {} }, outside), one = client.operation("chat", async () => "msg-1", { responseId: (id) => id });
  await until("the settlement is on its way", () => sent.length === 2);
  isHeld = true;
  const two = client.operation("chat", async () => "msg-2", { responseId: (id) => id });
  await pause(200);
  assert.deepEqual(sent, ["claim", "msg-1", "claim"]);
  lose();
  await Promise.all([one, two]);
  assert.deepEqual(sent, ["claim", "msg-1", "claim", "msg-1", "claim", "msg-2"]);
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
