// Which machine was started from which, as the cluster itself tells it. A wrong origin is worse than none, so whatever is
// in doubt is unknown.
import { setTimeout as sleep } from "node:timers/promises";
import type { Report } from "../core/ledger.ts";

export type Origin = { machine: string } & ({ from: string; point: string } | { from: null } | { unknown: string });
export type Happened = { at: string } & ({ captured: { point: string; of: string } } | { created: string } | { other: string } | { gap: true });
/** A machine as the cluster answers it now. `from` is the point it starts from, which the cluster forgets once it runs. */
export interface Seen { id: string; from: string | null; /** Not surely still at its first start. */ begun: boolean }
export interface Cluster {
  /** What happens after the place `after`, or from now on. A `gap` says that something before it can't be told any more. */
  events(after: string | null, signal: AbortSignal): AsyncIterable<Happened>;
  machine(id: string): Promise<Seen | undefined>;
}
export interface Compared { machine: string; kind: "same" | "differs" | "undeclared" | "unknown"; detail: string }

const shortestPause = 100, longestPause = 5_000;

export interface Watching {
  signal?: AbortSignal;
  /** Ends the questions about machines that were heard of. Without it `signal` ends them too. */
  asking?: AbortSignal;
  /** Asks which machine a point was taken of, when that was not seen. */
  takenOf?: (point: string) => Promise<string | undefined>;
  wait?: (ms: number) => Promise<void>;
}

/** Tells each machine that is made from now on once, until `signal` ends it. When `told` throws, that ends it too, and is thrown. */
export async function watch(cluster: Cluster, told: (origin: Origin) => void, options: Watching = {}): Promise<void> {
  const failing = new AbortController(), orFailing = (ended?: AbortSignal): AbortSignal => AbortSignal.any([failing.signal, ...(ended ? [ended] : [])]);
  const signal = orFailing(options.signal), questions = options.asking ? orFailing(options.asking) : signal;
  let failed: { error: unknown } | undefined;
  const wait = options.wait ?? ((ms: number) => sleep(ms, undefined, { signal }).catch(() => {}));
  /** What `work` gives, or nothing once it is stopped. A promise raced with would keep all that was ever raced with it. */
  const orStopped = <Given>(work: Promise<Given>, ended = signal): Promise<Given | undefined> => new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined);
    if (ended.aborted) stop();
    else ended.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => ended.removeEventListener("abort", stop));
  });
  /** The machine each point was taken of. Null when two were named. */
  const takenOf = new Map<string, string | null>();
  const asked = new Set<string>(), asking = new Set<Promise<void>>();
  const took = (point: string, of: string): void => {
    const known = takenOf.get(point);
    takenOf.set(point, known === undefined || known === of ? of : null);
  };

  const originOf = async (machine: string): Promise<Origin> => {
    let seen: Seen | undefined;
    try {
      seen = await cluster.machine(machine);
    } catch {
      // What went wrong is not repeated, here and below: it may hold the key.
      return { machine, unknown: "Virtax gave no answer about it" };
    }
    if (!seen) return { machine, unknown: "it was gone when Virtax was asked about it" };
    if (seen.id !== machine) return { machine, unknown: "Virtax answered about another machine" };
    if (seen.begun) return { machine, unknown: "asked too late, Virtax no longer says what it started from" };
    if (seen.from === null) return { machine, from: null };
    if (options.takenOf && !takenOf.has(seen.from)) {
      const of = await options.takenOf(seen.from).catch(() => undefined);
      if (of) took(seen.from, of);
    }
    const from = takenOf.get(seen.from);
    if (from === undefined) return { machine, unknown: `its point ${seen.from} was not seen being taken` };
    if (from === null || from === machine) return { machine, unknown: `it is in doubt which machine its point ${seen.from} was taken of` };
    return { machine, from, point: seen.from };
  };
  const tell = async (machine: string): Promise<void> => {
    const origin = await orStopped(originOf(machine), questions) ?? { machine, unknown: "stopped before Virtax answered about it" };
    if (failed) return;
    try {
      told(origin);
    } catch (error) {
      failed = { error };
      failing.abort();
    }
  };

  let after: string | null = null, pause = shortestPause;
  while (!signal.aborted) {
    try {
      for await (const event of cluster.events(after, signal)) {
        // What it had already brought by then would be told to nobody.
        if (failed) break;
        after = event.at;
        pause = shortestPause;
        if ("captured" in event) took(event.captured.point, event.captured.of);
        else if ("created" in event && !asked.has(event.created)) {
          asked.add(event.created);
          const one = tell(event.created).finally(() => asking.delete(one));
          asking.add(one);
        }
      }
    } catch {
      // Taken up again below, where it was.
    }
    if (!signal.aborted) await orStopped(wait(pause));
    pause = Math.min(pause * 2, longestPause);
  }
  await Promise.all(asking);
  if (failed) throw failed.error;
}

