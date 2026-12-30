// U2, U3 and U11 to U13, after the third review: the first connection opened after one was lost is its replacement, whoever opens it.
// Two orders in which that matters, and then random orders of starts, failures, openings and answers, with the settled rules as checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { VirtaxError } from "virtax";
import type { Caller } from "../src/service/server.ts";
import { askWorker, type Runtime } from "../src/service/worker.ts";

type Answer = Caller | undefined;
interface Ask { connection: Opening; end(answer: Answer | Error): void; failure?: Error; failedAt?: number; answer?: Answer; open: boolean }
interface Opening { number: number; up(): void; refuse(): void; refusal: Error; upAt?: number; refusedAt?: number; closedAt?: number; ended: boolean }
interface Lookup { name: string; startedAt: number; asks: Ask[]; end?: { answer: Answer } | { error: unknown }; endedAt?: number }

/** Lets all go on that can go on without the test. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A worker whose openings and replies the test ends. It notes when each thing happened, counted in steps of the test. */
const world = () => {
  const openings: Opening[] = [], lookups: Lookup[] = [], broken: string[] = [];
  let now = 0;
  const open = (): Promise<Runtime> => {
    const { promise, resolve, reject } = Promise.withResolvers<Runtime>(), number = openings.length + 1, before = openings.at(-1);
    if (before && before.refusedAt === undefined && before.closedAt === undefined) broken.push(`connection ${number} was opened beside ${number - 1}`);
    if (before?.refusedAt !== undefined && !lookups.some(({ startedAt }) => startedAt >= before.refusedAt!)) broken.push(`connection ${number} was opened after a refusal, and not for a new lookup`);
    const refusal = new Error(`opening ${number} was refused`);
    const opening: Opening = {
      number, refusal, ended: false,
      up: () => { opening.ended = true; opening.upAt = now; resolve(runtime); },
      refuse: () => { opening.ended = true; reject(refusal); },
    };
    // Nobody can know of a refusal before it is delivered, so that is when it counts.
    promise.catch(() => { opening.refusedAt = now; });
    const runtime: Runtime = {
      whoIs: (name) => {
        if (opening.closedAt !== undefined) broken.push(`${name} asked on connection ${number}, which was closed`);
        const { promise, resolve, reject } = Promise.withResolvers<Answer>();
        const ask: Ask = {
          connection: opening, open: true,
          end: (answer) => {
            ask.open = false;
            if (answer instanceof Error) { ask.failure = answer; ask.failedAt = now; reject(answer); } else { ask.answer = answer; resolve(answer); }
          },
        };
        lookups.find((lookup) => lookup.name === name)!.asks.push(ask);
        return promise;
      },
      close: () => {
        if (opening.closedAt !== undefined) broken.push(`connection ${number} was closed twice`);
        opening.closedAt = now;
      },
    };
    openings.push(opening);
    return promise;
  };
  const whoIs = askWorker(open);
  const start = (): Lookup => {
    const lookup: Lookup = { name: `lookup ${lookups.length + 1}`, startedAt: now, asks: [] };
    lookups.push(lookup);
    whoIs(lookup.name).then((answer) => { lookup.end = { answer }; lookup.endedAt = now; }, (error: unknown) => { lookup.end = { error }; lookup.endedAt = now; });
    return lookup;
  };
  const step = (): void => { now++; };
  return { openings, lookups, broken, start, step };
};
const away = (message: string): VirtaxError => new VirtaxError({ class: "unavailable", code: "connection-lost", message });
const caller = (name: string): Caller => ({ id: `mch_${name}` });

/** A and B have failed on connection 1, and C starts once that is closed, before A and B get to their second try. */
const withStartBetween = async () => {
  const worker = world(), a = worker.start(), b = worker.start();
  worker.openings[0]!.up();
  await settle();
  a.asks[0]!.end(away("a"));
  b.asks[0]!.end(away("b"));
  while (worker.openings[0]!.closedAt === undefined) await null;
  const c = worker.start();
  await settle();
  assert.equal(worker.openings.length, 2);
  return { ...worker, all: [a, b, c] };
};

test("a lookup that starts while others are losing their connection shares the next one with them (U2, U3)", async () => {
  const { openings, all, broken } = await withStartBetween();
  openings[1]!.up();
  await settle();
  for (const { name, asks } of all) asks.at(-1)!.end(caller(name));
  await settle();
  assert.deepEqual(all.map(({ end }) => end), all.map(({ name }) => ({ answer: caller(name) })));
  assert.deepEqual([openings.length, broken], [2, []]);
});

