// U1 to U6: the host service asks its worker who a machine is, and gets an answer again as soon as the worker is back.
// The worker is a stand-in that records what was opened, asked and closed. The test with the SDK's own connection has a real one, on a socket.
// U11 to U13, at the end: the asks that waited on one connection share one attempt at the next, also when it fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { failed, hostServiceRuntime, VirtaxError, type Failure } from "virtax";
import type { Caller } from "../src/service/server.ts";
import { askWorker, type Runtime } from "../src/service/worker.ts";

type Answer = Caller | undefined;
type Reply = (address: string) => Promise<Answer>;
interface Connection { asked: string[]; askedAfterClose: string[]; closed: number }
interface Held { address: string; answer(caller: Answer): void; fail(error: Error): void }

const away = (message = "the worker cannot be reached"): VirtaxError => new VirtaxError({ class: "unavailable", code: "api-unreachable", message });
const machineAt = (address: string): Caller => ({ id: `mch_${address.replaceAll(".", "_")}`, labels: { "forkex.run": "run-1" } });
const addresses = Array.from({ length: 20 }, (_, nth) => `10.0.0.${nth + 2}`);
const here = "10.0.0.2", there = "10.0.0.3", elsewhere = "10.0.0.4";

const answers: Reply = async (address) => machineAt(address);
const failsWith = (error: Error): Reply => async () => { throw error; };
/** Asks that stay under way until the test ends them, in any order. */
const holds = (): { reply: Reply; held: Held[]; of(address: string): Held } => {
  const held: Held[] = [];
  return {
    held,
    reply: (address) => new Promise((resolve, reject) => { held.push({ address, answer: resolve, fail: reject }); }),
    of: (address) => held.find((ask) => ask.address === address) ?? assert.fail(`${address} was not asked here`),
  };
};

/** Each opening takes the next plan: how that connection replies, or the error the opening fails with. */
const workerWith = (...plans: (Reply | Error)[]) => {
  const connections: Connection[] = [];
  let openings = 0;
  const open = async (): Promise<Runtime> => {
    const plan = plans[openings++];
    if (plan === undefined) throw new Error(`opening ${openings} was one too many`);
    if (plan instanceof Error) throw plan;
    const connection: Connection = { asked: [], askedAfterClose: [], closed: 0 };
    connections.push(connection);
    return {
      whoIs: (address) => {
        (connection.closed ? connection.askedAfterClose : connection.asked).push(address);
        return plan(address);
      },
      close: () => { connection.closed++; },
    };
  };
  return {
    open, connections,
    get openings() { return openings; },
    get closed() { return connections.map(({ closed }) => closed); },
    get asked() { return connections.map(({ asked }) => asked); },
    get askedAfterClose() { return connections.flatMap(({ askedAfterClose }) => askedAfterClose); },
  };
};

/** Lets all go on that can go on without time passing. */
const settle = async (): Promise<void> => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)); };
/** How an ask ended. The error is kept as it is, so a test can tell the same one from a copy. */
type End = { answer: Answer } | { error: unknown } | "under way";
const endOf = (ask: Promise<Answer>): { now(): Promise<End> } => {
  let end: End = "under way";
  ask.then((answer) => { end = { answer }; }, (error: unknown) => { end = { error }; });
  return { now: async () => { await settle(); return end; } };
};
const assertFailedWith = (end: End, error: Error): void => {
  assert.ok(typeof end === "object" && "error" in end, "the ask did not end in a failure");
  assert.ok(end.error === error, `another failure came: ${end.error}`);
};

test("one connection serves every ask while the worker answers (U1)", async () => {
  const worker = workerWith(answers), whoIs = askWorker(worker.open);
  for (const address of addresses) assert.deepEqual(await whoIs(address), machineAt(address));
  await Promise.all(addresses.map((address) => whoIs(address)));
  assert.equal(worker.openings, 1);
  assert.deepEqual(worker.asked, [[...addresses, ...addresses]]);
  assert.deepEqual(worker.closed, [0]);
});

