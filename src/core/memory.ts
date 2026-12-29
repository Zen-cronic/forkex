// Which calls a machine remembers, and which were undone when it took another machine's place. Worked out from a report.
import type { Epoch, Operation, Report } from "./ledger.ts";

/**
 * A machine remembers a call when the call's result was in its memory at its close. `undone` is what the machines it
 * replaced, one after the other, remembered and it does not. It is null for a machine that replaced none.
 */
export type Memory = { sure: true; remembered: Operation[]; undone: Operation[] | null } | { sure: false; why: string };

class Unsure extends Error {}
const idOf = ({ epoch, seq }: { epoch: string; seq: number }): string => `${epoch}#${seq}`;

/** Exact in a VERIFIED run whose machines have one process each. It never guesses: where it cannot know, it says why. */
export function memoryOf(report: Report, machine: string): Memory {
  try {
    const { remembered, undone } = recall(report, machine);
    const listed = (ids: ReadonlySet<string>): Operation[] => report.operations.filter((operation) => ids.has(idOf(operation)));
    return { sure: true, remembered: listed(remembered), undone: undone && listed(undone) };
  } catch (error) {
    if (error instanceof Unsure) return { sure: false, why: error.message };
    throw error;
  }
}

function recall(report: Report, machine: string): { remembered: Set<string>; undone: Set<string> | null } {
  if (report.verdict !== "VERIFIED") throw new Unsure("the run is UNVERIFIED");
  // A report recorded before these were kept.
  if (!report.machines || !report.carried || report.epochs.some(({ lacks }) => !lacks)) throw new Unsure("the report does not say what each machine carried");
  const declared = new Map(report.machines.map((one) => [one.machine, one]));
  const epochs = new Map(report.epochs.map((epoch) => [epoch.id, epoch]));
  const epochsOf = Map.groupBy(report.epochs, (epoch) => epoch.machine);
  const operationsOf = Map.groupBy(report.operations, ({ epoch }) => epoch);
  const answers = new Map(report.carried.map(({ machine: by, origin, response }) => [`${by} ${origin}`, response]));
  /** The operation that has this answer: the first one, or the line of a copy that was a request of its own. */
  const answered = new Map(report.operations.map((operation) => [`${operation.from ?? idOf(operation)} ${operation.response}`, idOf(operation)]));

  /** An epoch and those it came from, up to the first. */
  const line = (epoch: Epoch): Epoch[] => {
    const all = new Set<Epoch>();
    for (let at: Epoch | undefined = epoch; at; at = at.parent === null ? undefined : epochs.get(at.parent)) {
      if (all.has(at) || (at.parent !== null && !epochs.has(at.parent))) throw new Unsure(`the epochs of ${epoch.machine} have no beginning`);
      all.add(at);
    }
    return [...all];
  };
  /** The operation whose answer `by` holds for this one: its own copy's, or that of the nearest machine it came from that finished one. */
  const heldBy = (by: string, id: string, owner: string): string => {
    const passed = new Set<string>();
    for (let at = by; at !== owner;) {
      const response = answers.get(`${at} ${id}`);
      if (response !== undefined) {
        const held = answered.get(`${id} ${response}`);
        if (held === undefined) throw new Unsure(`${at} finished ${id} with an answer the report does not have`);
        return held;
      }
      passed.add(at);
      const from = declared.get(at)?.from;
      if (!from || passed.has(from)) throw new Unsure(`${by} has ${id} in its memory and was not declared as made from ${owner}`);
      at = from;
    }
    return id;
  };
  const rememberedBy = (by: string): Set<string> => {
    const known = new Map<string, string>(), lacking = new Set<string>(), begun = new Set<string>();
    for (const own of epochsOf.get(by) ?? []) {
      let upTo = Infinity;
      for (const { id, machine: owner, parent, at, lacks } of line(own)) {
        for (const operation of operationsOf.get(id) ?? []) {
          // A copy's line is found through the operation it is a copy of.
          if (operation.seq <= upTo && operation.from === null) known.set(idOf(operation), owner);
        }
        if (parent === null) begun.add(id);
        for (const seq of lacks) lacking.add(`${parent}#${seq}`);
        upTo = at ?? 0;
      }
    }
    if (begun.size > 1) throw new Unsure(`${by} had more than one process`);
    return new Set([...known].flatMap(([id, owner]) => (lacking.has(id) ? [] : [heldBy(by, id, owner)])));
  };

  if (!declared.has(machine)) throw new Unsure(`${machine} is not a declared machine of the run`);
  const replaced = new Set<string>();
  for (let at = declared.get(machine)!.replaces; at !== null; at = declared.get(at)!.replaces) {
    if (!declared.has(at)) throw new Unsure(`${at} was replaced and is not a declared machine of the run`);
    if (at === machine || replaced.has(at)) throw new Unsure(`${at} is said to have replaced itself`);
    replaced.add(at);
  }
  const remembered = rememberedBy(machine);
  if (replaced.size === 0) return { remembered, undone: null };
  return { remembered, undone: new Set([...replaced].flatMap((old) => [...rememberedBy(old)]).filter((id) => !remembered.has(id))) };
}
