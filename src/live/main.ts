import { parseArgs } from "node:util";
import type { Checkpoint } from "../guest/workload.ts";
import { runExperiment } from "./experiment.ts";
import { summarize } from "./summarize.ts";

const { values } = parseArgs({ options: {
  checkpoint: { type: "string", default: "between" }, children: { type: "string", default: "1" },
  exporting: { type: "string", default: "hold" }, out: { type: "string", default: "runs/live" }, program: { type: "string" },
} });
const directory = await runExperiment({
  checkpoint: values.checkpoint as Checkpoint, children: Number(values.children),
  exporting: values.exporting as "hold" | "flush", directory: values.out,
  ...(values.program ? { program: values.program } : {}),
});
console.log(directory);
if (!values.program) console.log(JSON.stringify(summarize(directory)));