test("asks made before the connection is open wait for that one connection (U1)", async () => {
  const worker = workerWith(answers);
  let letOpen = (): void => {};
  const gate = new Promise<void>((resolve) => { letOpen = resolve; });
  const whoIs = askWorker(async () => { await gate; return worker.open(); });
  const early = whoIs(here), later = (await settle(), whoIs(there));
  letOpen();
  assert.deepEqual(await Promise.all([early, later]), [machineAt(here), machineAt(there)]);
  assert.equal(worker.openings, 1);
});

test("an answer is handed on unchanged, and nobody is an answer (U1)", async () => {
  const caller = machineAt(here), replies: Record<string, Answer> = { [here]: caller, [there]: undefined, [elsewhere]: { id: "mch_bare" } };
  const worker = workerWith(async (address) => replies[address]), whoIs = askWorker(worker.open);
  assert.equal(await whoIs(here), caller);
  assert.equal(await whoIs(there), undefined);
  assert.deepEqual(await whoIs(elsewhere), { id: "mch_bare" });
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [1, [[here, there, elsewhere]], [0]]);
});

test("an ask that cannot reach the worker is made once more on a new connection, which then stays (U2)", async () => {
  const worker = workerWith(failsWith(away()), answers), whoIs = askWorker(worker.open);
  assert.deepEqual(await whoIs(here), machineAt(here));
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [2, [[here], [here]], [1, 0]]);
  assert.deepEqual(await whoIs(there), machineAt(there));
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [2, [[here], [here, there]], [1, 0]]);
});

test("a connection that has answered before is replaced too, once the worker cannot be reached (U2)", async () => {
  let gone = false;
  const worker = workerWith(async (address) => { if (gone) throw away(); return machineAt(address); }, answers), whoIs = askWorker(worker.open);
  await whoIs(here);
  gone = true;
  assert.deepEqual(await whoIs(there), machineAt(there));
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [2, [[here, there], [there]], [1, 0]]);
});

test("nobody is an answer on the new connection too (U2, U6)", async () => {
  const worker = workerWith(failsWith(away()), async () => undefined), whoIs = askWorker(worker.open);
  assert.equal(await whoIs(here), undefined);
  assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]]);
});

test("every failure of the class unavailable gets a new connection, whatever its code (U2)", async () => {
  const failures: Failure[] = [
    { class: "unavailable", code: "connection-lost", message: "the connection was lost" },
    { class: "unavailable", code: "timed-out", message: "no answer in time" },
    { class: "unavailable", code: "no-leader", message: "no control node is leading right now" },
    { class: "unavailable", code: "not-known-yet", proposed: true, message: "some new reason" },
  ];
  for (const failure of failures) {
    const worker = workerWith(failsWith(new VirtaxError(failure)), answers);
    assert.deepEqual(await askWorker(worker.open)(here), machineAt(here), failure.code);
    assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]], failure.code);
  }
});

test("a second failure reaches the caller, and the next ask opens a new connection and is answered (U2)", async () => {
  const first = away("first"), second = away("second");
  const worker = workerWith(failsWith(first), failsWith(second), answers), whoIs = askWorker(worker.open);
  assertFailedWith(await endOf(whoIs(here)).now(), second);
  assert.deepEqual([worker.openings, worker.asked], [2, [[here], [here]]]);
  assert.deepEqual(await whoIs(there), machineAt(there));
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [3, [[here], [here], [there]], [1, 1, 0]]);
});

test("however long the worker was away, the first ask after its return is answered with no pause (U2)", async (t) => {
  // The clock stands still, so an ask that waited for a timer would never end.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let back = false;
  const reply: Reply = async (address) => { if (!back) throw away(); return machineAt(address); };
  const worker = workerWith(...Array.from({ length: 100 }, () => reply)), whoIs = askWorker(worker.open);
  for (let nth = 0; nth < 30; nth++) {
    const end = await endOf(whoIs(here)).now();
    assert.ok(typeof end === "object" && "error" in end && failed(end.error, "unavailable"), `ask ${nth + 1} did not end in the worker's failure`);
  }
  back = true;
  assert.deepEqual(await endOf(whoIs(here)).now(), { answer: machineAt(here) });
  assert.deepEqual(worker.closed, [...worker.closed.slice(1).map(() => 1), 0], "all but the last are closed, once each");
});

