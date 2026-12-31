// SW4: `fork` and `rollback` take the workers that the new machines start on. Virtax's own fake control plane and a real ledger.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect, type Client, type OciMachine } from "virtax";
import { control } from "virtax/testing";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import { Run } from "../src/virtax.ts";

let cluster: Awaited<ReturnType<typeof control>>, client: Client, service: Server, url = "", source: OciMachine, run: Run, nth = 0;
before(async () => {
  cluster = await control();
  const members = cluster.state["members"] as Record<string, unknown>[], [first] = members;
  cluster.state["members"] = [...members, ...["worker-3", "worker-4", "worker-5"].map((name) => ({ ...first, node: { worker: { name, at: "10.0.0.19" } } }))];
  Object.assign((cluster.state["members"] as Record<string, unknown>[]).at(-2)!, { membership: "MEMBERSHIP_DRAINED" });
  Object.assign((cluster.state["members"] as Record<string, unknown>[]).at(-1)!, { health: "HEALTH_DEAD" });
  client = await connect({ endpoint: `127.0.0.1:${cluster.server.port}`, apiKey: "a-test-key" });
  service = serve(new Ledger(":memory:"), { whoIs: async () => undefined, isHost: () => true });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
});
after(async () => {
  await client.close();
  await cluster.close();
  service.closeAllConnections();
  service.close();
});
beforeEach(async () => {
  run = new Run(client, { run: `on-${++nth}`, service: url });
  const disk = await client.disk.create({ size: 2 ** 30 }, { wait: true });
  source = await client.machine.create({ from: await client.image.oci(disk), command: ["node"], cpus: 1, memory: 2 ** 28, labels: run.labels, on: "worker-2" });
  cluster.server.calls.length = 0;
});
const asked = (): string[] => cluster.server.calls.map(({ method }) => method);

test("without `on`, copies and replacements start on the source's worker, and nobody asks for the workers (SW4)", async () => {
  const { machines } = await run.fork(source, 2), saved = await run.point(source), replacement = await run.rollback(source, saved);
  assert.deepEqual([...machines, replacement].map(({ on }) => on), ["worker-2", "worker-2", "worker-2"]);
  assert.ok(!asked().includes("Cluster.Nodes"));
});

test("one name places all copies there, and a list places each on its own (SW4)", async () => {
  assert.deepEqual((await run.fork(source, 2, { on: "worker-3" })).machines.map(({ on }) => on), ["worker-3", "worker-3"]);
  const { machines } = await run.fork(source, 3, { name: "copy", on: ["worker-3", "worker-1", "worker-3"] });
  assert.deepEqual(machines.map(({ name, on }) => [name, on]), [["copy-1", "worker-3"], ["copy-2", "worker-1"], ["copy-3", "worker-3"]]);
});

test("a rollback's new machine starts on the worker that is named (SW4)", async () => {
  const saved = await run.point(source), { on } = await run.rollback(source, saved, { on: "worker-3" });
  assert.equal(on, "worker-3");
});

for (const [what, on, says] of [
  ["a worker that is not there", "worker-9", /"worker-9" is no worker of this cluster\. It has worker-1, worker-2, worker-3$/],
  ["a node that is no worker", "ingress-1", /"ingress-1" is no worker of this cluster/],
  ["a drained worker", "worker-4", /the worker "worker-4" is drained, so no machine can start there/],
  ["a dead worker", "worker-5", /the worker "worker-5" is dead, so no machine can start there/],
  ["an empty name", "", /"" is no worker of this cluster/],
] as const) {
  test(`${what} is refused before anything is made or announced (SW4)`, async () => {
    const saved = await run.point(source);
    for (const refused of [() => run.fork(source, 2, { on }), () => run.fork(source, 2, { on: ["worker-1", on] }), () => run.rollback(source, saved, { on })]) {
      cluster.server.calls.length = 0;
      await assert.rejects(refused, says);
      assert.deepEqual(asked(), ["Cluster.Nodes"]);
    }
    assert.ok(!(await run.report()).problems.some(({ kind }) => kind === "forking"));
    assert.deepEqual((await run.report()).machines.map(({ machine }) => machine), [source.id]);
  });
}

test("a list that has not one name for each copy is refused, and nothing is asked (SW4)", async () => {
  for (const on of [[], ["worker-1"], ["worker-1", "worker-1", "worker-1"]]) await assert.rejects(run.fork(source, 2, { on }), new RegExp(`\`on\` names ${on.length} workers for 2 copies`));
  assert.deepEqual(asked(), []);
});

test("a client without `node` can still fork, but not name a worker (SW4)", async () => {
  const { machine, image, point, disk } = client, small = new Run({ machine, image, point, disk }, { run: run.labels["forkex.run"], service: url });
  assert.equal((await small.fork(source, 1)).machines.length, 1);
  await assert.rejects(small.fork(source, 1, { on: "worker-1" }), /needs a Virtax client with `node`/);
});
