// Quiet points in the agent: a client made with `waits` says so in each claim, and waits when it is told to.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Forkex, type Outside } from "../src/client/index.ts";
import { Clock } from "./clock.ts";
import { Agent, closeAll, endsWithin, Hand, memoryOf, opener, pause, Place, until, waits, type Seen } from "./quiet-of.ts";

after(closeAll);
const bodyOf = ({ body }: Seen): { nonce: string; attempt?: number; epoch: string | null; missed: number } => JSON.parse(body);
const isClaim = (path: string): boolean => path === "/forkex/claim";
/** The first claims are told to wait, each as long as the list says. */
const waiting = (place: Place, times: readonly number[]): void => {
  place.instead = ({ path }, nth) => (isClaim(path) && nth <= times.length ? { body: { wait: times[nth - 1] } } : undefined);
};

test("a call waits as often as it is told to, begins once it is granted, and is counted once", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  // More often than a claim may be sent when its answers get lost.
  waiting(place, Array.from({ length: 20 }, () => 50));
  let began = false;
  const ended = agent.start("msg-1").then((answer) => { began = true; return answer; });
  await until("the tenth claim", () => place.of("mch_a", "claim").length >= 10);
  assert.deepEqual([agent.keys, began], [[], false], "the call has not begun");
  assert.equal(await ended, "msg-1");
  await agent.client.close();
  const claims = place.of("mch_a", "claim");
  assert.equal(claims.length, 21);
  assert.deepEqual([...new Set(claims.map((claim) => bodyOf(claim).nonce))].length, 1, "it is one claim");
  assert.deepEqual([...new Set(claims.map((claim) => bodyOf(claim).attempt))], [bodyOf(claims[0]!).attempt], "and one attempt");
  assert.ok(claims.every(({ headers }) => headers["forkex-waits"] === "1"));
  assert.equal(agent.keys.length, 1);
  assert.equal(typeof agent.keys[0], "string");
  assert.deepEqual(agent.problems, []);
  assert.deepEqual(place.read(), ["VERIFIED", 1, []]);
});

test("it asks again after the time it was told, and not before", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a")), times = [50, 400, 50, 200];
  waiting(place, times);
  await agent.start("msg-1");
  const at = place.of("mch_a", "claim").map((claim) => claim.at);
  assert.equal(at.length, times.length + 1);
  // A timer may be early by a millisecond or two, and a busy computer is late.
  for (const [nth, ms] of times.entries()) {
    const took = at[nth + 1]! - at[nth]!;
    assert.ok(took > ms - 5 && took < ms + 400, `told to wait ${ms} ms, it asked after ${Math.round(took)}`);
  }
});

test("calls that start together all wait, and each gets a number of its own", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  await agent.start("msg-0");
  const start = performance.now();
  place.instead = ({ path }) => (isClaim(path) && performance.now() - start < 600 ? { body: { wait: 50 } } : undefined);
  const calls = Promise.all(["msg-1", "msg-2", "msg-3", "msg-4"].map((answer) => agent.start(answer)));
  await pause(300);
  assert.equal(agent.keys.length, 1, "none has begun");
  assert.deepEqual(await calls, ["msg-1", "msg-2", "msg-3", "msg-4"]);
  await agent.client.close();
  assert.equal(new Set(agent.keys).size, 5);
  assert.deepEqual(agent.problems, []);
  assert.deepEqual(place.read(), ["VERIFIED", 5, []]);
});

test("close waits for a call whose claim waits, and tells the ledger after it", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  await agent.start("msg-1");
  let gated = true;
  place.instead = ({ path }) => (isClaim(path) && gated ? { body: { wait: 50 } } : undefined);
  const call = agent.start("msg-2");
  await until("the second claim", () => place.of("mch_a", "claim").length >= 2);
  const closing = agent.client.close();
  assert.equal(await endsWithin(closing, 400), false, "it is still waiting");
  assert.equal(place.of("mch_a", "present").length, 0);
  gated = false;
  assert.equal(await call, "msg-2");
  await closing;
  assert.equal(place.seen.at(-1)!.path, "/forkex/present");
  assert.deepEqual(agent.problems, []);
  assert.deepEqual(place.read(), ["VERIFIED", 2, []]);
});

test("close keeps its own limit while a claim waits (derived)", { timeout: 20_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  let gated = true;
  await agent.start("msg-1");
  place.instead = ({ path }) => (isClaim(path) && gated ? { body: { wait: 50 } } : undefined);
  const call = agent.start("msg-2");
  await until("a claim that waits", () => place.of("mch_a", "claim").length >= 3);
  const start = performance.now();
  await agent.client.close({ within: 300 });
  const took = performance.now() - start;
  assert.ok(took > 250 && took < 2_000, `it took ${Math.round(took)} ms`);
  assert.equal(agent.keys.length, 1, "the call still waits");
  gated = false;
  assert.equal(await call, "msg-2");
});

