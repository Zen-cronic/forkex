// Removes what an interrupted run left: the machines, points, disks and network that carry that run's own label, and nothing else.
//   node scripts/clean.ts                  lists the runs that left something
//   node scripts/clean.ts RUN [RUN...]     removes what those runs left
import { connect } from "virtax";

const label = "forkline.run";
const client = await connect();
let failed = false;
try {
  const named = process.argv.slice(2);
  if (named.length === 0) {
    const all = [...await client.machine.list(), ...await client.point.list(), ...await client.disk.list(), ...await client.network.list()];
    const runs = Map.groupBy(all.flatMap(({ labels }) => labels?.[label] ?? []), (run) => run);
    for (const [run, things] of runs) console.log(`${run}  ${things.length} thing(s)`);
    if (runs.size === 0) console.log("no run left anything");
  }
  for (const run of named) {
    const labels = { [label]: run };
    let removed = 0;
    const undo = async (what: string, remove: () => Promise<unknown>): Promise<void> => {
      try {
        await remove();
        removed++;
      } catch (error) {
        failed = true;
        console.error(`${run}: ${what} stays: ${String(error)}`);
      }
    };
    // Forks first, then their Points, then what the Points were taken of.
    for (const machine of (await client.machine.list({ labels })).reverse()) {
      await undo(machine.name ?? machine.id, async () => {
        if (machine.phase !== "stopped") await client.machine.stop(machine, { force: true, wait: true });
        await client.machine.remove(machine, { disks: "all" });
      });
    }
    for (const point of await client.point.list({ labels })) await undo(point.id, () => client.point.remove(point));
    for (const disk of await client.disk.list({ labels })) await undo(disk.id, () => client.disk.remove(disk));
    for (const network of await client.network.list({ labels })) await undo(network.id, () => client.network.remove(network));
    console.log(`${run}: ${removed} removed`);
  }
} finally {
  await client.close();
}
process.exitCode = failed ? 1 : 0;
