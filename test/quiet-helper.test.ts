// Quiet points in the orchestrator: `run.point` and `run.fork` with `quiet` capture a machine when none of its calls is
// under way. The service and the ledger are the real ones, and the cluster is in memory.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { caught, closeAll, Cluster, endsWithin, Hand, host, pause, Place, runOn, until, type Operation, type QuietRun } from "./quiet-of.ts";

after(closeAll);
const quiet = { quiet: { within: 5_000 } };
/** A source that has made one call and says that it waits, with as many calls under way as are asked for. */
async function setting(calls = 0) {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), agent = new Hand(place, "mch_a"), run = await runOn(place, cluster);
  await agent.call("msg-1");
  const open: Operation[] = [];
  while (open.length < calls) open.push(await agent.claim());
  /** What was sent when a gate was closed, the last time. */
  const gate = (): { machine: string; id: string; for: number } => JSON.parse(place.of(host, "gate").at(-1)?.body ?? assert.fail("no gate was asked for"));
  /** A new claim is granted at once, so no gate is closed, and the helper asked for that itself. */
  const isOpen = async (): Promise<void> => {
    const { status, json } = await agent.send(agent.written());
    assert.equal(status, 200);
    assert.ok(json.granted, "a new claim still has to wait");
    assert.ok(place.of(host, "gate", "DELETE").some(({ query }) => query.get("id") === gate().id), "nobody opened it");
  };
  return { place, cluster, source, agent, run, open, gate, isOpen };
}
/** Neither a point nor anything made from one is there. */
const nothingMade = ({ points, machines }: Cluster): void => assert.deepEqual([[...points.keys()], [...machines.keys()]], [[], ["mch_a"]]);
const nothingAsked = (place: Place): void => assert.deepEqual(place.log.filter((what) => ["capture", "create", "POST forking"].includes(what)), []);

test("with no call under way it captures at once, between the closing and the opening of the gate", { timeout: 20_000 }, async () => {
  const { place, source, run, gate, isOpen } = await setting(), start = performance.now();
  const saved = await run.point(source, quiet);
  assert.ok(performance.now() - start < 2_000);
  assert.equal(saved.quiet, true);
  assert.deepEqual([saved.point.of, typeof saved.at], ["mch_a", "number"]);
  const order = ["POST gate", "GET gate", "capture", "ready", "DELETE gate"].map((what) => place.log.indexOf(what));
  assert.deepEqual(order, [...order].sort((one, other) => one - other), place.log.join(", "));
  assert.ok(!order.includes(-1), place.log.join(", "));
  assert.equal(gate().machine, "mch_a");
  assert.ok(Number.isInteger(gate().for) && gate().for === 65_000, `for ${gate().for}`);
  await isOpen();
});

test("with calls under way it captures only when the last of them has ended", { timeout: 20_000 }, async () => {
  const { place, source, run, agent, open, isOpen } = await setting(2);
  const saving = run.point(source, quiet);
  await until("the gate", () => place.of(host, "gate").length > 0);
  await pause(300);
  await agent.settle(open[0]!, "msg-2");
  await pause(400);
  assert.ok(!place.log.includes("capture"), "one call is still open");
  await agent.settle(open[1]!, "msg-3");
  assert.equal((await saving).quiet, true);
  assert.equal(place.log.filter((what) => what === "capture").length, 1);
  await isOpen();
});

test("it asks for the open calls every 50 to 250 ms", { timeout: 20_000 }, async () => {
  const { place, source, run, agent, open } = await setting(1), saving = run.point(source, quiet);
  await until("the gate", () => place.of(host, "gate").length > 0);
  await pause(1_000);
  const at = place.of(host, "gate", "GET").map((asked) => asked.at);
  await agent.settle(open[0]!, "msg-2");
  await saving;
  assert.ok(at.length >= 3, `asked ${at.length} times in a second`);
  // A busy computer is late, but never early.
  for (const [nth, one] of at.slice(1).entries()) assert.ok(one - at[nth]! > 45 && one - at[nth]! < 600, `asked again after ${Math.round(one - at[nth]!)} ms`);
});

test("a call that wants to begin while the point is saved waits until it is ready", { timeout: 20_000 }, async () => {
  const { cluster, source, run, agent, isOpen } = await setting();
  const claim = agent.written(), told: boolean[] = [];
  cluster.onCapture = async () => {
    for (let nth = 0; nth < 3; nth++) told.push("wait" in (await agent.send(claim)).json);
  };
  assert.equal((await run.point(source, quiet)).quiet, true);
  assert.deepEqual(told, [true, true, true]);
  assert.equal((await agent.granted(await agent.send(claim))).seq, 2);
  await isOpen();
});

