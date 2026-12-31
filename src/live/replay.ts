// Works out a collector's report again from a recording: from the entries of the workers' journals, and from what
// whoever forked the machines declared.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Collector } from "../core/collector.ts";
import type { Expected, Forking, Report } from "../core/ledger.ts";
import type { Collected, Kept, Reached } from "./entries.ts";

/** What the collector was told of the run, in that order. */
export type Declared = { forking: Forking } | { expect: Expected[]; forking?: string };
/** A report, and how far the collector had the journals then. */
export interface Stage { journals: Reached[]; report: Report }
/** entries.json: all that the final report rests on. */
export interface Recording { declared: Declared[]; journals: Reached[]; entries: Kept[] }

/** The journals that a report rests on: those it names, and any other with a refusal that counts for it. */
export function restsOn(report: Report, { journals, entries }: Collected): Reached[] {
  const of = new Set([...(report.workers ?? []), ...entries].map(({ journal }) => journal));
  return journals.filter(({ journal }) => of.has(journal));
}

/** What no journals and entries can be, or undefined. Reports from before the end rest on some of the entries only, so `entries` is optional. */
export function misplaced(journals: readonly Reached[], entries: readonly Kept[] = []): string | undefined {
  const through = new Map<string, number>();
  for (const one of journals) {
    if (!Number.isSafeInteger(one.through) || one.through < 0) return `the journal ${one.journal.slice(0, 8)} goes up to ${one.through}`;
    if (through.has(one.journal)) return `the journal ${one.journal.slice(0, 8)} is listed twice`;
    through.set(one.journal, one.through);
  }
  const there = new Set<string>();
  for (const { journal, n } of entries) {
    if (!Number.isSafeInteger(n) || n < 1) return `an entry has the number ${JSON.stringify(n)}`;
    const most = through.get(journal), key = `${journal} ${n}`;
    if (most === undefined) return `an entry is of the journal ${journal.slice(0, 8)}, which is not listed`;
    if (n > most) return `the journal ${journal.slice(0, 8)} goes up to ${most}, and has an entry ${n}`;
    if (there.has(key)) return `two entries are number ${n} of the journal ${journal.slice(0, 8)}`;
    there.add(key);
  }
  return undefined;
}

export function replayed(run: string, { declared, journals, entries }: Recording): Report {
  let now = 0;
  // In memory, under a name of its own, so that both can open it.
  const file = `file:replay-${randomUUID()}?mode=memory&cache=shared`, collector = new Collector(file, { now: () => now }), db = new DatabaseSync(file);
  try {
    for (const one of declared) {
      if ("expect" in one) collector.expect(run, one.expect, one.forking);
      else collector.forking(run, one.forking);
    }
    for (const { journal, worker, through, heard, upto } of journals) {
      now = heard;
      const own = entries.filter((entry) => entry.journal === journal && entry.n <= through).map(({ journal: _, ...entry }) => entry);
      collector.take({ journal, worker }, own as Parameters<Collector["take"]>[1]);
      // The entries in between are of other runs, and not in the recording. The collector had them, or it would not say so.
      db.prepare("UPDATE journals SET through = ?, upto = ? WHERE journal = ?").run(through, upto, journal);
    }
    return collector.report(run);
  } finally {
    db.close();
    collector.close();
  }
}

/** What an earlier ledger said of a problem, in the words of today. A recording keeps the words it was made with. */
const reworded: [RegExp, string][] = [
  [/^(\S+ \(.*\)) was claimed and never settled$/s, "$1 was registered, and nobody said what came of it"],
  [/^(\S+) was in flight at a capture, and (\S+) cannot tell whether its copy reached the provider$/, "the point was saved during $1, and $2 cannot tell whether that call reached the provider"],
  [/^(\S+) was unsettled in the memory of (\S+), which has not said what came of its copy$/, "the point was saved during $1, and $2 has not said what came of that call"],
  [/^1 operation\(s\) of (?=\S+ ran with the ledger out of reach$)/, "1 call of "],
  [/^(\d+) operation\(s\) of (?=\S+ ran with the ledger out of reach$)/, "$1 calls of "],
  [/(?<= has handed over )(\d+) of the (\d+) entries (?:of its ledger )?that the run needs(?=, and )/, "its ledger up to entry $1, and the run needs it up to entry $2"],
];
const inTodaysWords = (detail: string): string => reworded.reduce((text, [before, now]) => text.replace(before, now), detail);

/** Without what goes on changing while nothing happens: when each worker was last heard, and up to when that speaks. */
function lasting({ run, verdict, count, operations, epochs, problems, machines, carried, workers }: Report): unknown {
  return JSON.parse(JSON.stringify({
    run, verdict, count, operations, epochs, machines, carried,
    problems: problems.map(({ kind, detail }) => `${kind}: ${inTodaysWords(detail).replace(/ and called last at \S+$/, "")}`).sort(),
    workers: workers?.map(({ journal, worker, has, needs }) => ({ journal, worker, has: Math.min(has, needs), needs })).sort((one, other) => (one.journal < other.journal ? -1 : 1)),
  }));
}
export const agree = (one: Report, other: Report): boolean => isDeepStrictEqual(lasting(one), lasting(other));
/** Whether the recording gives this report. */
export const bearsOut = (run: string, { declared, entries }: Pick<Recording, "declared" | "entries">, { journals, report }: Stage): boolean => agree(replayed(run, { declared, journals, entries }), report);
