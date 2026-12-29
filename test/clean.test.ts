import assert from "node:assert/strict";
import { test } from "node:test";
import { clean } from "../scripts/clean.ts";

interface Thing { id: string; labels?: Record<string, string>; phase?: string; name?: string }
const mine = { "forktallie.run": "a" }, other = { "forktallie.run": "b" };

/** A cluster in memory. It filters by label as Virtax does, and removes a machine's disks only when asked to. */
function cluster(things: Record<"machine" | "point" | "disk" | "network", Thing[]>, fails: readonly string[] = []) {
  const calls: string[] = [];
  const kind = (name: keyof typeof things) => ({
    list: async ({ labels = {} }: { labels?: Record<string, string> } = {}) => things[name].filter((thing) => Object.entries(labels).every(([key, value]) => thing.labels?.[key] === value)),
    stop: async (thing: Thing) => void calls.push(`stop ${thing.id}`),
    remove: async (thing: Thing, options?: unknown) => {
      if (fails.includes(thing.id)) throw new Error("still in use");
      calls.push(`remove ${thing.id}${options === undefined ? "" : ` ${JSON.stringify(options)}`}`);
    },
  });
  return { calls, client: { machine: kind("machine"), point: kind("point"), disk: kind("disk"), network: kind("network") } as never };
}

test("only what carries the run's label goes, and never a disk for being attached to a machine", async () => {
  const { calls, client } = cluster({
    machine: [{ id: "source", labels: mine, phase: "running" }, { id: "fork", labels: mine, phase: "stopped" }, { id: "theirs", labels: other, phase: "running" }, { id: "plain", phase: "running" }],
    point: [{ id: "point", labels: mine }, { id: "their-point", labels: other }],
    disk: [{ id: "disk", labels: mine }, { id: "their-disk", labels: other }, { id: "shared-disk" }],
    network: [{ id: "network", labels: mine }, { id: "their-network", labels: other }],
  });
  assert.deepEqual(await clean(client, "a"), { removed: 5, stays: [] });
  assert.deepEqual(calls, ["remove fork", "stop source", "remove source", "remove point", "remove disk", "remove network"]);
});
test("what cannot be removed is told, and the rest still goes", async () => {
  const { calls, client } = cluster({ machine: [], point: [{ id: "point", labels: mine }], disk: [{ id: "disk", labels: mine }], network: [{ id: "network", labels: mine }] }, ["disk"]);
  assert.deepEqual(await clean(client, "a"), { removed: 2, stays: ["disk: Error: still in use"] });
  assert.deepEqual(calls, ["remove point", "remove network"]);
});
