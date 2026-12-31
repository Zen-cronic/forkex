//   node src/live/main.ts --agent stock --checkpoint between --children 2     one run
//   node src/live/main.ts --kills                                             a fork or the service killed under way
//   node src/live/main.ts --rollbacks                                         back to a point, once, twice and after a kill, and a sleep
//   node src/live/main.ts --rollback once                                     one of those: once, twice, killed or sleep
//   node src/live/main.ts --matrix                                            every capture position, both agents, and controls
//   node src/live/main.ts --library                                           an agent built on the OpenAI SDK: forked without and with Forkex, and rolled back
//   node src/live/main.ts --workers --database FILE --cut PROGRAM --restore PROGRAM
//                                                                             three runs over three workers: copies on others, a move, a power cut.
//                                                                             FILE is the collector's. Each program is given a worker's name. Without
//                                                                             them, no power is cut. With the file on another computer, --entries PROGRAM
//                                                                             in its place prints there what src/live/entries.ts prints of a run.
//                                                                             FORKEX_SERVICE and FORKEX_COLLECT_TOKEN say where the collector is.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import type { LibraryAgent } from "../guest/library.ts";
import type { Agent, Checkpoint } from "../guest/workload.ts";
import { source } from "./commit.ts";
import { cleanText } from "../lineage/clean-text.ts";
import { runExperiment, type Rollback, type RunOptions } from "./experiment.ts";
import { playWorkers, workersOptions } from "./all-workers.ts";
import { table, verify } from "../verify.ts";

const { values } = parseArgs({ options: {
  agent: { type: "string" }, checkpoint: { type: "string", default: "between" }, children: { type: "string", default: "2" },
  flush: { type: "boolean", default: false }, nested: { type: "boolean", default: false }, out: { type: "string", default: "runs/live" }, program: { type: "string" },
  matrix: { type: "boolean", default: false }, kills: { type: "boolean", default: false }, rollbacks: { type: "boolean", default: false }, rollback: { type: "string" }, library: { type: "boolean", default: false }, together: { type: "string", default: "3" },
  workers: { type: "boolean", default: false }, database: { type: "string" }, entries: { type: "string" }, cut: { type: "string" }, restore: { type: "string" },
} });
const whole = (text: string): number => (/^\d+$/.test(text) ? Number(text) : NaN);
const children = whole(values.children), together = whole(values.together);
if (!Number.isInteger(together) || together < 1) throw new Error("--together takes a whole number, 1 or more");
if (!Number.isInteger(children) || children > 16 || children < (values.kills || values.matrix || values.library || values.nested ? 1 : 0)) throw new Error("--children takes a whole number up to 16, and 1 or more where a fork is needed");
/** The agents of the matrix, whose call spans are written by hand, and those whose spans a library writes. */
const written = ["stock", "forkex"] as const satisfies Agent[], library = ["openai", "openai-forkex"] as const satisfies LibraryAgent[];
const checkpoints = ["before", "between", "open", "inflight", "after"] as const satisfies Checkpoint[];
const known = <Name extends string>(flag: string, names: readonly Name[], given: string): Name => {
  const name = names.find((each) => each === given);
  if (name === undefined) throw new Error(`${flag} takes one of: ${names.join(", ")}`);
  return name;
};
const checkpoint = known("--checkpoint", checkpoints, values.checkpoint);
const cases = ["once", "twice", "killed", "sleep"] as const satisfies Rollback[];
const rollback = values.rollback === undefined ? undefined : known("--rollback", cases, values.rollback);
if (rollback && (values.matrix || values.kills || values.rollbacks || values.library || values.nested)) throw new Error("--rollback plays one case, and can't be combined with --matrix, --kills, --rollbacks, --library or --nested");
const agent = rollback ? known("--agent beside --rollback", ["forkex", "openai-forkex"], values.agent ?? "forkex") : known("--agent", [...written, ...library], values.agent ?? "stock");
if (values.library && (values.matrix || values.kills || values.rollbacks || values.nested || values.program !== undefined)) throw new Error("--library plays three runs of its own, and can't be combined with --matrix, --kills, --rollbacks, --rollback, --nested or --program");
const one = (agent: Agent | LibraryAgent, checkpoint: Checkpoint, over: Partial<RunOptions> = {}): RunOptions =>
  ({ agent, checkpoint, children, flush: false, directory: values.out, ...(values.program ? { program: values.program } : {}), ...over });

