// Which random values does a forked Node process repeat, and does the kernel's own differ from the first instant?
//   node scripts/random.ts [DIRECTORY]      needs a cluster, like src/live/main.ts
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runExperiment } from "../src/live/experiment.ts";

type Draw = Record<string, string | number>;
interface Manifest { machines: { id: string; done: { after?: [Draw, Draw]; draws?: string; times?: string } }[] }
/**
 * Two machines read the same clock up to the capture and never after it, and every draw follows a reading. So a draw after
 * a reading they do not share was made after the capture. The draw after the last shared reading can be on either side.
 */
export function compare(series: readonly { draws: readonly string[]; times: readonly string[] }[]): { sharedBeforeCapture: number; boundaryShared: boolean; drawnAfter: number; repeatedAfter: number } {
  const [source, ...children] = series;
  const parted = children.map(({ times }) => times.findIndex((time, index) => index < source!.times.length && time !== source!.times[index]));
  const captured = Math.min(...parted);
  if (children.length === 0 || captured < 1) throw new Error("no capture fell inside the readings, so this shows nothing");
  const boundary = series.map(({ draws }) => draws[captured - 1]!);
  const later = series.flatMap(({ draws }) => draws.slice(captured));
  return { sharedBeforeCapture: captured, boundaryShared: new Set(boundary).size < boundary.length, drawnAfter: later.length, repeatedAfter: later.length - new Set(later).size };
}

if (import.meta.main) {
  const out = process.argv[2] ?? "runs/random";
  execFileSync("npm", ["run", "-s", "build"], { cwd: new URL("..", import.meta.url), stdio: "inherit" });
  const run = async (program: string): Promise<Manifest> => {
    const directory = await runExperiment({ agent: "stock", checkpoint: "between", children: 2, flush: false, directory: join(out, "raw"), program, named: true });
    return JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest;
  };
  const [sources, first] = await Promise.all([run("dist/entropy.mjs"), run("dist/reseed.mjs")]);

  const after = sources.machines.map(({ done }) => done.after![0]);
  const drawn = Object.keys(after[0]!).map((source) => ({ source, values: after.map((draw) => draw[source]!) }));
  console.log("The first value each machine drew after the fork:\n");
  for (const { source, values } of drawn) console.log(`${new Set(values).size === 1 ? "SAME     " : "different"}  ${source.padEnd(13)} ${values.map((value) => String(value).slice(0, 13).padEnd(13)).join("  ")}`);

  const kernel = compare(first.machines.map(({ done }) => ({ draws: done.draws!.split(","), times: done.times!.split(",") })));
  console.log(`\nThe kernel, read without pause across a capture: ${kernel.drawnAfter} values after it on ${first.machines.length} machines, ${kernel.repeatedAfter} repeated.`);
  console.log(`The one draw the capture may have cut through: ${kernel.boundaryShared ? "the same on some machines, so it may have been made before the capture" : "different on every machine"}.`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "random.json"), JSON.stringify({ virtax: process.env["VIRTAX_VERSION"] ?? "0.1.26", node: "24", drawn, kernel }, null, 1) + "\n");
}