for (const fork of [false, true]) {
  const how = fork ? "run.fork" : "run.point", save = (run: QuietRun, source: Parameters<QuietRun["point"]>[0], options = quiet): Promise<unknown> => (fork ? run.fork(source, 2, options) : run.point(source, options));

  test(`${how}: when calls are still under way after the time it was given, it captures nothing, says how many, and opens the gate`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, isOpen } = await setting(2), start = performance.now();
    const error = await caught(save(run, source, { quiet: { within: 1_000 } })), took = performance.now() - start;
    assert.match(error.message, /2 of its calls had not been reported as ended after 1,?000 ms/);
    assert.ok(took > 950 && took < 3_000, `it took ${Math.round(took)} ms`);
    nothingMade(cluster);
    nothingAsked(place);
    await isOpen();
  });

  test(`${how}: when the gate is gone before the point is ready, the point is removed and the error says so`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, gate, isOpen } = await setting();
    // As after a restart of the service, which then knows of no gate.
    let restarted = false;
    place.instead = ({ path, method }) => (restarted && path === "/forkex/gate" && method !== "POST" ? { status: 404, body: { error: "there is no gate of this id" } } : undefined);
    cluster.onCapture = async () => {
      assert.equal((await place.open(gate().id)).status, 200);
      restarted = true;
    };
    const { message } = await caught(save(run, source));
    assert.match(message, /gate|quiet/i);
    assert.doesNotMatch(message, /reported as ended/);
    nothingMade(cluster);
    assert.ok(!place.log.includes("create") && !place.log.includes("POST forking"), place.log.join(", "));
    await isOpen();
  });

  test(`${how}: when a call began while the point was saved, the point is removed and the error says so`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, agent, isOpen } = await setting();
    cluster.onCapture = async () => void await agent.claim({});
    const { message } = await caught(save(run, source));
    assert.match(message, /gate|quiet/i);
    nothingMade(cluster);
    assert.ok(!place.log.includes("create") && !place.log.includes("POST forking"), place.log.join(", "));
    await isOpen();
  });

  test(`${how}: a capture that fails is thrown as today, and the gate is opened`, { timeout: 20_000 }, async () => {
    const failure = Object.assign(new Error("what Virtax says"), { failure: { class: "exhausted", code: "no-room" } });
    const plain = await setting(), { cluster, source, run, isOpen } = await setting();
    plain.cluster.failCapture = cluster.failCapture = failure;
    const today = await caught(fork ? plain.run.fork(plain.source, 2) : plain.run.point(plain.source));
    const error = await caught(save(run, source));
    assert.deepEqual([error.name, error.message], [today.name, today.message]);
    assert.match(error.message, /exhausted, no-room/);
    nothingMade(cluster);
    await isOpen();
  });

  test(`${how}: when the service's clock cannot be read after the capture, the point is removed and the gate is opened`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, isOpen } = await setting();
    place.instead = ({ from, path }) => (from === host && path === "/healthz" && place.log.includes("capture") ? { body: {} } : undefined);
    assert.match((await caught(save(run, source))).message, /healthz/);
    nothingMade(cluster);
    await isOpen();
  });

  test(`${how}: a machine whose client did not say that it waits is refused before anything is made`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, agent } = await setting();
    await agent.call("msg-2", {});
    const { error } = (await place.close("mch_a", { id: "asked-by-hand" })).json;
    assert.equal(typeof error, "string");
    assert.ok((await caught(save(run, source))).message.includes(error), "the service's own sentence is told");
    nothingMade(cluster);
    nothingAsked(place);
  });

  test(`${how}: a machine that has a gate already is refused before anything is made, and that gate holds`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run } = await setting();
    assert.equal((await place.close("mch_a", { id: "another" })).status, 200);
    const { error } = (await place.close("mch_a", { id: "asked-by-hand" })).json;
    assert.ok((await caught(save(run, source))).message.includes(error));
    nothingMade(cluster);
    nothingAsked(place);
    assert.deepEqual((await place.gate("another")).json, { gate: "another", open: 0, held: true });
  });

  test(`${how}: a run with \`collect\` is refused before anything is asked or made`, { timeout: 20_000 }, async () => {
    const { place, cluster, source } = await setting(), before = place.seen.length;
    const run = await runOn(place, cluster, { collect: { url: await place.relay(host), token: "token-of-this-test" } });
    assert.match((await caught(save(run, source))).message, /collect/);
    nothingMade(cluster);
    nothingAsked(place);
    assert.equal(place.seen.length, before);
  });

  test(`${how}: a time that is not a whole number from 1,000 to 600,000 is refused before anything is asked or made`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run } = await setting(), before = place.seen.length;
    for (const within of [999, 600_001, 0, -1, 1_000.5, NaN, Infinity, "5000", undefined, null]) {
      assert.match((await caught(save(run, source, { quiet: { within: within as number } }))).message, /within/, String(within));
    }
    nothingMade(cluster);
    nothingAsked(place);
    assert.equal(place.seen.length, before);
  });

  test(`${how}: a service that knows no gates is told to be an older one, before anything is made`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run } = await setting();
    place.instead = ({ path }) => (path === "/forkex/gate" ? { status: 404, body: { error: "no such route" } } : undefined);
    assert.match((await caught(save(run, source))).message, /\bolder\b/);
    nothingMade(cluster);
    nothingAsked(place);
  });

  test(`${how}: a machine that has claimed nothing since the service started is refused, and the error says so`, { timeout: 20_000 }, async () => {
    const place = await Place.of(), cluster = new Cluster(place), run = await runOn(place, cluster);
    assert.match((await caught(save(run, cluster.add("mch_a")))).message, /since this service started/);
    nothingMade(cluster);
    nothingAsked(place);
  });

  test(`${how}: when no answer to the closing of the gate arrives, nothing is made, and the gate is opened`, { timeout: 40_000 }, async () => {
    const { place, cluster, source, run, isOpen } = await setting();
    place.instead = ({ path, method }) => (path === "/forkex/gate" && method === "POST" ? "lose" : undefined);
    await caught(save(run, source));
    nothingMade(cluster);
    nothingAsked(place);
    await isOpen();
  });

  test(`${how}: when the first answer to the opening of the gate is lost, it is opened again, and what was made stays`, { timeout: 20_000 }, async () => {
    const { place, cluster, source, run, isOpen } = await setting();
    place.instead = ({ path, method }, nth) => (path === "/forkex/gate" && method === "DELETE" && nth === 1 ? "lose" : undefined);
    const made = await save(run, source) as { quiet?: true; machines?: unknown[] };
    assert.deepEqual([made.quiet, made.machines?.length], fork ? [undefined, 2] : [true, undefined]);
    assert.equal(cluster.points.size, 1);
    assert.ok(place.of(host, "gate", "DELETE").length >= 2);
    await isOpen();
  });
}