test("asks that fail together share one new connection (U3)", async () => {
  const worker = workerWith(failsWith(away()), answers), whoIs = askWorker(worker.open);
  assert.deepEqual(await Promise.all(addresses.map((address) => whoIs(address))), addresses.map(machineAt));
  assert.equal(worker.openings, 2);
  assert.deepEqual(worker.asked.map((asked) => asked.toSorted()), [addresses.toSorted(), addresses.toSorted()]);
  assert.deepEqual(worker.closed, [1, 0]);
});

test("asks that fail one after another on one connection share one new connection (U3)", async () => {
  const old = holds(), worker = workerWith(old.reply, answers), whoIs = askWorker(worker.open);
  const ends = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  // Each failure comes after the one before it has been dealt with, new connection included.
  for (const address of addresses) { old.of(address).fail(away()); await settle(); }
  for (const [nth, address] of addresses.entries()) assert.deepEqual(await ends[nth]?.now(), { answer: machineAt(address) });
  assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]]);
});

test("asks that fail together twice all get the second failure, and the next ones share a third connection (U3)", async () => {
  const second = away("second"), worker = workerWith(failsWith(away("first")), failsWith(second), answers), whoIs = askWorker(worker.open);
  const ends = addresses.map((address) => endOf(whoIs(address)));
  for (const end of ends) assertFailedWith(await end.now(), second);
  assert.equal(worker.openings, 2);
  assert.deepEqual(await Promise.all(addresses.map((address) => whoIs(address))), addresses.map(machineAt));
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 1, 0]]);
});

test("an ask under way on the old connection still gets the answer that comes there (U3, U6)", async () => {
  const old = holds(), worker = workerWith(old.reply, answers), whoIs = askWorker(worker.open);
  const slow = endOf(whoIs(here)), cut = endOf(whoIs(there));
  await settle();
  old.of(there).fail(away());
  assert.deepEqual(await cut.now(), { answer: machineAt(there) });
  assert.equal(await slow.now(), "under way");
  old.of(here).answer({ id: "mch_from_the_old_one" });
  assert.deepEqual(await slow.now(), { answer: { id: "mch_from_the_old_one" } });
  assert.deepEqual(worker.asked, [[here, there], [there]]);
  assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]]);
});

test("a late failure on the old connection leaves the one in use open, with its asks (U3)", async () => {
  const old = holds(), fresh = holds(), worker = workerWith(old.reply, fresh.reply), whoIs = askWorker(worker.open);
  const late = endOf(whoIs(here)), cut = endOf(whoIs(there));
  await settle();
  old.of(there).fail(away());
  await settle();
  const other = endOf(whoIs(elsewhere));
  await settle();
  old.of(here).fail(away());
  await settle();
  assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]]);
  assert.deepEqual(worker.asked, [[here, there], [there, elsewhere, here]]);
  for (const { address, answer } of fresh.held) answer(machineAt(address));
  assert.deepEqual([await late.now(), await cut.now(), await other.now()], [here, there, elsewhere].map((address) => ({ answer: machineAt(address) })));
  assert.deepEqual([worker.openings, worker.closed], [2, [1, 0]]);
});

test("a failure on a connection two back closes nothing and opens nothing (U3)", async () => {
  const oldest = holds(), worker = workerWith(oldest.reply, failsWith(away("second")), answers), whoIs = askWorker(worker.open);
  const late = endOf(whoIs(here)), cut = endOf(whoIs(there));
  await settle();
  oldest.of(there).fail(away("first"));
  await cut.now();
  await whoIs(elsewhere);
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 1, 0]]);
  oldest.of(here).fail(away("late"));
  assert.deepEqual(await late.now(), { answer: machineAt(here) });
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [3, [[here, there], [there], [elsewhere, here]], [1, 1, 0]]);
});

test("an ask first made on the new connection has a second try of its own when that one fails too (U2, U3)", async () => {
  const old = holds(), fresh = holds(), second = away("second"), worker = workerWith(old.reply, fresh.reply, answers), whoIs = askWorker(worker.open);
  const twice = endOf(whoIs(here));
  await settle();
  old.of(here).fail(away("first"));
  await settle();
  const once = endOf(whoIs(there));
  await settle();
  for (const { fail } of fresh.held) fail(second);
  assertFailedWith(await twice.now(), second);
  assert.deepEqual(await once.now(), { answer: machineAt(there) });
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [3, [[here], [here, there], [there]], [1, 1, 0]]);
});

