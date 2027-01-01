// A point that turned out not to be quiet, and that Virtax doesn't remove either.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { VirtaxFailure } from "../src/virtax.ts";
import { caught, closeAll, Cluster, Hand, Place, runOn } from "./quiet-of.ts";

after(closeAll);
const quiet = { quiet: { within: 5_000 } };
/** A call begins while the point is saved, and the point's removal goes as `remove` says. */
async function setting(remove?: () => Promise<never>) {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), agent = new Hand(place, "mch_a"), run = await runOn(place, cluster);
  await agent.call("msg-1");
  cluster.onCapture = async () => void await agent.claim({});
  if (remove) cluster.client.point.remove = remove;
  return { cluster, source, run };
}

for (const how of ["point", "fork"] as const) test(`run.${how}: when a point that is not quiet can't be removed, the error names it and keeps the first failure`, { timeout: 20_000 }, async () => {
  const save = ({ run, source }: Awaited<ReturnType<typeof setting>>): Promise<Error> => caught(how === "point" ? run.point(source, quiet) : run.fork(source, 2, quiet));
  const plain = await setting(), first = await save(plain);
  assert.equal(plain.cluster.points.size, 0, "control: it is removed");
  assert.equal(first.cause, undefined);

  const refused = Object.assign(new Error("what Virtax says"), { failure: { class: "unavailable", code: "no-control" } });
  for (const remove of [() => Promise.reject(refused), () => { throw refused; }]) {
    const one = await setting(remove), error = await save(one), [left, ...more] = one.cluster.points.keys();
    assert.ok(left !== undefined && more.length === 0, "control: the point is still there");
    assert.equal(error.message, `${first.message}. The point ${left} may still be there, because removing the point failed: unavailable, no-control`);
    assert.ok(error.cause instanceof Error && !(error.cause instanceof VirtaxFailure));
    assert.equal(error.cause.message, first.message);
    assert.deepEqual([...one.cluster.machines.keys()], ["mch_a"], "nothing was made from it");
  }
});
