// Quiet points at the service: the host closes a gate for one machine, asks how many of its calls are open, and opens it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeAll, Hand, host, nonce, pause, Place, waits, type Said } from "./quiet-of.ts";

after(closeAll);
/** A place with a machine that has made one call, and says that it waits. */
async function setting(): Promise<{ place: Place; a: Hand }> {
  const place = await Place.of(), a = new Hand(place, "mch_a");
  await a.call("msg-1");
  return { place, a };
}
const closed = async (place: Place, machine = "mch_a", options: Parameters<Place["close"]>[1] = {}, open = 0): Promise<void> => {
  const { status, text, json } = await place.close(machine, options);
  assert.equal(status, 200, text);
  assert.deepEqual(json, { gate: options.id ?? "gate-1", open });
};
const isTold = ({ status, text, json }: Said): void => {
  assert.equal(status, 200, text);
  assert.deepEqual(Object.keys(json), ["wait"], text);
  assert.ok(Number.isInteger(json.wait) && json.wait >= 50 && json.wait <= 500, `it is told to wait ${json.wait} ms`);
};
/** A sentence that a person can read, and nothing of the program. */
const isRefused = ({ status, text, json }: Said, wanted: number): void => {
  assert.equal(status, wanted, text);
  assert.equal(typeof json?.error, "string", text);
  assert.ok(json.error.trim().split(/\s+/).length >= 4, `no sentence: ${json.error}`);
  assert.doesNotMatch(json.error, /\bat .*:\d+|Error:|undefined|\[object|no such route/);
};

test("closing a gate says how many calls are open, asking says so again, and opening it says that it held", async () => {
  const { place, a } = await setting();
  const one = await a.claim(), two = await a.claim();
  await closed(place, "mch_a", {}, 2);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 2, held: true });
  await a.settle(one, "msg-2");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: true });
  await a.settle(two, null);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true }, "a call that failed has ended too");
  const { status, json } = await place.open();
  assert.deepEqual([status, json], [200, { gate: "gate-1", held: true }]);
});

test("a gate that is open again is still known for a while, and only the request that opened it is told once more that it held", async () => {
  const { place, a } = await setting();
  await closed(place);
  const opened = async (request?: string): Promise<unknown> => (await place.open("gate-1", "r", request)).json;
  assert.deepEqual(await opened("request-1"), { gate: "gate-1", held: true });
  const operation = await a.claim({});
  assert.deepEqual(await opened("request-1"), { gate: "gate-1", held: true }, "what came after it changes nothing");
  const { status, json } = await place.gate();
  assert.deepEqual([status, json.gate, json.held], [200, "gate-1", true]);
  assert.deepEqual(await opened("request-2"), { gate: "gate-1", held: false });
  assert.deepEqual(await opened(), { gate: "gate-1", held: false });
  assert.deepEqual(await opened("request-1"), { gate: "gate-1", held: true }, "nor do the others");
  await a.settle(operation, "msg-2");
  // One that had not held never says that it had.
  await a.call("msg-3");
  await closed(place, "mch_a", { id: "gate-2" });
  await a.call("msg-4", {});
  for (let nth = 0; nth < 2; nth++) assert.deepEqual((await place.open("gate-2", "r", "request-3")).json, { gate: "gate-2", held: false });
});

test("a gate that is opened without a request says how it ended once, and then that it has not held", async () => {
  const { place } = await setting();
  await closed(place);
  assert.deepEqual((await place.open()).json, { gate: "gate-1", held: true });
  for (const request of [undefined, "request-1", undefined]) assert.deepEqual((await place.open("gate-1", "r", request)).json, { gate: "gate-1", held: false });
});

