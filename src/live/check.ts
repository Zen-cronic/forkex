// What a recorded run over several workers must show, from its files alone. `src/verify.ts` has checked by then what every run must show.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Report } from "../core/ledger.ts";
import { bearsOut, misplaced, type Recording, type Stage } from "./replay.ts";

/** The longest until a report waits for the worker without power, and for it alone, in ms. */
export const longestUnnamed = 10_000;
interface State { phase?: unknown; marker?: unknown; answers?: unknown; calling?: unknown }
interface Cast { id: string; from: string | null; replaces: string | null; on: string[]; last?: State; again?: State; done?: State }
interface Manifest { run: string; outcome: string; machines: Cast[]; cleanupFailures?: unknown; workers?: { what?: unknown; names?: unknown; cut?: unknown }; moved?: State; cut?: { namedMs?: unknown } }
interface Seen { manifest: Manifest; machines: Cast[]; final: Report; receipts: string[]; before?: Stage; dark?: Stage }

const names = ["worker-0", "worker-1", "worker-2"];
/** The machines of each case, in the order they were made: the workers of each, which one it comes from, and whose place it took. */
const casts: Record<string, { said: string; machines: { on: string[]; from: number | null; replaces?: number }[]; receipts: number; undone: number | null }> = {
  spread: { said: "copies on other workers", receipts: 5, undone: 1, machines: [
    { on: ["worker-0"], from: null }, { on: ["worker-1"], from: 0 }, { on: ["worker-2"], from: 0 }, { on: ["worker-2"], from: 1, replaces: 1 },
  ] },
  move: { said: "moved during a call", receipts: 3, undone: 0, machines: [{ on: ["worker-1", "worker-2"], from: null }] },
  cut: { said: "a worker lost its power", receipts: 8, undone: null, machines: [
    { on: ["worker-0"], from: null }, { on: ["worker-0"], from: 0 }, { on: ["worker-1"], from: 0 }, { on: ["worker-2"], from: 0 },
  ] },
};
export const saidOf = (what: string): string => (Object.hasOwn(casts, what) ? casts[what]!.said : "several workers, in no known way");
/** What only a run over several workers leaves behind. */
export const isSeveral = (directory: string): boolean => ["entries.json", "before.json", "dark.json"].some((file) => existsSync(join(directory, file)));

/** The workers that a report still waits for. */
const waitedFor = ({ problems }: Report): string[] => [...new Set(problems.filter(({ kind }) => kind === "absent" || kind === "unheard").map(({ detail }) => detail.split(",")[0]!))];
const isList = (value: unknown): value is unknown[] => Array.isArray(value);
const made = ({ operations }: Report, { id }: Cast): number => operations.filter(({ machine }) => machine === id).length;
const isDone = ({ done }: Cast): boolean => done?.phase === "done";

function wrongSpread({ machines, final }: Seen): string | undefined {
  if (!machines.every(isDone)) return "a machine never said that it was done";
  const idle = machines.find((one) => made(final, one) === 0);
  return idle && `${idle.id} made no call`;
}
function wrongMove({ manifest: { moved }, machines: [agent] }: Seen): string | undefined {
  if (!isDone(agent!)) return "the agent never said that it was done";
  if (typeof moved?.marker !== "string" || moved.marker === "" || moved.marker !== agent!.done!.marker) return "nothing shows that it is the same process after the move";
  return isList(moved.calling) && moved.calling.length === 1 && isList(moved.answers) && moved.answers.length === 1 ? undefined : "nothing shows that a call was under way during the move";
}
function wrongCut({ manifest: { cut }, machines, final, before, dark }: Seen): string | undefined {
  const struck = machines[2]!, worker = struck.on[0]!;
  if (!before || !dark) return "there is no report from before the cut, or none from while the worker was dark";
  if (waitedFor(before.report).length > 0) return "a worker was missing before the cut";
  const [answered, underWay, ...more] = before.report.operations.filter(({ machine }) => machine === struck.id);
  if (answered?.outcome !== "ok" || underWay?.outcome !== null || more.length > 0) return `the machine on ${worker} had not one call answered and one under way at the cut`;
  if (dark.report.verdict !== "UNVERIFIED") return `the verdict was ${dark.report.verdict} while ${worker} was dark`;
  if (!isDeepStrictEqual(waitedFor(dark.report), [worker])) return `the report from while ${worker} was dark does not name it, and it alone`;
  if (typeof cut?.namedMs !== "number" || !(cut.namedMs >= 0 && cut.namedMs <= longestUnnamed)) return `${worker} was named ${typeof cut?.namedMs === "number" ? `${cut.namedMs} ms` : "at no known time"} after the cut, and ${longestUnnamed} ms are allowed`;
  if (!machines.every((one) => one === struck || isDone(one))) return "a machine on another worker never said that it was done";
  if (struck.done || typeof struck.again?.marker !== "string" || struck.again.marker === struck.last?.marker) return `nothing shows that the program on ${worker} began anew`;
  const late = machines.filter((one) => one !== struck).find((one) => made(final, one) <= made(before.report, one));
  if (late) return `${late.id} made no call after the cut`;
  // That process is gone and never closed, so nobody can know what else it did.
  if (final.verdict !== "UNVERIFIED") return `the verdict is ${final.verdict}, and a process that never closed leaves a run UNVERIFIED`;
  return final.problems.length > 0 ? undefined : "the verdict is UNVERIFIED, and no problem says why";
}
const further: Record<string, (seen: Seen) => string | undefined> = { spread: wrongSpread, move: wrongMove, cut: wrongCut };

