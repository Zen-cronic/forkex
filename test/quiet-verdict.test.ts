// What quiet points are for. A point that falls in a call leaves the run UNVERIFIED, for nobody can say whether the copy's
// provider got that call again. The same calls with `quiet` are VERIFIED. The source is the real client.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Agent, closeAll, Cluster, Hand, host, memoryOf, neverRan, opener, pause, Place, runOn, until, type Memory } from "./quiet-of.ts";

after(closeAll);
/** Three calls of the source and one of its copy. The point is asked for while the second one is under way. */
async function played(how: "rollback" | "fork", quiet: boolean) {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), agent = new Agent(await place.relay("mch_a"), quiet ? { waits: true } : {}), run = await runOn(place, cluster);
  let memory: Memory = neverRan;
  cluster.onCapture = () => { memory = memoryOf(place, "mch_a"); };
  const options = quiet ? { quiet: { within: 5_000 } } : {};
  await agent.start("msg-1");
  const provider = opener(), second = agent.start("msg-2", provider.done);
  await until("the second call", () => agent.keys.length === 2);
  const saving = how === "rollback" ? run.point(source, options) : run.fork(source, 1, options);
  await until("the capture or the gate", () => place.log.includes("capture") || place.of(host, "gate").length > 0);
  await pause(150);
  provider.end();
  await second;
  const saved = await saving;
  await agent.start("msg-3");
  await agent.client.close();
  const { id } = "at" in saved ? await run.rollback(source, saved) : saved.machines[0]!;
  // The connection of a call that was under way is dead in the copy, so there the call fails.
  const copy = new Hand(place, id, { memory }), open = [...memory.open];
  const operation = await copy.claim(quiet ? undefined : {});
  for (const one of open) await copy.settle(one, null);
  await copy.settle(operation, "msg-4");
  await copy.present();
  assert.deepEqual(agent.problems, []);
  return { read: place.read(), answers: place.report().operations.map(({ response }) => response).sort(), open: open.length };
}
test("a call that ran while the service was away is no open call, and the run says that it was missed", { timeout: 30_000 }, async () => {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), agent = new Agent(await place.relay("mch_a")), run = await runOn(place, cluster);
  await agent.start("msg-1");
  place.instead = ({ from, path }) => (from === "mch_a" && path === "/forkex/claim" ? "drop" : undefined);
  const provider = opener(), unseen = agent.start("msg-2", provider.done);
  await until("the call", () => agent.keys.length === 2);
  assert.equal((await run.point(source, { quiet: { within: 5_000 } })).quiet, true);
  place.instead = () => undefined;
  provider.end();
  await unseen;
  await agent.client.close();
  assert.deepEqual(place.read(), ["UNVERIFIED", 2, ["missed"]]);
});

for (const how of ["rollback", "fork"] as const) {
  test(`a ${how} whose point fell in a call is UNVERIFIED, and with \`quiet\` the same calls are VERIFIED`, { timeout: 30_000 }, async () => {
    const without = await played(how, false);
    assert.deepEqual(without, { read: ["UNVERIFIED", 4, ["uncertain"]], answers: ["msg-1", "msg-2", "msg-3", "msg-4"], open: 1 }, "control");
    assert.deepEqual(await played(how, true), { ...without, read: ["VERIFIED", 4, []], open: 0 });
  });
}
