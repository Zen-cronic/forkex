// Which calls a machine remembers, and which were undone when it took another machine's place, or in a whole run. Worked
// out from a report.
import type { Epoch, Operation, Problem, Report } from "./ledger.ts";

/**
 * A machine remembers a call when the call's result was in its memory at its close. `undone` is what the machines it
 * replaced, one after the other, remembered and it does not. It is null for a machine that replaced none.
 */
export type Memory = { sure: true; remembered: Operation[]; undone: Operation[] | null } | { sure: false; why: string };

/** The calls of a run that none of its standing machines remembers. A machine stands when no other took its place. */
export type Undone = { sure: true; undone: Operation[] } | { sure: false; why: string };

/**
 * The calls that are certainly undone, also in a run that is UNVERIFIED because a machine crashed. `undone` have the
 * provider's id of their answer. `open` have none, so nobody here knows whether the provider answered. In an UNVERIFIED
 * run both may leave out some, and name none that a standing machine remembers.
 */
export type AtLeast = { sure: true; undone: Operation[]; open: Operation[] } | { sure: false; why: string };

class Unsure extends Error {}
const idOf = ({ epoch, seq }: { epoch: string; seq: number }): string => `${epoch}#${seq}`;

/** Exact in a VERIFIED run whose machines have one process each. It never guesses: where it cannot know, it says why. */
export function memoryOf(report: Report, machine: string): Memory {
  return whenSure(() => {
    const { replacedBy, recall } = recalling(report);
    const replaced = replacedBy(machine), remembered = new Set<Operation>(), undone = new Set<Operation>();
    recall(machine, (operation) => remembered.add(operation));
    for (const old of replaced) recall(old, (operation) => void (remembered.has(operation) || undone.add(operation)));
    const listed = (some: ReadonlySet<Operation>): Operation[] => report.operations.filter((operation) => some.has(operation));
    return { sure: true, remembered: listed(remembered), undone: replaced.length === 0 ? null : listed(undone) };
  });
}

/** Sure when `memoryOf` is, for every standing machine. */
export function undoneIn(report: Report): Undone {
  return whenSure(() => {
    const { replacedBy, recall } = recalling(report);
    const gone = new Set(report.machines.map(({ replaces }) => replaces)), kept = new Set<Operation>(), followed = new Set<string>();
    for (const { machine } of report.machines) {
      if (gone.has(machine)) continue;
      const replaced = replacedBy(machine);
      recall(machine, (operation) => kept.add(operation));
      followed.add(machine);
      for (const old of replaced) {
        // Read only to be sure of it, and once, however many came after it.
        if (!followed.has(old)) recall(old, () => {});
        followed.add(old);
      }
    }
    const lost = report.machines.find(({ machine }) => !followed.has(machine));
    if (lost) throw new Unsure(`${lost.machine} was replaced by no machine that still stands`);
    return { sure: true, undone: report.operations.filter((operation) => !kept.has(operation)) };
  });
}

/** The problems that only say what is not known of a call, or of a machine that `mayRemember` looks at itself. */
const harmless: ReadonlySet<string> = new Set(["unclosed", "unsettled", "uncertain", "silent"] satisfies Problem["kind"][]);
/** With each of the others a machine may remember a call that the report doesn't show in its memory. */
const reasons: Partial<Record<string, string>> = {
  missed: "a call may have been made without a number, and a machine may remember it",
  conflict: "what was reported of the run contradicts itself",
  gap: "a part of the ledger is missing",
  unexpected: "a machine was heard of that nobody declared, or that has the memory of one it was not made from",
  undeclared: "not every machine of the run was declared",
  forking: "a fork was announced and its machines were never declared",
  restarted: "a machine began more than once, so its process may have restarted",
  repeated: "two calls have the same answer id",
  more: "the run has more problems than its report lists",
  absent: "a part of what a worker knows of the run has not arrived",
  unheard: "a worker has not said that it has told all it knows of the run",
  twice: "one machine may have run twice",
} satisfies Record<Exclude<Problem["kind"], "unclosed" | "unsettled" | "uncertain" | "silent">, string>;