/** A copy that has made a call of its own, and has not said yet that it still has one of its source's. */
async function forgetful(): Promise<{ place: Place; b: Hand; inherited: Awaited<ReturnType<Hand["claim"]>> }> {
  const { place, a } = await setting(), inherited = await a.claim(), b = new Hand(place, "mch_b", { memory: { ...a.memory, open: [] } });
  await b.call("msg-3");
  return { place, b, inherited };
}
for (const [how, tell] of Object.entries<(b: Hand) => Promise<unknown>>({
  "a claim that is told to wait": async (b) => isTold(await b.send(b.written())),
  "a close": async (b) => assert.equal((await b.present()).status, 200),
})) {
  test(`a gate that has said no call is open stops holding for good when ${how} names one, even if that call ends`, async () => {
    const { place, b, inherited } = await forgetful();
    await closed(place, "mch_b", {}, 0);
    b.memory.open.push(inherited);
    await tell(b);
    assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: false });
    await b.settle(inherited, null);
    assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: false });
    assert.deepEqual((await place.open("gate-1", "r", "request-1")).json, { gate: "gate-1", held: false });
  });
}

test("a call that began and ended after the gate said that none is open leaves it as one that has not held, though nobody asked meanwhile", async () => {
  const { place, a } = await setting(), one = await a.claim();
  await closed(place, "mch_a", {}, 1);
  await a.settle(one, "msg-2");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  await a.call("msg-3", {});
  assert.deepEqual((await place.open("gate-1", "r", "request-1")).json, { gate: "gate-1", held: false });
});

test("a call that the gate learns of before it has said that none is open is waited for, and the gate holds (derived)", async () => {
  const { place, b, inherited } = await forgetful(), own = await b.claim();
  await closed(place, "mch_b", {}, 1);
  b.memory.open.push(inherited);
  isTold(await b.send(b.written()));
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 2, held: true });
  await b.settle(own, "msg-4");
  await b.settle(inherited, null);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  assert.deepEqual((await place.open("gate-1", "r", "request-1")).json, { gate: "gate-1", held: true });
});

test("a gate asked for again with the same id gives its answer again, with the calls that are open now", async () => {
  const { place, a } = await setting(), one = await a.claim(), two = await a.claim();
  await closed(place, "mch_a", {}, 2);
  await a.settle(one, "msg-2");
  await closed(place, "mch_a", {}, 1);
  isTold(await a.send(a.written()));
  await a.settle(two, "msg-3");
  await closed(place, "mch_a", {}, 0);
  assert.deepEqual((await place.open()).json, { gate: "gate-1", held: true });
  assert.equal((await a.claim()).seq, 4, "it was one gate, and it is open");
});

test("a call that a copy still has from its source counts as open in the copy, until the copy has settled it", async () => {
  const { place, a } = await setting(), inherited = await a.claim(), b = new Hand(place, "mch_b", { memory: a.memory });
  await b.settle(await b.claim(), "msg-3");
  await closed(place, "mch_b", {}, 1);
  await b.settle(inherited, null);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  await closed(place, "mch_a", { id: "gate-2" }, 1);
});

test("a copy whose first claim only told it that it is one, and then waits, has its source's call open too (derived)", async () => {
  const { place, a } = await setting(), inherited = await a.claim(), b = new Hand(place, "mch_b", { memory: a.memory });
  assert.ok((await b.send(b.written())).json.forked, "control");
  await closed(place, "mch_b", {}, 1);
  await b.settle(inherited, null);
  assert.equal((await place.gate()).json.open, 0);
});

test("a call that only the last close named counts as open", async () => {
  const { place, a } = await setting(), inherited = await a.claim(), b = new Hand(place, "mch_b", { memory: { ...a.memory, open: [] } });
  await b.call("msg-3");
  b.memory.open.push(inherited);
  await b.present();
  await closed(place, "mch_b", {}, 1);
  await b.settle(inherited, null);
  assert.equal((await place.gate()).json.open, 0);
});

test("a call that is granted here and named in a later claim counts once", async () => {
  const { place, a } = await setting(), open = await a.claim();
  await a.call("msg-3");
  await closed(place, "mch_a", {}, 1);
  await a.settle(open, "msg-2");
  assert.equal((await place.gate()).json.open, 0);
});

