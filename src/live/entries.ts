// Prints what a collector's file holds of one run, for a recording. It only reads, also while the collector runs.
//   node src/live/entries.ts DATABASE RUN
// It needs nothing else of this repository, so it can be copied to the collector's host.
import { DatabaseSync } from "node:sqlite";

/** One entry of a worker's journal, as the collector has it. */
export interface Kept { journal: string; n: number; at: number; machine: string; path: string; body: string; /** The number a claim was given. Null or 0 for what was refused, absent where there is nothing to say. */ granted?: number | null }
/** How far the collector has a worker's journal. Everything up to `through` is there, and by `upto`, on the worker's clock, that was all. */
export interface Reached { journal: string; worker: string; through: number; heard: number; upto: number | null }
export interface Collected { journals: Reached[]; entries: Kept[] }

/** A request that a limit refused may have been of this run when it names no other. */
function mayBeOf(run: string, body: string): boolean {
  const { run: named, prefix = "" } = JSON.parse(body) as { run?: string; prefix?: string };
  return named === undefined ? run.startsWith(prefix) : named === run;
}

export function entriesOf(file: string, run: string): Collected {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Both in one look: the collector may take more in between.
    db.exec("BEGIN");
    const journals = db.prepare("SELECT journal, worker, through, heard, upto FROM journals ORDER BY journal").all() as unknown as Reached[];
    const rows = db.prepare("SELECT journal, n, at, machine, path, body, granted FROM entries WHERE run = ?1 OR (run IS NULL AND path = '/forkex/refused') ORDER BY journal, n").all(run) as unknown as (Omit<Kept, "granted"> & { granted: string })[];
    return {
      journals: journals.map((one) => ({ ...one })),
      entries: rows.filter(({ path, body }) => path !== "/forkex/refused" || mayBeOf(run, body)).map(({ granted, ...entry }) => ({ ...entry, ...(granted === "" ? {} : { granted: JSON.parse(granted) as number | null }) })),
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [file, run, ...more] = process.argv.slice(2);
  if (!file || !run || more.length > 0) {
    console.error("usage: node src/live/entries.ts DATABASE RUN");
    process.exitCode = 2;
  } else process.stdout.write(`${JSON.stringify(entriesOf(file, run))}\n`);
}
