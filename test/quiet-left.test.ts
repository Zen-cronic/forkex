// A point that is of no use, because it isn't quiet or nobody knows when it was saved, and that Virtax doesn't remove either.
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
  return { place, cluster, source, run };
}

const refused = Object.assign(new Error("what Virtax says"), { failure: { class: "unavailable", code: "no-control" } });

for (const how of ["point", "fork"] as const) test(`run.${how}: when a point that is not quiet can't be removed, the error names it and keeps the first failure`, { timeout: 20_000 }, async () => {
  const save = ({ run, source }: Awaited<ReturnType<typeof setting>>): Promise<Error> => caught(how === "point" ? run.point(source, quiet) : run.fork(source, 2, quiet));
  const plain = await setting(), first = await save(plain);
  assert.equal(plain.cluster.points.size, 0, "control: it is removed");
  assert.equal(first.cause, undefined);

  for (const remove of [() => Promise.reject(refused), () => { throw refused; }]) {
    const one = await setting(remove), error = await save(one), [left, ...more] = one.cluster.points.keys();
    assert.ok(left !== undefined && more.length === 0, "control: the point is still there");
    assert.equal(error.message, `${first.message}. The point ${left} may still be there, because removing the point failed: unavailable, no-control`);
    assert.ok(error.cause instanceof Error && !(error.cause instanceof VirtaxFailure));
    assert.equal(error.cause.message, first.message);
    assert.deepEqual([...one.cluster.machines.keys()], ["mch_a"], "nothing was made from it");
  }
});

for (const how of ["point", "fork"] as const) for (const [what, options] of [["", {}], [" with `quiet`", quiet]] as const) {
  test(`run.${how}${what}: when the clock can't be read after the capture and the point can't be removed, the error names it and keeps the clock's failure`, { timeout: 20_000 }, async () => {
    const save = async (remove?: () => Promise<never>): Promise<{ error: Error; cluster: Cluster }> => {
      const { cluster, run, source, place } = await setting(remove);
      cluster.onCapture = () => {};
      place.instead = ({ path }) => (path === "/healthz" && place.log.includes("capture") ? { body: {} } : undefined);
      return { cluster, error: await caught(how === "point" ? run.point(source, options) : run.fork(source, 2, options)) };
    };
    const first = await save(), { error, cluster } = await save(() => Promise.reject(refused)), [left, ...more] = cluster.points.keys();
    assert.equal(first.cluster.points.size, 0, "control: it is removed");
    assert.match(first.error.message, /healthz/);
    assert.doesNotMatch(first.error.message, /may still be there/);
    assert.ok(left !== undefined && more.length === 0, "control: the point is still there");
    // Each service has a port of its own.
    const said = (message: string): string => message.replace(/127\.0\.0\.1:\d+/g, "service");
    assert.ok(error.cause instanceof Error);
    assert.equal(said(error.cause.message), said(first.error.message));
    assert.equal(error.message, `${error.cause.message}. The point ${left} may still be there, because removing the point failed: unavailable, no-control`);
    assert.deepEqual([...cluster.machines.keys()], ["mch_a"], "nothing was made from it");
  });
}