test("a call that has been settled stays so, also when a claim written before that names it once more", async () => {
  const { place, a } = await setting(), open = await a.claim(), claim = a.written();
  await closed(place, "mch_a", {}, 1);
  isTold(await a.send(claim));
  await a.settle(open, "msg-2");
  for (let nth = 0; nth < 2; nth++) {
    isTold(await a.send(claim));
    assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  }
});

test("a claim that began to arrive before the gate closed, and ends after it, is told to wait", async () => {
  const { place, a } = await setting(), claim = a.written(), finish = await place.slowly("mch_a", claim);
  await closed(place);
  isTold(await finish());
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  assert.equal(place.report().operations.length, 1, "nothing of it is kept");
  await place.open();
  assert.equal((await a.granted(await a.send(claim))).seq, 2);
});

test("a claim without the header that ends after the gate closed is granted, and the gate has not held", async () => {
  const { place, a } = await setting(), finish = await place.slowly("mch_a", a.written(), {});
  await closed(place);
  assert.equal((await a.granted(await finish())).seq, 2);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: false });
});

test("of claims that arrive as the gate closes, each is counted as open or told to wait", { timeout: 30_000 }, async () => {
  const { place, a } = await setting();
  for (let round = 0; round < 25; round++) {
    const id = `gate-of-round-${round}`, said: Said[] = [], claims = (many: number): Promise<unknown>[] => Array.from({ length: many }, async () => void said.push(await a.send(a.written())));
    const before = claims(4), closing = place.close("mch_a", { id }), later = claims(4), { status, text, json } = await closing;
    assert.equal(status, 200, text);
    await Promise.all([...before, ...later]);
    const granted = said.filter((one) => one.json.granted), held = (await place.gate(id)).json;
    assert.deepEqual([granted.length, held], [json.open, { gate: id, open: json.open, held: true }], `round ${round}`);
    for (const one of said) if (!granted.includes(one)) isTold(one);
    await place.open(id);
    for (const one of granted) await a.settle(await a.granted(one), `msg-${round}-${one.json.granted.seq}`);
  }
});

test("a gate that nobody closed is a 404, and so is one of another run", async () => {
  const { place } = await setting();
  await closed(place);
  for (const [id, run] of [["gate-2", "r"], ["gate-1", "another"]] as const) {
    isRefused(await place.gate(id, run), 404);
    isRefused(await place.open(id, run), 404);
  }
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true }, "the one that is closed stays so");
});

test("while the gate is closed a new claim is told to wait, as often as it is sent, and nothing of it is kept", async () => {
  const { place, a } = await setting();
  await closed(place);
  const before = place.report(), claim = a.written();
  for (let nth = 0; nth < 12; nth++) isTold(await a.send(claim));
  assert.deepEqual(place.report(), before);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true }, "it is no open call, and it did not get through");
  await place.open();
  assert.equal((await a.granted(await a.send(claim))).seq, 2, "the same claim is then granted, with the next number");
  assert.equal(place.report().operations.length, 2);
});

test("a claim that was granted before the gate closed is answered the same again", async () => {
  const { place, a } = await setting();
  const claim = a.written(), first = await a.send(claim);
  await a.granted(first);
  await closed(place, "mch_a", {}, 1);
  const again = await a.send(claim);
  assert.deepEqual([again.status, again.json.granted], [200, first.json.granted]);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: true });
});

test("settlements, closes and traces pass a closed gate", async () => {
  const { place, a } = await setting();
  const operation = await a.claim();
  await closed(place, "mch_a", {}, 1);
  const settled = await a.settle(operation, "msg-2");
  assert.deepEqual([settled.status, settled.json.settled], [200, "recorded"], settled.text);
  const present = await a.present();
  assert.deepEqual([present.status, present.json.epoch], [200, operation.epoch], present.text);
  const spans = { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] };
  assert.equal((await place.ask("mch_a", "POST", "/v1/traces", spans)).status, 200);
  assert.equal((await place.gate()).json.held, true);
  await place.open();
  place.declare(["mch_a"]);
  assert.deepEqual(place.read(), ["VERIFIED", 2, []]);
  assert.equal(place.ledger.deliveries(["mch_a"]).length, 1);
});

