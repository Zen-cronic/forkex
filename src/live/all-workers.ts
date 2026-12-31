// `--workers`: one agent over three workers, in three runs one after the other.
import { existsSync } from "node:fs";
import { connect } from "virtax";
import { cleanText } from "../lineage/clean-text.ts";
import { brief, verify, wrong } from "../verify.ts";
import { entriesOf } from "./entries.ts";
import { playSeveral, printedBy, program, threeWorkers, type Programs, type Several } from "./workers.ts";

export interface WorkersOptions { directory: string; collect: { url: string; token: string }; programs: Programs }

/** Looked at before anything is built or made. */
export function workersOptions({ out, database, entries, cut, restore }: { out: string; database?: string | undefined; entries?: string | undefined; cut?: string | undefined; restore?: string | undefined }): WorkersOptions {
  const { FORKEX_SERVICE: url, FORKEX_COLLECT_TOKEN: token } = process.env;
  if (!url || !token) throw new Error("--workers needs a collector: give its address in FORKEX_SERVICE and its token in FORKEX_COLLECT_TOKEN");
  if (database !== undefined && entries !== undefined) throw new Error("--workers takes --database or --entries, not both");
  if (database !== undefined && !existsSync(database)) throw new Error(`--database takes the collector's file, and there is no file at ${database}`);
  if (database === undefined && entries === undefined) throw new Error("--workers needs the collector's file: --database FILE when it is on this computer, or else --entries, a program that runs src/live/entries.ts beside the file");
  if ((cut === undefined) !== (restore === undefined)) throw new Error("--cut and --restore go together, so that no worker stays without power");
  return { directory: out, collect: { url, token }, programs: { entries: database !== undefined ? async (run) => entriesOf(database, run) : printedBy(program("--entries", entries!), token), ...(cut !== undefined && restore !== undefined ? { cut: program("--cut", cut), restore: program("--restore", restore) } : {}) } };
}

/** Plays them, prints the table and what is wrong, and gives the exit status. */
export async function playWorkers({ directory, collect, programs }: WorkersOptions): Promise<number> {
  const stopping = new AbortController();
  const stop = (): void => {
    console.error(stopping.signal.aborted ? "still removing what the run made" : "stopping: what the run made is removed first");
    stopping.abort();
  };
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    return await playing({ directory, collect, programs }, stopping.signal);
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}
async function playing({ directory, collect, programs }: WorkersOptions, signal: AbortSignal): Promise<number> {
  const client = await connect();
  let nodes: string[];
  try {
    nodes = await threeWorkers(client);
  } catch (error) {
    console.error(cleanText(error));
    return 1;
  } finally {
    await client.close();
  }
  const cases: Several[] = programs.cut ? ["spread", "move", "cut"] : ["spread", "move"];
  if (!programs.cut) console.error("without --cut and --restore, no worker loses its power: two of the three runs are played");
  const failures: string[] = [], directories: string[] = [];
  for (const what of cases) {
    if (signal.aborted) break;
    try {
      directories.push(await playSeveral({ what, directory, nodes, collect, programs, signal }));
    } catch (error) {
      failures.push(`FAILED ${what}: ${cleanText(error).replace(/^Error: /, "")}`);
    }
  }
  const rows = directories.map(verify);
  if (rows.length > 0) console.log(brief(rows));
  for (const row of rows) {
    if (row.problems.length > 0) console.log(`\n${row.run} is ${row.ledgerVerdict} because\n${row.problems.map((problem) => `  ${problem}`).join("\n")}`);
    const fault = wrong(row);
    if (fault !== undefined) failures.push(`WRONG ${row.run}: ${fault}`);
  }
  for (const failure of failures) console.error(failure);
  return failures.length > 0 || signal.aborted ? 1 : 0;
}
