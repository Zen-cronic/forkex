// Run by live.test.ts in a process of its own: one live run against Virtax's own fake control plane, which answers at the
// wire in memory. It prints one line of JSON: what the control plane had been asked at the moment the run said "point saved".
import type { AddressInfo } from "node:net";
import { control } from "virtax/testing";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import type { Agent } from "../src/guest/workload.ts";

const [agent, children, failing, directory] = process.argv.slice(2) as [Agent, string, "copies fail" | "copies work", string];

const service = serve(new Ledger(":memory:"), { whoIs: async () => undefined, isHost: () => true });
await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
process.env["FORKEX_URL"] = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;

// The machines stop at the barrier at once, and are done as soon as one is released.
let released = false, counter = 0;
const cluster = await control({
  exec: ({ command }) => {
    if (/method:\s*"POST"/.test(command.join(" "))) released = true;
    return { output: JSON.stringify({ phase: released ? "done" : "barrier", pid: 1, wall: Date.now(), marker: "marker", startedAt: 1, counter: ++counter }) };
  },
});
process.env["VIRTAX_API"] = `127.0.0.1:${cluster.server.port}`;
process.env["VIRTAX_API_KEY"] = "a-test-key";

if (failing === "copies fail") {
  // The point is captured whole. Its disk is gone by the time anybody copies it.
  const points = cluster.state["points"] as Map<string, { disks?: unknown }>;
  const disks = cluster.state["disks"] as Map<string, unknown>;
  const set = points.set.bind(points);
  points.set = (id, point) => {
    set(id, point);
    for (const disk of [...disks.keys()]) if (JSON.stringify(point).includes(disk)) disks.delete(disk);
    return points;
  };
}

/** What was asked since the capture, in order. */
const asked = (): string[] => {
  const methods = cluster.server.calls.map(({ method }) => method);
  const capture = methods.indexOf("Machine.Capture");
  return capture < 0 ? [] : methods.slice(capture);
};
let said: string[] | null = null;
for (const stream of [process.stdout, process.stderr]) {
  stream.write = ((text: string | Uint8Array) => {
    if (/\bpoint saved\b/.test(String(text))) said ??= asked();
    return true;
  }) as typeof stream.write;
}
const { runExperiment } = await import("../src/live/experiment.ts");
let failure: string | null = null;
try {
  await runExperiment({ agent, checkpoint: "between", children: Number(children), flush: false, directory });
} catch (error) {
  failure = String(error).slice(0, 200);
}
Reflect.deleteProperty(process.stdout, "write");
process.stdout.write(`${JSON.stringify({ said, asked: asked(), failure })}\n`, () => process.exit(0));