const inWords = (origin: Origin): string => ("unknown" in origin ? origin.unknown : origin.from === null ? "made anew" : `came from ${origin.from} at ${origin.point}`);

/** What was told of one machine, as one origin. An unknown takes nothing away from what else was told. */
function settled(machine: string, origins: readonly Origin[]): Origin {
  const named = origins.filter((origin) => !("unknown" in origin));
  if (new Set(named.map(inWords)).size > 1) return { machine, unknown: `told in two ways: ${[...new Set(named.map(inWords))].join(", and ")}` };
  return named[0] ?? origins[0] ?? { machine, unknown: "it was not seen being made" };
}

/** Sets what the cluster told beside what a run declared. Forks of machines the run does not know are left out. */
export function compare(origins: readonly Origin[], declared: readonly { machine: string; from: string | null }[]): Compared[] {
  const all = new Map<string, Origin>(), expected = new Map(declared.map(({ machine, from }) => [machine, from]));
  for (const [machine, its] of Map.groupBy(origins, (origin) => origin.machine)) all.set(machine, settled(machine, its));

  /** What is known of each machine that was passed: one in a long line of copies has all the others before it. */
  const known = new Map<string, boolean>();
  const ofTheRun = (machine: string): boolean => {
    const passed = new Set<string>();
    let is: boolean | undefined;
    for (let at = machine; is === undefined;) {
      const origin = all.get(at);
      if (expected.has(at)) is = true;
      else if (passed.has(at) || !origin || "unknown" in origin || origin.from === null) is = false;
      else {
        is = known.get(at);
        passed.add(at);
        at = origin.from;
      }
    }
    for (const one of passed) known.set(one, is);
    return is;
  };

  const found: Compared[] = [];
  for (const [machine, from] of expected) {
    const origin = all.get(machine) ?? settled(machine, []);
    if ("unknown" in origin) found.push({ machine, kind: "unknown", detail: origin.unknown });
    else if (origin.from === from) found.push({ machine, kind: "same", detail: inWords(origin) });
    else found.push({ machine, kind: "differs", detail: `${inWords(origin)}, but was declared as ${from === null ? "made anew" : `coming from ${from}`}` });
  }
  for (const [machine, origin] of all) {
    if (expected.has(machine)) continue;
    if ("unknown" in origin) found.push({ machine, kind: "unknown", detail: origin.unknown });
    else if (ofTheRun(machine)) found.push({ machine, kind: "undeclared", detail: `${inWords(origin)}, and nobody declared it` });
  }
  return found;
}

/**
 * What is said of a run whose machines are set beside what the cluster told. All is well only if nothing is in doubt.
 * `isWhole` says whether all that the cluster told was heard, and is undefined when nothing was.
 */
export function checked(origins: readonly Origin[], { machines, problems }: Pick<Report, "machines" | "problems">, isWhole: boolean | undefined): { lines: string[]; isWell: boolean } {
  const isShortened = problems.some(({ kind }) => kind === "more"), isOpen = isShortened || problems.some(({ kind }) => kind === "forking");
  const found = compare(origins, machines).map((one): Compared => (isOpen && one.kind === "undeclared" ? { ...one, kind: "unknown", detail: `${one.detail}, but ${isShortened ? "the report is shortened" : "a fork isn't declared yet"}` } : one));
  const all = found.length, others = found.filter(({ kind }) => kind !== "same").length, declared = machines.length;
  const isWell = declared > 0 && others === 0 && isWhole === true && !isOpen;
  return { isWell, lines: [
    ...found.map(({ machine, kind, detail }) => `${machine} ${kind}: ${detail}`),
    ...(others === 0 ? [] : [`${others} of ${all} machines ${others === 1 ? "doesn't agree or is" : "don't agree or are"} not known, see above.`]),
    ...(isWhole === false ? ["Virtax's events have a gap, so a copy may be missing here."] : []),
    ...(isOpen ? ["A fork isn't declared yet, or the report is shortened, so a machine may be missing here."] : []),
    ...(declared === 0 ? ["The run has no declared machine."] : []),
    ...(isWell ? [declared === 1 ? "The 1 declared machine is as Virtax saw it being made, and it saw no other copy of it." : `All ${declared} declared machines are as Virtax saw them being made, and it saw no other copy of them.`] : []),
  ] };
}