/** What `undoneIn` says of a VERIFIED run. Of another one it leaves out every call that a standing machine may remember. */
export function atLeast(report: Report): AtLeast {
  if (report.verdict === "VERIFIED") {
    const said = undoneIn(report);
    return said.sure ? { ...said, open: [] } : said;
  }
  return whenSure(() => {
    const problem = report.problems.find(({ kind }) => !harmless.has(kind));
    if (problem) throw new Unsure(reasons[problem.kind] ?? `the run has a problem of the kind ${problem.kind}`);
    const isKept = mayRemember(report), lost = report.operations.filter((operation) => !isKept(operation));
    return { sure: true, undone: lost.filter(({ response }) => response !== null), open: lost.filter(({ response }) => response === null) };
  });
}

/** Whether a standing machine may remember an operation. Each epoch and machine is passed once, however many stand. */
function mayRemember(report: Report): (operation: Operation) => boolean {
  needWhole(report);
  const declared = new Map(report.machines.map((one) => [one.machine, one])), epochs = new Map(report.epochs.map((epoch) => [epoch.id, epoch]));
  const gone = new Set(report.machines.map(({ replaces }) => replaces)), standing = report.machines.filter(({ machine }) => !gone.has(machine));

  const followed = new Set<string>();
  for (const { machine } of standing) {
    for (let at: string | null = machine; at !== null && !followed.has(at); at = declared.get(at)!.replaces) {
      if (!declared.has(at)) throw new Unsure(`${at} was replaced and is not a declared machine of the run`);
      followed.add(at);
    }
  }
  const lost = report.machines.find(({ machine }) => !followed.has(machine));
  if (lost) throw new Unsure(`${lost.machine} was replaced by no machine that still stands`);

  /** The first of the epochs that each one came from. */
  const firsts = new Map<string, string>();
  for (const epoch of report.epochs) {
    const passed = new Set<string>();
    let at = epoch;
    while (at.parent !== null && !firsts.has(at.id)) {
      const parent = epochs.get(at.parent);
      if (!parent || passed.has(at.id)) throw new Unsure(`the epochs of ${epoch.machine} have no beginning`);
      passed.add(at.id);
      at = parent;
    }
    const first = firsts.get(at.id) ?? at.id;
    for (const id of passed.add(at.id)) firsts.set(id, first);
  }

  /** Up to which number the calls of an epoch may be remembered. */
  const reach = new Map<string, number>(), answers = new Set<string>();
  const raise = (epoch: string, to: number): void => void reach.set(epoch, Math.max(reach.get(epoch) ?? 0, to));
  const epochsOf = Map.groupBy(report.epochs, ({ machine }) => machine), carriedBy = Map.groupBy(report.carried, ({ machine }) => machine);
  /** Those gone up from, and whether all above them counted. */
  const risen = new Map<string, boolean>(), sources = new Set<string>();
  for (const { machine } of standing) {
    const own = epochsOf.get(machine) ?? [];
    if (own.length === 0 || own.some(({ closed }) => !closed)) throw new Unsure(`${machine} is still in place and has not said it is done`);
    if (new Set(own.map(({ id }) => firsts.get(id))).size > 1) throw new Unsure(`${machine} had more than one process`);
    for (const one of own) {
      raise(one.id, Infinity);
      let isOpen = false;
      for (let at = one; at.parent !== null; at = epochs.get(at.parent)!) {
        // Until a machine has closed, the ledger may not know how much it had from the one before.
        isOpen ||= at.closed === 0;
        if (risen.get(at.id) === true || risen.get(at.id) === isOpen) break;
        risen.set(at.id, isOpen);
        raise(at.parent, isOpen ? Infinity : at.at ?? Infinity);
      }
    }
    for (let at: string | null | undefined = machine; at && !sources.has(at); at = declared.get(at)?.from) {
      sources.add(at);
      for (const { origin, response } of carriedBy.get(at) ?? []) {
        const hash = origin.lastIndexOf("#");
        raise(origin.slice(0, hash), Number(origin.slice(hash + 1)));
        answers.add(response);
      }
    }
  }
  const isKept = ({ epoch, seq, response }: Operation): boolean => seq <= (reach.get(epoch) ?? 0) || (response !== null && answers.has(response));
  const kept = new Set(report.operations.filter(isKept).map(idOf));
  return (operation) => kept.has(idOf(operation)) || (operation.from !== null && kept.has(operation.from));
}

