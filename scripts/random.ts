// Which random values does a forked Node process repeat, and does the kernel's own differ from the first instant?
//   node scripts/random.ts [DIRECTORY]      needs a cluster, like src/live/main.ts
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runExperiment } from "../src/live/experiment.ts";

type Draw = Record<string, string | number>;
interface Manifest { machines: { id: string; done: { after?: [Draw, Draw]; draws?: string; times?: string } }[] }
const out = process.argv[2] ?? "runs/random";
execFileSync("npm", ["run", "-s", "build"], { cwd: new URL("..", import.meta.url), stdio: "inherit" });
const run = async (program: string): Promise<Manifest> => {
  const directory = await runExperiment({ agent: "stock", checkpoint: "between", children: 2, flush: false, directory: join(out, "raw"), program });
  return JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest;
};
const [sources, first] = await Promise.all([run("dist/entropy.mjs"), run("dist/reseed.mjs")]);

const after = sources.machines.map(({ done }) => done.after![0]);
const drawn = Object.keys(after[0]!).map((source) => ({ source, values: after.map((draw) => draw[source]!) }));
console.log("The first value each machine drew after the fork:\n");
for (const { source, values } of drawn) console.log(`${new Set(values).size === 1 ? "SAME     " : "different"}  ${source.padEnd(13)} ${values.map((value) => String(value).slice(0, 13).padEnd(13)).join("  ")}`);

const series = first.machines.map(({ done }) => ({ draws: done.draws!.split(","), times: done.times!.split(",") }));
const [source, ...children] = series;
const captured = Math.min(...children.map(({ times }) => times.findIndex((time, index) => time !== source!.times[index])));
const later = series.flatMap(({ draws }) => draws.slice(captured));
const kernel = { sharedBeforeCapture: captured, drawnAfter: later.length, repeatedAfter: later.length - new Set(later).size };
console.log(`\nThe kernel, read without pause across a capture: ${kernel.drawnAfter} values after it on ${series.length} machines, ${kernel.repeatedAfter} repeated.`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "random.json"), JSON.stringify({ virtax: "0.1.26", node: "24", drawn, kernel }, null, 1) + "\n");