test("no ask is made on a connection that is closed (U3)", async () => {
  // Every connection fails its first ask and answers the ones after it.
  const failsOnce = (): Reply => { let first = true; return async (address) => { if (first) { first = false; throw away(); } return machineAt(address); }; };
  const worker = workerWith(...Array.from({ length: 200 }, failsOnce)), whoIs = askWorker(worker.open);
  for (let round = 0; round < 5; round++) await Promise.allSettled(addresses.map((address) => whoIs(address)));
  assert.deepEqual(worker.askedAfterClose, []);
  assert.ok(worker.closed.every((times) => times <= 1), `closed: ${worker.closed}`);
});

const otherFailures: [string, Error][] = [
  ["invalid", new VirtaxError({ class: "invalid", code: "refused", message: "not an address" })],
  ["missing", new VirtaxError({ class: "missing", code: "nothing-listens", message: "nothing listens there" })],
  ["conflict", new VirtaxError({ class: "conflict", code: "not-ready", message: "not ready" })],
  ["exhausted", new VirtaxError({ class: "exhausted", code: "too-many-waiting", message: "too many are waiting" })],
  ["forbidden", new VirtaxError({ class: "forbidden", code: "unproven", message: "who asks is not proven" })],
  ["a plain error", new TypeError("a mistake in the program")],
  ["a plain error that speaks of unavailable", Object.assign(new Error("14 UNAVAILABLE: no connection"), { code: 14 })],
];
for (const [what, error] of otherFailures) {
  test(`any other failure reaches the caller unchanged, and the connection stays: ${what} (U4)`, async () => {
    const worker = workerWith(async (address) => { if (address === here) throw error; return machineAt(address); }), whoIs = askWorker(worker.open);
    assertFailedWith(await endOf(whoIs(here)).now(), error);
    assert.deepEqual(await whoIs(there), machineAt(there));
    assert.deepEqual([worker.openings, worker.asked, worker.closed], [1, [[here, there]], [0]]);
  });
}

test("any other failure on the new connection reaches the caller, and that connection stays (U4)", async () => {
  const refused = new VirtaxError({ class: "forbidden", code: "unproven", message: "who asks is not proven" });
  const worker = workerWith(failsWith(away()), async (address) => { if (address === here) throw refused; return machineAt(address); }), whoIs = askWorker(worker.open);
  assertFailedWith(await endOf(whoIs(here)).now(), refused);
  assert.deepEqual(await whoIs(there), machineAt(there));
  assert.deepEqual([worker.openings, worker.asked, worker.closed], [2, [[here], [here, there]], [1, 0]]);
});

for (const [what, error] of [["a plain error", new Error("no config")], ["a worker that cannot be reached", away("not at the opening")]] as const) {
  test(`an opening that fails reaches the caller, and the next ask opens again: ${what} (U5)`, async () => {
    const worker = workerWith(error, answers), whoIs = askWorker(worker.open);
    assertFailedWith(await endOf(whoIs(here)).now(), error);
    assert.equal(worker.openings, 1);
    assert.deepEqual(await whoIs(there), machineAt(there));
    assert.deepEqual([worker.openings, worker.asked, worker.closed], [2, [[there]], [0]]);
  });

  test(`the opening of the new connection can fail as well, and the next ask opens again: ${what} (U5)`, async () => {
    const worker = workerWith(failsWith(away("the ask")), error, answers), whoIs = askWorker(worker.open);
    assertFailedWith(await endOf(whoIs(here)).now(), error);
    assert.deepEqual([worker.openings, worker.closed], [2, [1]]);
    assert.deepEqual(await whoIs(there), machineAt(there));
    assert.deepEqual([worker.openings, worker.asked, worker.closed], [3, [[here], [there]], [1, 0]]);
  });
}

test("asks that wait for one opening all get its failure (U3, U5)", async () => {
  const error = new Error("no config"), worker = workerWith(failsWith(away()), error, answers), whoIs = askWorker(worker.open);
  const ends = addresses.map((address) => endOf(whoIs(address)));
  for (const end of ends) assertFailedWith(await end.now(), error);
  assert.deepEqual([worker.openings, worker.closed], [2, [1]]);
  assert.deepEqual(await Promise.all(addresses.map((address) => whoIs(address))), addresses.map(machineAt));
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 0]]);
});