test("a claim that does not say it waits is granted while the gate is closed, and the gate has not held from then on", async () => {
  const { place, a } = await setting();
  await closed(place);
  const operation = await a.claim({});
  assert.equal(operation.seq, 2);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 1, held: false });
  await a.settle(operation, "msg-2");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: false }, "it stays so");
  assert.deepEqual((await place.open()).json, { gate: "gate-1", held: false });
});

test("a gate opens by itself when its time is over, and says that it has not held", async () => {
  const { place, a } = await setting(), start = performance.now();
  await closed(place, "mch_a", { for: 1_000 });
  const claim = a.written();
  let said = await a.send(claim);
  isTold(said);
  while ("wait" in said.json && performance.now() - start < 5_000) {
    await pause(50);
    said = await a.send(claim);
  }
  const took = performance.now() - start;
  assert.equal((await a.granted(said)).seq, 2);
  assert.ok(took > 950 && took < 2_000, `it was closed for ${Math.round(took)} ms`);
  assert.equal((await place.gate()).json.held, false);
  for (let nth = 0; nth < 2; nth++) assert.deepEqual((await place.open()).json, { gate: "gate-1", held: false });
});

test("a gate whose time ran out has not held, also when nobody claimed meanwhile", async () => {
  const { place } = await setting();
  await closed(place, "mch_a", { for: 1_000 });
  assert.equal((await place.gate()).json.held, true);
  await pause(1_100);
  const { status, json } = await place.gate();
  assert.deepEqual([status, json.gate, json.held], [200, "gate-1", false]);
});

test("a gate that nobody opened does not keep the next one from closing once its time is over (derived)", async () => {
  const { place } = await setting();
  await closed(place, "mch_a", { for: 1_000 });
  await pause(1_100);
  await closed(place, "mch_a", { id: "gate-2" });
  assert.deepEqual((await place.gate("gate-2")).json, { gate: "gate-2", open: 0, held: true });
});

test("a machine gets a 403 from the gate, and so does a caller that nobody knows", async () => {
  const { place } = await setting(), body = { machine: "mch_a", id: "gate-2", for: 1_000 };
  await closed(place);
  for (const [method, path, sent] of [["POST", "/forkex/gate?run=r", body], ["GET", "/forkex/gate?run=r&id=gate-1", undefined], ["DELETE", "/forkex/gate?run=r&id=gate-1", undefined]] as const) {
    for (const machine of ["mch_a", "mch_b"]) isRefused(await place.ask(machine, method, path, sent), 403);
    assert.equal((await place.askAsNobody(method, path, sent)).status, 403);
  }
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
});

test("a second gate for the same machine is refused, and the first one holds", async () => {
  const { place, a } = await setting();
  await closed(place);
  isRefused(await place.close("mch_a", { id: "gate-2" }), 409);
  isTold(await a.send(a.written()));
  isRefused(await place.gate("gate-2"), 404);
  assert.deepEqual((await place.open()).json, { gate: "gate-1", held: true });
  await closed(place, "mch_a", { id: "gate-2" });
});

test("a machine whose last claim did not say that it waits is refused, whatever the ones before said", async () => {
  const { place, a } = await setting();
  await a.call("msg-2", {});
  isRefused(await place.close("mch_a"), 409);
  isRefused(await place.gate(), 404);
  await a.call("msg-3");
  await closed(place);
});

test("a machine that has claimed nothing in this run since the service started is refused, and the sentence says so", async () => {
  const { place } = await setting();
  for (const [machine, run] of [["mch_b", "r"], ["mch_a", "another"]] as const) {
    const said = await place.close(machine, { run });
    isRefused(said, 409);
    assert.match(said.json.error, /since this service started/);
  }
  const b = new Hand(place, "mch_b");
  assert.equal((await b.claim()).seq, 1, "and it can still start");
});