export function wrongSeveral(directory: string): string | undefined {
  const json = <Thing>(file: string): Thing => JSON.parse(readFileSync(join(directory, file), "utf8")) as Thing;
  const manifest = json<Manifest>("manifest.json"), { run, machines, workers } = manifest, what = String(workers?.what);
  if (!Object.hasOwn(casts, what)) return "the evidence is of a run over several workers, and the manifest does not say which";
  const want = casts[what]!;
  if (!run.startsWith(`forkex-between-workers-${what}-`)) return `the name of the run, ${run}, is not one of a run called ${what}`;
  if (!isDeepStrictEqual(workers!.names, names) || (what === "cut" ? workers!.cut !== "worker-1" : workers!.cut !== undefined)) return "the workers are not those of its case";
  if (manifest.outcome !== "completed") return "the run was not completed";
  if (manifest.cleanupFailures !== undefined) return "something that the run made was not removed";
  const idOf = (index: number | null | undefined): string | null => (index === null || index === undefined ? null : machines[index]?.id ?? "");
  const cast = want.machines.map(({ on, from, replaces }) => ({ on, from: idOf(from), replaces: idOf(replaces) }));
  if (!isDeepStrictEqual(machines.map(({ on, from, replaces }) => ({ on, from, replaces })), cast)) return "the machines are not those of its case";

  const final = json<Report>("ledger.json"), { declared, journals, entries } = json<Recording>("entries.json");
  const impossible = misplaced(journals, entries);
  if (impossible !== undefined) return `entries.json can't be: ${impossible}`;
  if (!isDeepStrictEqual(final.machines, machines.map(({ id, from, replaces }) => ({ machine: id, from, replaces })))) return "the report has other machines than the manifest";
  if (!bearsOut(run, { declared, entries }, { journals, report: final })) return "ledger.json is not what the recorded entries give";
  const worker = new Map(journals.map((one) => [one.journal, one.worker])), went = Map.groupBy([...entries].sort((one, other) => one.at - other.at), ({ machine }) => machine);
  const strayed = machines.find(({ id, on }) => !isDeepStrictEqual([...new Set((went.get(id) ?? []).map(({ journal }) => worker.get(journal)))], on));
  if (strayed) return `the entries of ${strayed.id} are not from the workers it was on`;
  if (waitedFor(final).length > 0) return `the report still waits for ${waitedFor(final).join(" and ")}`;

  const receipts = readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { id: string }).id);
  if (receipts.length !== want.receipts) return `there are ${receipts.length} receipts, and ${want.receipts} were due`;
  if (final.count !== final.operations.length || final.count !== receipts.length) return `the count is ${final.count}, and there are ${receipts.length} receipts`;
  // Each call that was answered has the receipt of its own. The cut leaves one that never was.
  const responses = final.operations.flatMap(({ outcome, response }) => (outcome === "ok" && response !== null ? [response] : []));
  if (new Set(responses).size !== responses.length || !responses.every((id) => receipts.includes(id))) return "two calls have one answer, or an answer has no receipt";
  if (responses.length !== receipts.length - (what === "cut" ? 1 : 0)) return "a call has no answer that a receipt bears out";
  if (what !== "cut" && (final.verdict !== "VERIFIED" || final.problems.length > 0)) return `the verdict is ${final.verdict}, and VERIFIED was due`;
  const seen: Seen = { manifest, machines, final, receipts };
  if (what === "cut") {
    for (const file of ["before", "dark"] as const) {
      const stage = seen[file] = json<Stage>(`${file}.json`), odd = misplaced(stage.journals);
      if (odd !== undefined) return `${file}.json can't be: ${odd}`;
      if (!bearsOut(run, { declared, entries }, stage)) return `${file}.json is not what the recorded entries give`;
    }
  }
  return further[what]!(seen);
}
/** How many calls must be undone, or null where nobody can know. */
export const undoneOf = (what: string): number | null => casts[what]?.undone ?? null;