test("an earlier answer is never given again: not for a worker that is away, and not for an address that moved (U6)", async () => {
  let reply: Reply = answers;
  const now: Reply = (address) => reply(address);
  const worker = workerWith(...Array.from({ length: 10 }, () => now)), whoIs = askWorker(worker.open);
  assert.deepEqual(await whoIs(here), machineAt(here));
  const gone = away();
  reply = failsWith(gone);
  assertFailedWith(await endOf(whoIs(here)).now(), gone);
  reply = async () => ({ id: "mch_new_owner" });
  assert.deepEqual(await whoIs(here), { id: "mch_new_owner" });
  reply = async () => undefined;
  assert.equal(await whoIs(here), undefined);
});

test("with the SDK's own connection, the first ask after the worker is back is answered (U1, U2, U6)", { timeout: 30_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "forkex-worker-")), socket = join(scratch, "worker.sock"), config = join(scratch, "config.json");
  writeFileSync(config, "{}");
  const definition = loadSync("virtax/cluster/hosted.proto", { includeDirs: [fileURLToPath(new URL("../proto", import.meta.resolve("virtax")))], keepCase: true });
  const service = definition["virtax.cluster.Hosted"] as grpc.ServiceDefinition;
  const machine = { id: "mch_1", labels: { "forkex.run": "run-1" }, shape: { cpus: 1, memory: 2 ** 28 }, made: { seconds: 1 } };
  const start = async (): Promise<grpc.Server> => {
    const server = new grpc.Server();
    server.addService(service, {
      WhoIs: ({ request }: { request: { address: string } }, reply: grpc.sendUnaryData<object>) =>
        request.address === here ? reply(null, machine) : reply({ code: grpc.status.NOT_FOUND, details: "no such caller" }),
    });
    await new Promise<void>((resolve, reject) => server.bindAsync(`unix://${socket}`, grpc.ServerCredentials.createInsecure(), (error) => (error ? reject(error) : resolve())));
    return server;
  };
  const opened: Runtime[] = [];
  const whoIs = askWorker(async () => {
    const runtime = await hostServiceRuntime({ args: ["--listen=127.0.0.1:0", `--config=${config}`, `--worker=${socket}`] });
    opened.push(runtime);
    return runtime;
  });
  let server = await start();
  try {
    const known = await whoIs(here);
    assert.deepEqual([known?.id, known?.labels], [machine.id, machine.labels]);
    assert.equal(await whoIs(there), undefined);
    assert.equal(opened.length, 1);
    for (let outage = 1; outage <= 2; outage++) {
      server.forceShutdown();
      for (let nth = 0; nth < 5; nth++) await assert.rejects(whoIs(here), (error) => failed(error, "unavailable"));
      server = await start();
      assert.deepEqual(await whoIs(here), known, `outage ${outage}`);
      assert.equal(await whoIs(there), undefined);
    }
  } finally {
    server.forceShutdown();
    for (const runtime of opened) runtime.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

const refused = new Error("the opening was refused");
/** The failures of the asks that wait on a connection come in order, each this long after the one before it. */
const apart: [string, () => Promise<void>][] = [
  ["right after one another", async () => {}],
  ["a moment apart", async () => { for (let step = 0; step < 3; step++) await null; }],
  ["each after the one before it was dealt with", settle],
];
/** An ask that shared the attempt ends in a failure that happened: its own, or the opening's. */
const assertAllFailed = async (ends: { now(): Promise<End> }[], happened: Error[]): Promise<void> => {
  for (const [nth, each] of ends.entries()) {
    const end = await each.now();
    assert.ok(typeof end === "object" && "error" in end, `ask ${nth + 1} did not end in a failure: ${end === "under way" ? end : "it was answered"}`);
    assert.ok(happened.includes(end.error as Error), `ask ${nth + 1} got a failure that never happened: ${end.error}`);
  }
};

for (const [when, pause] of apart) {
  test(`20 asks that waited on one connection share one refused opening, their failures coming ${when} (U11)`, async () => {
    const old = holds(), lost = away("lost"), worker = workerWith(old.reply, ...addresses.map(() => refused)), whoIs = askWorker(worker.open);
    const ends = addresses.map((address) => endOf(whoIs(address)));
    await settle();
    for (const address of addresses) { old.of(address).fail(lost); await pause(); }
    await assertAllFailed(ends, [lost, refused]);
    assert.equal(worker.openings, 2);
    assert.deepEqual(worker.closed, [1]);
  });
}

test("asks whose failures come during the refused opening and after it share it too (U11)", async () => {
  const old = holds(), lost = away("lost");
  let openings = 0, refuse = (): void => {};
  const whoIs = askWorker(async () => {
    if (++openings === 1) return { whoIs: old.reply, close: () => {} };
    if (openings === 2) await new Promise<void>((resolve) => { refuse = resolve; });
    throw refused;
  });
  const ends = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  for (const address of addresses.slice(0, 10)) { old.of(address).fail(lost); await settle(); }
  assert.equal(openings, 2);
  refuse();
  await settle();
  for (const address of addresses.slice(10)) { old.of(address).fail(lost); await settle(); }
  await assertAllFailed(ends, [lost, refused]);
  assert.equal(openings, 2);
});

test("asks that waited on the connection opened after a refused one share one attempt as well (U11, derived)", async () => {
  const third = holds(), lost = away("lost"), worker = workerWith(failsWith(lost), refused, third.reply, ...addresses.map(() => refused)), whoIs = askWorker(worker.open);
  assertFailedWith(await endOf(whoIs(here)).now(), refused);
  const ends = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  assert.equal(worker.openings, 3);
  for (const address of addresses) { third.of(address).fail(lost); await settle(); }
  await assertAllFailed(ends, [lost, refused]);
  assert.deepEqual([worker.openings, worker.closed], [4, [1, 1]]);
});

test("after the refused opening, an ask that begins later opens again at once and is answered (U12)", async (t) => {
  // The clock stands still, so an ask that waited for a timer would never end.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const old = holds(), worker = workerWith(old.reply, refused, answers), whoIs = askWorker(worker.open);
  const waiting = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  for (const address of addresses) old.of(address).fail(away());
  for (const end of waiting) await end.now();
  assert.deepEqual(await endOf(whoIs(here)).now(), { answer: machineAt(here) });
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 0]]);
});