test("the time of a gate is a whole number from 1,000 to 660,000, and what is malformed closes nothing", async () => {
  const { place, a } = await setting();
  for (const ms of [999, 660_001, 0, -1, 1_000.5, "1000", null, undefined]) isRefused(await place.ask(host, "POST", "/forkex/gate?run=r", { machine: "mch_a", id: "gate-1", for: ms }), 400);
  for (const body of [{ id: "gate-1", for: 1_000 }, { machine: "mch_a", for: 1_000 }, { machine: "", id: "gate-1", for: 1_000 }, { machine: "mch_a", id: "", for: 1_000 }, { machine: 7, id: "gate-1", for: 1_000 }, { machine: "mch_a", id: 7, for: 1_000 }, [], "{"]) {
    assert.equal((await place.ask(host, "POST", "/forkex/gate?run=r", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await place.ask(host, "POST", "/forkex/gate", { machine: "mch_a", id: "gate-1", for: 1_000 })).status, 400, "no run");
  await a.call("msg-2");
  for (const [nth, ms] of [1_000, 660_000].entries()) {
    await closed(place, "mch_a", { id: `gate-${nth}`, for: ms });
    await place.open(`gate-${nth}`);
  }
});

test("the calls of every process of the machine are waited for, and none of them may begin another", async () => {
  const { place, a } = await setting(), other = new Hand(place, "mch_a");
  const one = await a.claim(), two = await other.claim();
  assert.notEqual(one.epoch, two.epoch, "control: they are two processes");
  await closed(place, "mch_a", {}, 2);
  for (const process of [a, other, new Hand(place, "mch_a")]) isTold(await process.send(process.written()));
  await a.settle(one, "msg-2");
  assert.equal((await place.gate()).json.open, 1);
  await other.settle(two, "msg-3");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
});

test("a gate changes nothing for another machine, and counts none of its calls", async () => {
  const { place, a } = await setting(), b = new Hand(place, "mch_b");
  const one = await b.claim();
  await closed(place);
  assert.equal((await b.claim()).seq, 2);
  await b.settle(one, "msg-2");
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  await closed(place, "mch_b", { id: "gate-2" }, 1);
  await place.open();
  isTold(await b.send(b.written()));
  assert.equal((await a.claim()).seq, 2, "each gate is for one machine");
});

test("a gate changes nothing for another run of the same machine, and counts none of its calls", async () => {
  const { place, a } = await setting(), other = new Hand(place, "mch_a", { run: "another" });
  await other.claim();
  await closed(place);
  assert.equal((await other.claim()).seq, 2);
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  isTold(await a.send(a.written()));
});

test("the report of a run with a gate in it is the one of the same requests without", async () => {
  const reports = [];
  for (const gated of [false, true]) {
    const place = await Place.of(), a = new Hand(place, "mch_a"), written = (nth: number): object => a.written(`nonce-of-both-runs-${nth}`);
    place.declare(["mch_a"]);
    const headers: Record<string, string> = gated ? waits : {};
    const first = await a.granted(await a.send(written(1), headers));
    if (gated) await closed(place, "mch_a", {}, 1);
    await a.settle(first, "msg-1");
    const claim = written(2);
    if (gated) {
      isTold(await a.send(claim, headers));
      await place.open();
    }
    await a.settle(await a.granted(await a.send(claim, headers)), "msg-2");
    await a.present();
    reports.push(place.report());
  }
  assert.equal(reports[0]!.verdict, "VERIFIED", "control");
  assert.deepEqual(reports[1], reports[0]);
});

test("a copy of the machine that sends the waiting claim again is no longer held by its source's gate", async () => {
  const { place, a } = await setting();
  await closed(place);
  const claim = a.written(nonce());
  isTold(await a.send(claim));
  const b = new Hand(place, "mch_b", { memory: a.memory });
  const operation = await b.granted(await b.send(claim));
  assert.equal(operation.seq, 1, "it has a number of its own, in an epoch of its own");
  assert.notEqual(operation.epoch, a.memory.epoch);
  isTold(await a.send(claim));
  assert.equal((await place.gate()).json.held, true);
});