/** How often one claim is sent, and what comes of it, when the service is lost for so many of its requests, after it has waited or without. */
async function lost(told: number, away: number): Promise<{ attempts: (number | undefined)[]; keys: boolean[]; problems: number; read: unknown }> {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  await agent.start("msg-1");
  let claims = 0;
  place.instead = ({ path }) => {
    if (!isClaim(path)) return undefined;
    claims++;
    return claims <= told ? { body: { wait: 50 } } : claims <= told + away ? "drop" : undefined;
  };
  assert.equal(await agent.start("msg-2"), "msg-2", "the agent goes on");
  const second = place.of("mch_a", "claim").slice(1);
  assert.equal(new Set(second.map((claim) => bodyOf(claim).nonce)).size, 1, "it stays one claim");
  place.instead = () => undefined;
  await agent.client.close();
  return { attempts: second.slice(told).map((claim) => bodyOf(claim).attempt), keys: agent.keys.map((key) => key !== undefined), problems: agent.problems.length, read: place.read() };
}
test("when the service is lost for a moment while a claim waits, the claim goes on as one that never waited", { timeout: 30_000 }, async () => {
  const plain = await lost(0, 1);
  assert.deepEqual([plain.keys, plain.read], [[true, true], ["VERIFIED", 2, []]], "control");
  assert.deepEqual(await lost(5, 1), plain);
});
test("when the service is lost for good while a claim waits, the call runs without a claim, as one that never waited", { timeout: 60_000 }, async () => {
  const plain = await lost(0, Infinity);
  assert.deepEqual([plain.keys, plain.problems > 0], [[true, false], true], "control");
  // Any number of waits before it uses up none of its tries.
  assert.deepEqual(await lost(12, Infinity), plain);
});

test("a settlement that got no answer is sent again before each time the waiting claim asks, until it is answered", { timeout: 30_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  let away = true, gated = false;
  place.instead = ({ path }) => (path === "/forkex/settle" && away ? "drop" : isClaim(path) && gated ? { body: { wait: 60 } } : undefined);
  await agent.start("msg-1");
  gated = true;
  const from = place.seen.length, call = agent.start("msg-2"), since = (): Seen[] => place.seen.slice(from), named = (seen: Seen[]): string => seen.map(({ path }) => (isClaim(path) ? "claim" : "settle")).join(" ");
  await until("the fourth claim", () => since().filter(({ path }) => isClaim(path)).length >= 4);
  assert.match(named(since()), /^(settle )*claim( (settle )+claim){3}/, "it is sent again each time");
  away = false;
  await until("the settlement", () => since().some(({ path, answered }) => path === "/forkex/settle" && answered === 200));
  const settled = since().findIndex(({ path, answered }) => path === "/forkex/settle" && answered === 200), asked = place.of("mch_a", "claim").length;
  await until("two more claims", () => place.of("mch_a", "claim").length >= asked + 2);
  assert.match(named(since().slice(settled)), /^settle claim( claim)+$/, "and not once it is answered");
  assert.equal(new Set(place.of("mch_a", "settle").map((settle) => bodyOf(settle).nonce)).size, 1, "it is one settlement");
  gated = false;
  assert.equal(await call, "msg-2");
  await agent.client.close();
  assert.deepEqual(place.read(), ["VERIFIED", 2, []]);
});

test("a gate that waits for a call whose settlement was lost gets it while the next claim waits", { timeout: 30_000 }, async () => {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  let away = true;
  place.instead = ({ path }) => (path === "/forkex/settle" && away ? "drop" : undefined);
  await agent.start("msg-1");
  away = false;
  assert.deepEqual((await place.close("mch_a")).json, { gate: "gate-1", open: 1 });
  const call = agent.start("msg-2");
  let open = 1;
  for (const end = performance.now() + 5_000; open > 0 && performance.now() < end; await pause(25)) open = (await place.gate()).json.open;
  assert.deepEqual((await place.gate()).json, { gate: "gate-1", open: 0, held: true });
  assert.equal(agent.keys.length, 1, "the next call still waits");
  await place.open();
  assert.equal(await call, "msg-2");
  await agent.client.close();
  assert.deepEqual(place.read(), ["VERIFIED", 2, []]);
});

