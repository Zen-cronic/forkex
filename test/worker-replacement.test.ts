// U11, decided after review: the lookups that failed on one connection share one replacement, however that ends. One that fails there
// later uses a newer connection if there is one, and opens none. The worker is a stand-in whose openings and replies the test ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { VirtaxError } from "virtax";
import type { Caller } from "../src/service/server.ts";
import { askWorker, type Runtime } from "../src/service/worker.ts";

type Answer = Caller | undefined;
const away = (message: string): VirtaxError => new VirtaxError({ class: "unavailable", code: "connection-lost", message });
const caller = (address: string): Caller => ({ id: `mch_${address}`, labels: {} });
const settle = async (): Promise<void> => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)); };

/** Every opening and every reply stays under way until the test ends it. */
const heldWorker = () => {
  const openings: { up(): void; refuse(error: Error): void; closed: number; asks: Map<string, PromiseWithResolvers<Answer>> }[] = [];
  const open = (): Promise<Runtime> => {
    const { promise, resolve, reject } = Promise.withResolvers<Runtime>(), asks = new Map<string, PromiseWithResolvers<Answer>>();
    const opening = { up: () => resolve(runtime), refuse: reject, closed: 0, asks };
    const runtime: Runtime = {
      whoIs: (address) => { const ask = Promise.withResolvers<Answer>(); asks.set(address, ask); return ask.promise; },
      close: () => { opening.closed++; },
    };
    openings.push(opening);
    return promise;
  };
  return { open, openings };
};
const endOf = (ask: Promise<Answer>): Promise<{ answer: Answer } | { error: unknown }> => ask.then((answer) => ({ answer }), (error: unknown) => ({ error }));

const addresses = Array.from({ length: 20 }, (_, nth) => `10.0.0.${nth + 2}`);
const paces: [string, () => Promise<void>][] = [
  ["together", async () => {}],
  ["a moment apart", async () => { for (let step = 0; step < 3; step++) await null; }],
  ["each after the one before it was dealt with", settle],
];
for (const [when, pause] of paces) {
  test(`20 lookups that failed on one connection share one replacement that opens and then fails, their failures coming ${when} (U11)`, async () => {
    let openings = 0;
    const failures = new Map(addresses.map((address) => [address, away(address)])), held = new Map<string, PromiseWithResolvers<Answer>>(), again = away("again");
    const whoIs = askWorker(async () => {
      const first = ++openings === 1;
      return {
        whoIs: (address) => {
          if (!first) return Promise.reject(again);
          const ask = Promise.withResolvers<Answer>();
          held.set(address, ask);
          return ask.promise;
        },
        close: () => {},
      };
    });
    const ends = addresses.map((address) => endOf(whoIs(address)));
    await settle();
    for (const address of addresses) { held.get(address)!.reject(failures.get(address)); await pause(); }
    for (const [nth, end] of (await Promise.all(ends)).entries()) {
      assert.ok("error" in end && [failures.get(addresses[nth]!), again].includes(end.error as VirtaxError), `lookup ${nth + 1} did not end in a failure of its own`);
    }
    assert.equal(openings, 2);
    await assert.rejects(whoIs("10.0.1.1"), again);
    assert.equal(openings, 4, "a lookup that begins new opens at once, and has one replacement");
  });
}

/** A and B wait on connection 1. A fails, its replacement is refused, and C begins and opens the third. */
const withThirdUnderWay = async () => {
  const worker = heldWorker(), whoIs = askWorker(worker.open), a = endOf(whoIs("a")), b = endOf(whoIs("b"));
  worker.openings[0]!.up();
  await settle();
  worker.openings[0]!.asks.get("a")!.reject(away("a"));
  await settle();
  const refused = new Error("the second opening was refused");
  worker.openings[1]!.refuse(refused);
  assert.deepEqual(await a, { error: refused });
  const c = endOf(whoIs("c"));
  await settle();
  assert.equal(worker.openings.length, 3);
  return { ...worker, b, c, own: away("b") };
};

test("a lookup gets its own error, not that of an opening that began later for another (U11)", async () => {
  const { openings, b, c, own } = await withThirdUnderWay(), refused = new Error("the third opening was refused");
  openings[0]!.asks.get("b")!.reject(own);
  await settle();
  openings[2]!.refuse(refused);
  const [ofB, ofC] = await Promise.all([b, c]);
  assert.ok("error" in ofB && ofB.error === own, "B got an error that was not its own");
  assert.ok("error" in ofC && ofC.error === refused, "C did not get the error of its opening");
  assert.equal(openings.length, 3);
});

test("a lookup that fails late is answered on a newer connection that stands (U11)", async () => {
  const { openings, b, c, own } = await withThirdUnderWay();
  openings[2]!.up();
  await settle();
  openings[0]!.asks.get("b")!.reject(own);
  await settle();
  for (const address of ["b", "c"]) openings[2]!.asks.get(address)!.resolve(caller(address));
  assert.deepEqual(await Promise.all([b, c]), [{ answer: caller("b") }, { answer: caller("c") }]);
  assert.deepEqual(openings.map(({ closed }) => closed), [1, 0, 0]);
});

test("a lookup that fails late, when no newer connection stands, ends in its own error and opens nothing (U11)", async () => {
  const { openings, b, c, own } = await withThirdUnderWay();
  openings[2]!.refuse(new Error("the third opening was refused"));
  await c;
  openings[0]!.asks.get("b")!.reject(own);
  const end = await b;
  assert.ok("error" in end && end.error === own);
  assert.equal(openings.length, 3);
});

test("a lookup that fails late does not wait for an opening that another started (U11)", async () => {
  const { openings, b, c, own } = await withThirdUnderWay();
  openings[0]!.asks.get("b")!.reject(own);
  const end = await Promise.race([b, settle()]);
  assert.ok(end && "error" in end && end.error === own, "B is still under way");
  openings[2]!.up();
  await settle();
  openings[2]!.asks.get("c")!.resolve(caller("c"));
  assert.deepEqual(await c, { answer: caller("c") });
  assert.equal(openings.length, 3);
});