if (!values.workers && (values.database ?? values.entries ?? values.cut ?? values.restore) !== undefined) throw new Error("--database, --entries, --cut and --restore belong to --workers");
if (values.workers && (rollback || values.matrix || values.kills || values.rollbacks || values.library || values.nested || values.flush || values.agent !== undefined || values.program !== undefined)) throw new Error("--workers plays runs of its own, and takes only --database, --entries, --cut, --restore and --out beside it");
const several = values.workers ? workersOptions(values) : undefined;

/** Milliseconds after the release begins: before the calls, during them, as they end, and after. */
const moments = [0, 750, 1_500, 2_750, 4_000];
const kills = (what: "fork" | "service"): RunOptions[] => moments.map((after) => one("forkex", "between", { kill: { what, after } }));
const rollbacks = rollback ? [one(agent, "between", { rollback })] : cases.map((rollback) => one("forkex", "between", { rollback }));
const libraries = [...library.map((agent) => one(agent, "between")), one("openai-forkex", "between", { rollback: "once" })];
// Killing the service strikes every run there is, so those runs go one at a time.
const batches: { runs: RunOptions[]; together: number }[] = values.kills ? [{ runs: kills("fork"), together }, { runs: kills("service"), together: 1 }] : values.rollbacks || rollback ? [{ runs: rollbacks, together }] : values.library ? [{ runs: libraries, together }] : [{ together, runs: !values.matrix ? [one(agent, checkpoint, { flush: values.flush, nested: values.nested })] : written.flatMap((agent) => [
  one(agent, "between", { children: 0 }),
  ...checkpoints.map((checkpoint) => one(agent, checkpoint)),
  one(agent, "between", { flush: true }),
  one(agent, "between", { nested: true }),
  one(agent, "open", { nested: true }),
]) }];

// The machines run bundles. Built here, they can never be older than the source beside them.
const { commit, why } = source();
console.error(`building the programs that the machines will run${commit === null ? `. The recordings will name no commit: ${why}` : ""}`);
execFileSync("npm", ["run", "-s", "build"], { cwd: new URL("../..", import.meta.url), stdio: "inherit" });
if (several) process.exit(await playWorkers(several));
const directories: string[] = [];
const failures: string[] = [];
for (const { runs, together } of batches) {
  const first = directories.length;
  const waiting = [...runs.entries()];
  await Promise.all(Array.from({ length: Math.min(together, runs.length) }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [index, options] = next;
      try {
        directories[first + index] = await runExperiment({ ...options, named: runs.length > 1 });
      } catch (error) {
        failures.push(`${options.agent} ${options.checkpoint}${options.rollback ? ` rollback ${options.rollback}` : ""}: ${cleanText(error)}`);
      }
    }
  }));
}
if (values.program) console.log(directories.join("\n"));
else {
  const rows = directories.filter(Boolean).map(verify);
  console.log(table(rows));
  // Whole ids are in the evidence. An epoch's is its run's name, a slash and 24 digits.
  const short = (problem: string): string => problem.replace(/\S+\/(\w{8})\w{16}\b/g, "$1").replace(/\b(mch_\w{4})\w+/g, "$1");
  for (const { run, problems } of rows) if (problems.length > 0) console.log(`\n${run}\n${problems.map((problem) => `  ${short(problem)}`).join("\n")}`);
}
for (const failure of failures) console.error(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