/** What `close` does about a claim that got no answer while its call ran, when it is told to wait so many times. */
async function closing(told: number, within?: number): Promise<{ took: number; asked: Seen[]; presents: number; problems: number; read: unknown; later: number }> {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"));
  place.declare(["mch_a"]);
  await agent.start("msg-1");
  place.instead = ({ path }) => (isClaim(path) ? "drop" : undefined);
  await agent.start("msg-2");
  assert.equal(agent.keys[1], undefined, "control: the call ran without a claim");
  const before = place.of("mch_a", "claim").length, problems = agent.problems.length;
  place.instead = ({ path }, nth) => (isClaim(path) && nth <= before + told ? { body: { wait: 100 } } : undefined);
  const start = performance.now();
  await agent.client.close(within === undefined ? undefined : { within });
  const took = performance.now() - start, asked = place.of("mch_a", "claim").slice(before);
  await pause(400);
  return { took, asked, later: place.of("mch_a", "claim").length - before - asked.length, presents: place.of("mch_a", "present").length, problems: agent.problems.length - problems, read: place.read() };
}
test("a claim that close sends again waits when it is told to, and close then ends as without the wait", { timeout: 30_000 }, async () => {
  const plain = await closing(0), waited = await closing(4);
  assert.deepEqual([plain.asked.length, plain.presents], [1, 1], "control");
  assert.deepEqual([waited.asked.length, waited.presents, waited.problems, waited.read], [5, 1, plain.problems, plain.read]);
  assert.ok(waited.took > 390, `it waited ${Math.round(waited.took)} ms`);
  assert.equal(new Set(waited.asked.map((claim) => bodyOf(claim).nonce)).size, 1);
  assert.ok(waited.asked.every(({ headers }) => headers["forkex-waits"] === "1"));
});
test("a claim that close sends again never waits beyond the time that close has", { timeout: 30_000 }, async () => {
  const { took, asked, later, problems } = await closing(Infinity, 800);
  assert.ok(asked.length >= 2, "it did wait");
  assert.ok(took > 500 && took < 1_600, `it took ${Math.round(took)} ms`);
  assert.equal(later, 0, "nothing is asked once close has ended");
  assert.ok(problems > 0, "and says that something stood in the way");
});

/**
 * A client whose time is the test's own. Each request takes no time, and each wait passes as soon as nothing else goes on.
 * Every clock that it could read follows.
 */