test("a lookup that starts while others are losing their connection shares a refused opening with them (U11)", async () => {
  const { openings, all, broken } = await withStartBetween();
  openings[1]!.refuse();
  await settle();
  for (const { name, end } of all) assert.ok(end && "error" in end && end.error === openings[1]!.refusal, `${name} did not get the refusal`);
  assert.deepEqual([openings.length, broken], [2, []]);
});

/** What the settled rules say of a lookup that has ended. */
const checkEnd = ({ name, startedAt, asks, end, endedAt }: Lookup, openings: Opening[]): void => {
  const [first, second] = asks, last = asks.at(-1);
  assert.ok(asks.length <= 2, `${name} asked ${asks.length} times`);
  if (second) assert.ok(first!.failure && second.connection.number > first!.connection.number, `${name} asked again without need`);
  if ("answer" in end!) return assert.ok(last && !last.open && !last.failure && end.answer === last.answer, `${name} got an answer that is not its own`);
  const { error } = end!;
  if (!first) return assert.ok(openings.some(({ refusal, refusedAt }) => refusal === error && refusedAt! >= startedAt), `${name} got a failure from before it began`);
  if (second) return assert.ok(error === second.failure, `${name} got an error that is not that of its second try`);
  const replacement = openings[first.connection.number];
  assert.ok(replacement, `${name} gave up before there was a replacement`);
  if (error === replacement.refusal) return;
  assert.ok(error === first.failure, `${name} got the error of another`);
  assert.ok(replacement.refusedAt !== undefined || replacement.closedAt !== undefined, `${name} gave up although the replacement had not failed`);
  const standing = openings.find(({ number, upAt, closedAt }) => number > first.connection.number && upAt! <= first.failedAt! && (closedAt === undefined || closedAt > endedAt!));
  assert.ok(!standing, `${name} gave up although connection ${standing?.number} was live`);
};
/** Once all is settled, a lookup under way waits for an answer, for the opening it began with, or for the replacement of what it lost. */
const checkWaiting = ({ name, asks }: Lookup, openings: Opening[]): void => {
  const last = asks.at(-1), latest = openings.at(-1)!;
  if (last?.open) return;
  assert.ok(!latest.ended, `${name} waits for nothing`);
  assert.ok(!last || (asks.length === 1 && latest.number === last.connection.number + 1), `${name} waits for an opening that is not its own`);
};

/** Numbers from 0 up to 1 that are the same each time for one seed. */
const randomFrom = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};

test("the rules hold in 5,000 random orders of starts, failures, openings and answers (U2, U3, U11 to U13)", async () => {
  const seen = { answeredAgain: 0, refusedTogether: 0, late: 0 };
  for (let seed = 1; seed <= 5000; seed++) {
    const random = randomFrom(seed), pick = <T>(from: T[]): T | undefined => from[Math.floor(random() * from.length)];
    const { openings, lookups, broken, start, step } = world();
    const check = (): void => {
      assert.deepEqual(broken, []);
      for (const lookup of lookups) (lookup.end ? checkEnd : checkWaiting)(lookup, openings);
    };
    const act = (starts: boolean): void => {
      const asked = pick(lookups.flatMap(({ asks }) => asks).filter((ask) => ask.open)), latest = openings.at(-1), choice = random();
      const opening = latest?.ended ? undefined : latest;
      step();
      if (starts && choice < 0.35) start();
      else if (opening && choice < 0.55) random() < 0.6 ? opening.up() : opening.refuse();
      else if (asked) asked.end(random() < 0.7 ? away(`failure at ${asked.connection.number}`) : { id: `mch_${seed}` });
      else opening?.up();
    };
    try {
      start();
      for (let nth = 0; nth < 30; nth++) {
        act(true);
        // Often nothing goes on before the next step, or only a little of it.
        const pause = random();
        if (pause < 0.3) { await settle(); check(); } else for (let turn = Math.floor(pause * 10) - 3; turn > 0; turn--) await null;
      }
      for (let nth = 0; nth < 500 && lookups.some(({ end }) => !end); nth++) { act(false); await settle(); check(); }
      assert.ok(lookups.every(({ end }) => end), "a lookup did not end");
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
    for (const { asks: [first, second], end } of lookups) {
      if (second && "answer" in end!) seen.answeredAgain++;
      if (first?.failure && !second) "error" in end! && end.error === first.failure ? seen.late++ : seen.refusedTogether++;
    }
  }
  for (const [what, times] of Object.entries(seen)) assert.ok(times > 500, `${what} came only ${times} times`);
});
