// Prints what a collector's file holds of one run, for a recording. It only reads, also while the collector runs.
//   node src/live/entries.ts DATABASE RUN
// It needs nothing else of this repository, so it can be copied to the collector's host.
import { DatabaseSync } from "node:sqlite";

/** One entry of a worker's journal, as the collector has it. */
export interface Kept { journal: string; n: number; at: number; machine: string; path: string; body: string; /** The number a claim was given. Null or 0 for what was refused, absent where there is nothing to say. */ granted?: number | null }
/** How far the collector has a worker's journal. Everything up to `through` is there, and by `upto`, on the worker's clock, that was all. */
export interface Reached { journal: string; worker: string; through: number; heard: number; upto: number | null }
export interface Collected { journals: Reached[]; entries: Kept[] }

const refused = "/forkex/refused";
/** Whether a refusal that names no run counts for this one. The collector's report goes by the same rule. */
function countsFor(run: string, declared: readonly string[], own: readonly Kept[]): (refusal: Kept) => boolean {
  const machines = new Set(declared), journals = new Set(own.map(({ journal }) => journal));
  for (const { machine, body } of own.filter(({ path }) => path !== refused)) {
    machines.add(machine);
    for (const [journal, n] of Object.entries((JSON.parse(body) as { seen?: Record<string, number> }).seen ?? {})) if (n > 0) journals.add(journal);
  }
  return ({ journal, machine, body }) => {
    const { prefix } = JSON.parse(body) as { prefix?: string };
    return prefix === undefined ? journals.has(journal) || machines.has(machine) : run.startsWith(prefix);
  };
}

export function entriesOf(file: string, run: string): Collected {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Both in one look: the collector may take more in between.
    db.exec("BEGIN");
    const journals = db.prepare("SELECT journal, worker, through, heard, upto FROM journals ORDER BY journal").all() as unknown as Reached[];
    const rows = db.prepare(`SELECT journal, n, at, machine, path, body, granted, run FROM entries WHERE run = ?1 OR (run IS NULL AND path = '${refused}') ORDER BY journal, n`).all(run) as unknown as (Omit<Kept, "granted"> & { granted: string; run: string | null })[];
    const declared = db.prepare("SELECT machine FROM expected WHERE run = ?").all(run) as { machine: string }[];
    const all = rows.map(({ granted, run: named, ...entry }) => ({ named, entry: { ...entry, ...(granted === "" ? {} : { granted: JSON.parse(granted) as number | null }) } as Kept }));
    const counts = countsFor(run, declared.map(({ machine }) => machine), all.filter(({ named }) => named !== null).map(({ entry }) => entry));
    return { journals: journals.map((one) => ({ ...one })), entries: all.filter(({ named, entry }) => named !== null || counts(entry)).map(({ entry }) => entry) };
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