test("each later ask opens again, however many openings were refused before it (U12)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const worker = workerWith(failsWith(away()), ...addresses.map(() => refused), answers), whoIs = askWorker(worker.open);
  for (const [nth, address] of addresses.entries()) {
    assertFailedWith(await endOf(whoIs(address)).now(), refused);
    assert.equal(worker.openings, nth + 2);
  }
  assert.deepEqual(await endOf(whoIs(here)).now(), { answer: machineAt(here) });
});

test("a later ask opens again while others still wait on the lost connection, and their failures open and close nothing (U11, U12, derived)", async () => {
  const old = holds(), worker = workerWith(old.reply, refused, answers), whoIs = askWorker(worker.open);
  const ends = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  old.of(here).fail(away());
  assertFailedWith((await ends[0]?.now()) ?? "under way", refused);
  assert.deepEqual(await endOf(whoIs("10.0.1.1")).now(), { answer: machineAt("10.0.1.1") });
  for (const address of addresses.slice(1)) { old.of(address).fail(away()); await settle(); }
  for (const end of ends) assert.notEqual(await end.now(), "under way");
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 0]]);
});

test("once the worker is back after a refused opening, one connection serves every ask again (U13)", async () => {
  const old = holds(), worker = workerWith(old.reply, refused, answers), whoIs = askWorker(worker.open);
  const waiting = addresses.map((address) => endOf(whoIs(address)));
  await settle();
  for (const address of addresses) old.of(address).fail(away());
  for (const end of waiting) await end.now();
  assert.deepEqual(await Promise.all(addresses.map((address) => whoIs(address))), addresses.map(machineAt));
  for (const address of addresses) assert.deepEqual(await whoIs(address), machineAt(address));
  assert.deepEqual([worker.openings, worker.closed], [3, [1, 0]]);
});