async function forHours(answer: (path: string, at: number) => object | undefined, within: (client: Forkex, at: () => number) => Promise<void>): Promise<{ path: string; at: number; attempt: number; header: boolean }[]> {
  const clock = new Clock(), sent: { path: string; at: number; attempt: number; header: boolean }[] = [], began = [Date.now(), performance.now()] as const, real = [Date.now, performance.now] as const;
  let drawn = 0;
  const outside = {
    send: async (url: string, body: string, headers?: Record<string, string>) => {
      const path = url.replace(/.*\/forkex\//, ""), { attempt } = JSON.parse(body);
      sent.push({ path, at: clock.now, attempt, header: headers?.["forkex-waits"] === "1" });
      const said = answer(path, clock.now);
      if (!said) throw new Error("lost");
      return { status: 200, text: JSON.stringify(said) };
    },
    random: () => `random-value-of-this-test-${++drawn}`,
    wait: clock.wait,
  };
  [Date.now, performance.now] = [() => began[0] + clock.now, () => began[1] + clock.now];
  try {
    const client = new Forkex({ url: "", run: "r", waits: true, onProblem: () => {} } as ConstructorParameters<typeof Forkex>[0], outside as Outside);
    let done = false;
    const work = within(client, () => clock.now).finally(() => { done = true; });
    assert.ok(await clock.until(() => done, 30 * 60_000), "it did not end within half an hour");
    await work;
  } finally {
    [Date.now, performance.now] = real;
  }
  return sent;
}
const minutes = 60_000;
test("a claim waits for 11 minutes in all, and then goes on as one whose answer is lost", { timeout: 60_000 }, async () => {
  const run = async (answer: (at: number) => object | undefined): Promise<{ began: number; key: boolean; sent: { at: number; attempt: number; header: boolean }[] }> => {
    let began = -1, key = true;
    const sent = await forHours((path, at) => (path === "claim" ? answer(at) : { settled: "recorded" }), async (client, at) => {
      await client.operation("chat", async (operation) => { [began, key] = [at(), operation.key !== undefined]; });
    });
    return { began, key, sent: sent.filter(({ path }) => path === "claim") };
  };
  const plain = await run(() => undefined), held = await run(() => ({ wait: 500 }));
  assert.equal(plain.key, false, "control");
  assert.equal(held.key, false, "the call runs, and without a claim");
  // The tries that follow take a moment.
  assert.ok(held.began > 11 * minutes - 1_000 && held.began < 11 * minutes + plain.began + 5_000, `it began after ${held.began} ms`);
  assert.ok(held.sent.every(({ header }) => header), "each claim says that it waits");
  const later = held.sent.filter(({ attempt }) => attempt > 1);
  assert.ok(later.every(({ at }) => at > 11 * minutes - 1_000), "until then it is one attempt");
  assert.equal(Math.max(...held.sent.map(({ attempt }) => attempt)), Math.max(...plain.sent.map(({ attempt }) => attempt)), "and it is tried as often as any lost claim");
});
test("a claim that is granted after ten minutes is granted (derived)", { timeout: 60_000 }, async () => {
  let key: string | undefined, began = 0;
  await forHours((path, at) => (path !== "claim" ? { settled: "recorded" } : at < 10 * minutes ? { wait: 500 } : { granted: { epoch: "r/mch_a/0123456789abcdef01234567", seq: 1 } }), async (client, at) => {
    await client.operation("chat", async (operation) => { [key, began] = [operation.key, at()]; });
  });
  assert.ok(key?.startsWith("r/mch_a/0123456789abcdef01234567#1"));
  assert.ok(began >= 10 * minutes && began < 10 * minutes + 2_000);
});

/** A machine that made one call, whose gate is closed, and whose second call has been told to wait. */
async function heldBack() {
  const place = await Place.of();
  let machine = "mch_a";
  const agent = new Agent(await place.relay(() => machine));
  place.declare(["mch_a"]);
  await agent.start("msg-1");
  assert.equal((await place.close("mch_a")).status, 200, "the gate closes");
  const provider = opener(), call = agent.start("msg-2", provider.done);
  await until("a claim that waits", () => place.of("mch_a", "claim").length >= 3);
  const claim = place.of("mch_a", "claim").at(-1)!.body;
  assert.equal(agent.keys.length, 1, "the call has not begun");
  return { place, agent, call, provider, claim, memory: memoryOf(place, "mch_a"), wakeIn: (copy: string) => { machine = copy; } };
}
test("a copy made while a claim waits sends it again: both get a number of their own, and the run is VERIFIED", { timeout: 20_000 }, async () => {
  const { place, agent, call, provider, claim, memory } = await heldBack(), at = Date.now();
  await pause(5);
  place.declare(["mch_b", "mch_a", at]);
  // The copy, by hand. Its source is the real client.
  const copy = new Hand(place, "mch_b", { memory }), own = await copy.granted(await copy.send(claim));
  await copy.settle(own, "msg-3");
  await copy.present();
  assert.equal(agent.keys.length, 1, "the source still waits");
  assert.deepEqual((await place.open()).json, { gate: "gate-1", held: true });
  provider.end();
  assert.equal(await call, "msg-2");
  await agent.client.close();
  assert.ok(agent.keys[1]!.startsWith(`${memory.epoch}#2`) && own.epoch !== memory.epoch);
  assert.deepEqual(agent.problems, []);
  assert.deepEqual(place.read(), ["VERIFIED", 3, []]);
});
test("a client that wakes in a copy while its claim waits goes on there, and the run is VERIFIED", { timeout: 20_000 }, async () => {
  const { place, agent, call, provider, claim, memory, wakeIn } = await heldBack(), at = Date.now();
  await pause(5);
  place.declare(["mch_b", "mch_a", at]);
  wakeIn("mch_b");
  provider.end();
  assert.equal(await call, "msg-2", "no gate is closed for the copy");
  await agent.client.close();
  // The source, by hand.
  const source = new Hand(place, "mch_a", { memory });
  assert.equal((await source.send(claim)).json.wait > 0, true, "the source still waits");
  await place.open();
  const own = await source.granted(await source.send(claim));
  assert.deepEqual(own, { epoch: memory.epoch, seq: 2 });
  await source.settle(own, "msg-3");
  await source.present();
  assert.ok(agent.keys[1] !== undefined && !agent.keys[1].startsWith(`${memory.epoch}#`), "the copy's key is its own");
  assert.deepEqual(agent.problems, []);
  assert.deepEqual(place.read(), ["VERIFIED", 3, []]);
});

test("without `waits` a call goes through a closed gate as today", { timeout: 20_000 }, async () => {
  const place = await Place.of(), hand = new Hand(place, "mch_a"), agent = new Agent(await place.relay("mch_a"), {});
  await hand.call("msg-1", waits);
  assert.equal((await place.close("mch_a")).status, 200);
  assert.equal(await agent.start("msg-2"), "msg-2");
  assert.equal(place.of("mch_a", "claim").length, 1);
  assert.equal((await place.gate()).json.held, false);
  assert.deepEqual(agent.problems, []);
});