test("when the first answer to the closing of the gate is lost, the machine is not held up afterwards", { timeout: 40_000 }, async () => {
  const { place, cluster, source, run, isOpen } = await setting();
  place.instead = ({ path, method }, nth) => (path === "/forkex/gate" && method === "POST" && nth === 1 ? "lose" : undefined);
  // It may ask again and go on, or give up.
  const saved = await run.point(source, quiet).catch(() => undefined);
  assert.deepEqual([saved?.quiet, cluster.points.size], saved ? [true, 1] : [undefined, 0]);
  await isOpen();
});

test("a call that begins before the capture, while others are waited for, leaves no point that says it is quiet (derived)", { timeout: 20_000 }, async () => {
  const { place, cluster, source, run, agent, open, isOpen } = await setting(1), saving = caught(run.point(source, quiet));
  await until("the gate", () => place.of(host, "gate").length > 0);
  const unasked = await agent.claim({});
  await agent.settle(unasked, "msg-3");
  await agent.settle(open[0]!, "msg-2");
  assert.match((await saving).message, /gate|quiet/i);
  nothingMade(cluster);
  await isOpen();
});

test("run.fork with `quiet` waits as run.point does, and opens the gate before it makes the machines", { timeout: 20_000 }, async () => {
  const { place, source, run, agent, open, isOpen } = await setting(1), forking = run.fork(source, 2, quiet);
  await until("the gate", () => place.of(host, "gate").length > 0);
  await pause(300);
  nothingAsked(place);
  await agent.settle(open[0]!, "msg-2");
  const { point, machines } = await forking;
  assert.deepEqual([point.of, machines.length], ["mch_a", 2]);
  const { log } = place;
  assert.ok(log.indexOf("ready") < log.indexOf("DELETE gate") && log.indexOf("DELETE gate") < log.indexOf("create"), log.join(", "));
  await isOpen();
  assert.deepEqual(place.report().machines.map(({ machine, from }) => [machine, from]), [["mch_a", null], ...machines.map(({ id }) => [id, "mch_a"])]);
});

test("each point has a gate of its own, one after the other", { timeout: 20_000 }, async () => {
  const { place, source, run } = await setting();
  for (let nth = 0; nth < 3; nth++) assert.equal((await run.point(source, quiet)).quiet, true);
  assert.equal(new Set(place.of(host, "gate").map(({ body }) => JSON.parse(body).id)).size, 3);
});

test("the gate is asked for in the run's own name, however it is written (derived)", { timeout: 20_000 }, async () => {
  const name = "nightly/review 1&id=x#ü?+%", place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), run = await runOn(place, cluster, { run: name });
  await new Hand(place, "mch_a", { run: name }).call("msg-1");
  assert.equal((await run.point(source, quiet)).quiet, true);
  for (const method of ["POST", "GET", "DELETE"]) assert.ok(place.of(host, "gate", method).every(({ query }) => query.get("run") === name));
});

test("when the gate cannot be opened, point() ends all the same, with a quiet point or without any", { timeout: 40_000 }, async () => {
  const { place, cluster, source, run } = await setting();
  place.instead = ({ from, method }) => (from === host && method === "DELETE" ? "drop" : undefined);
  const saving = run.point(source, quiet);
  assert.equal(await endsWithin(saving, 30_000), true);
  const saved = await saving.catch(() => undefined);
  assert.equal(cluster.points.size, saved ? 1 : 0);
  if (saved) assert.equal(saved.quiet, true);
});

test("a quiet point survives JSON, and rollback takes it (derived)", { timeout: 20_000 }, async () => {
  const { source, run } = await setting(), saved = await run.point(source, quiet), kept = JSON.parse(JSON.stringify(saved)) as typeof saved;
  assert.deepEqual(kept, saved);
  assert.equal(kept.quiet, true);
  assert.equal((await run.rollback(source, kept)).on, "worker-1");
});