/** The provider's ids for the answers of the undone calls. None when it is not sure which those are. */
export function undoneAnswers(report: Report): Set<string> {
  const said = undoneIn(report);
  return new Set(said.sure ? said.undone.flatMap(({ response }) => response ?? []) : []);
}

function whenSure<Answer>(work: () => Answer): Answer | { sure: false; why: string } {
  try {
    return work();
  } catch (error) {
    if (error instanceof Unsure) return { sure: false, why: error.message };
    throw error;
  }
}

/** What a machine said of an operation that another one claimed: the answers it got, or that it never heard of the grant. */
interface Said { answers: string[]; lacks: boolean }
interface Recalling {
  /** The machines it replaced, one after the other. */
  replacedBy: (machine: string) => string[];
  /** Hands over each operation the machine remembers. No list of them is kept for each machine, since a run may have many of both. */
  recall: (machine: string, each: (operation: Operation) => void) => void;
}
/** A report recorded before these were kept is refused. */
function needWhole(report: Report): asserts report is Report & Required<Pick<Report, "carried">> {
  if (!report.machines || !report.carried || report.epochs.some(({ lacks }) => !lacks)) throw new Unsure("the report does not say what each machine carried");
}
/** Reads the report once, for however many machines are asked about. */
function recalling(report: Report): Recalling {
  if (report.verdict !== "VERIFIED") throw new Unsure("the run is UNVERIFIED");
  needWhole(report);
  const declared = new Map(report.machines.map((one) => [one.machine, one]));
  const epochs = new Map(report.epochs.map((epoch) => [epoch.id, epoch]));
  const epochsOf = Map.groupBy(report.epochs, (epoch) => epoch.machine);
  const carriedBy = Map.groupBy(report.carried, ({ machine }) => machine);

  /** By operation, then by machine. Most operations have nothing here. */
  const said = new Map<string, Map<string, Said>>();
  const saidBy = (id: string, machine: string): Said => {
    const all = said.get(id) ?? new Map<string, Said>(), one = all.get(machine) ?? { answers: [], lacks: false };
    said.set(id, all.set(machine, one));
    return one;
  };
  for (const { machine, origin, response } of report.carried) saidBy(origin, machine).answers.push(response);
  for (const { machine, parent, lacks } of report.epochs) for (const seq of lacks) saidBy(`${parent}#${seq}`, machine).lacks = true;

  /** Those that were claimed in an epoch. A copy's line is found through the operation it is a copy of. */
  const claimedIn = new Map<string, { id: string; operation: Operation }[]>();
  /** The operation that has this answer: the first one, or the line of a copy that was a request of its own. */
  const answered = new Map<string, Operation>();
  for (const operation of report.operations) {
    const id = idOf(operation), origin = operation.from ?? id;
    if (said.has(origin)) answered.set(`${origin} ${operation.response}`, operation);
    if (operation.from !== null) continue;
    const claimed = claimedIn.get(operation.epoch);
    if (claimed) claimed.push({ id, operation });
    else claimedIn.set(operation.epoch, [{ id, operation }]);
  }

  /** An epoch and those it came from, up to the first. */
  const line = (epoch: Epoch): Epoch[] => {
    const all = new Set<Epoch>();
    for (let at: Epoch | undefined = epoch; at; at = at.parent === null ? undefined : epochs.get(at.parent)) {
      if (all.has(at) || (at.parent !== null && !epochs.has(at.parent))) throw new Unsure(`the epochs of ${epoch.machine} have no beginning`);
      all.add(at);
    }
    return [...all];
  };
  /** A machine and those it was made from, the nearest first. */
  const sourcesOf = (machine: string): string[] => {
    const all = new Set<string>();
    for (let at: string | null | undefined = machine; at && !all.has(at); at = declared.get(at)?.from) all.add(at);
    return [...all];
  };
  /** How far the machine's memory goes in each epoch. */
  const reachOf = (machine: string, sources: readonly string[]): Map<string, number> => {
    const reach = new Map<string, number>(), begun = new Set<string>();
    const raise = (epoch: string, to: number): void => void reach.set(epoch, Math.max(reach.get(epoch) ?? 0, to));
    for (const own of epochsOf.get(machine) ?? []) {
      let upTo = Infinity;
      for (const { id, parent, at } of line(own)) {
        raise(id, upTo);
        if (parent === null) begun.add(id);
        upTo = at ?? 0;
      }
    }
    if (begun.size > 1) throw new Unsure(`${machine} had more than one process`);
    // It may have read a grant that its source lost. Then only what it carried tells that its memory reached it. That holds
    // in the epochs it came from alone: a copy that lost the grant of the very first claim began one with no parent, and
    // has nothing of what its sources did.
    for (const source of sources) {
      for (const { origin } of carriedBy.get(source) ?? []) {
        const at = origin.lastIndexOf("#"), epoch = origin.slice(0, at);
        if (reach.has(epoch)) raise(epoch, Number(origin.slice(at + 1)));
        else if (source === machine) throw new Unsure(`${machine} finished ${origin}, and none of its epochs came from that one`);
      }
    }
    return reach;
  };
  /** The operation whose answer the first of `sources` holds for this one. The nearest that said something of it decides. */
  const heldBy = (sources: readonly string[], id: string, operation: Operation, owner: string): Operation | undefined => {
    const all = said.get(id);
    for (const at of sources) {
      if (at === owner) break;
      const one = all?.get(at);
      if (!one) continue;
      const [response] = one.answers;
      if (response === undefined) return undefined;
      if (one.lacks) throw new Unsure(`${at} finished ${id} and never heard that it was granted`);
      // Which of the two a copy came with is not known, whatever it answered itself.
      const unclear = sources.slice(0, sources.indexOf(owner)).find((source) => (all?.get(source)?.answers.length ?? 0) > 1);
      if (unclear) throw new Unsure(`${unclear} gave two different answers to ${id}`);
      const held = answered.get(`${id} ${response}`);
      if (!held) throw new Unsure(`${at} finished ${id} with an answer the report does not have`);
      return held;
    }
    return operation;
  };

  const recall: Recalling["recall"] = (machine, each) => {
    const sources = sourcesOf(machine), all = new Set(sources);
    for (const [epoch, upTo] of reachOf(machine, sources)) {
      const owner = epochs.get(epoch)?.machine, isSource = owner !== undefined && all.has(owner);
      for (const { id, operation } of claimedIn.get(epoch) ?? []) {
        if (operation.seq > upTo) continue;
        if (!isSource) throw new Unsure(`${machine} has ${id} in its memory and was not declared as made from ${owner}`);
        const held = said.has(id) ? heldBy(sources, id, operation, owner) : operation;
        if (held) each(held);
      }
    }
  };
  const replacedBy = (machine: string): string[] => {
    if (!declared.has(machine)) throw new Unsure(`${machine} is not a declared machine of the run`);
    const replaced = new Set<string>();
    for (let at = declared.get(machine)!.replaces; at !== null; at = declared.get(at)!.replaces) {
      if (!declared.has(at)) throw new Unsure(`${at} was replaced and is not a declared machine of the run`);
      if (at === machine || replaced.has(at)) throw new Unsure(`${at} is said to have replaced itself`);
      replaced.add(at);
    }
    return [...replaced];
  };
  return { replacedBy, recall };
}
