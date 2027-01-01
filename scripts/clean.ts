// Removes what an interrupted run left: the machines, points, disks and network that carry that run's own label, and nothing else.
//   node scripts/clean.ts                  lists the runs that left something
//   node scripts/clean.ts RUN [RUN...]     removes what those runs left
import { connect, type Client } from "virtax";
import { cleanText } from "../src/lineage/clean-text.ts";

const label = "forkex.run";

/** Removes the things that carry the run's label. A disk goes only by a label of its own, never for being attached to a machine that goes. */
export async function clean(client: Pick<Client, "machine" | "point" | "disk" | "network">, run: string): Promise<{ removed: number; stays: string[] }> {
  const labels = { [label]: run };
  const stays: string[] = [];
  let removed = 0;
  const undo = async (what: string, remove: () => Promise<unknown>): Promise<void> => {
    try {
      await remove();
      removed++;
    } catch (error) {
      stays.push(`${what}: ${cleanText(error)}`);
    }
  };
  // Forks first, then their points, then what the points were taken of.
  for (const machine of (await client.machine.list({ labels })).reverse()) {
    await undo(machine.name ?? machine.id, async () => {
      if (machine.phase !== "stopped") await client.machine.stop(machine, { force: true, wait: true });
      await client.machine.remove(machine);
    });
  }
  for (const point of await client.point.list({ labels })) await undo(point.id, () => client.point.remove(point));
  for (const disk of await client.disk.list({ labels })) await undo(disk.id, () => client.disk.remove(disk));
  for (const network of await client.network.list({ labels })) await undo(network.id, () => client.network.remove(network));
  return { removed, stays };
}

if (import.meta.main) {
  let client: Client | undefined;
  try {
    client = await connect();
    const named = process.argv.slice(2);
    if (named.length === 0) {
      const all = [...await client.machine.list(), ...await client.point.list(), ...await client.disk.list(), ...await client.network.list()];
      const runs = Map.groupBy(all.flatMap(({ labels }) => labels?.[label] ?? []), (run) => run);
      for (const [run, things] of runs) console.log(`${run}  ${things.length} thing(s)`);
      if (runs.size === 0) console.log("no run left anything");
    }
    for (const run of named) {
      const { removed, stays } = await clean(client, run);
      console.log(`${run}: ${removed} removed`);
      for (const what of stays) console.error(`${run}: stays: ${what}`);
      if (stays.length > 0) process.exitCode = 1;
    }
  } catch (error) {
    console.error(cleanText(error));
    process.exitCode = 1;
  } finally {
    await client?.close();
    // The package may still be trying the control node's own address, and where nothing answers that, it would keep this process.
    setTimeout(() => process.exit(), 500).unref();
  }
}
