// One random history of machines that crash, played with real clients and a real ledger. at-least-random.test.ts says what
// it is for. The histories of play.ts are not touched by it: this one has its own numbers.
import { Ledger, type Expected, type Report } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { held, wrongly, type AtLeastOf } from "./at-least-of.ts";
import { Process, type Pending } from "./process.ts";
import { from as numbers } from "./workers.ts";

interface Machine { id: string; process: Process; replaced: boolean; killed: boolean; closing: boolean }
/** `middle` counts the answers that were given while a machine that crashed stands between two epochs of a machine in place. */
export interface Crashed { asked: number; sure: number; unverified: number; undone: number; open: number; kept: number; middle: number; why: string[]; mistakes: string[]; openMistakes: string[] }

/** Whether the way up from a machine in place leads over an epoch that was never closed. */
const overACrash = ({ epochs, machines }: Report): boolean => {
  const replaced = new Set(machines.map(({ replaces }) => replaces)), byId = new Map(epochs.map((one) => [one.id, one]));
  return epochs.some((own) => {
    if (replaced.has(own.machine)) return false;
    for (let up = byId.get(own.parent ?? ""); up; up = byId.get(up.parent ?? "")) if (up.closed === 0 && up.parent !== null) return true;
    return false;
  });
};

export async function crash(seed: number, atLeast: AtLeastOf): Promise<Crashed> {
  const random = numbers(seed);
  const chance = (p: number): boolean => random() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  let made = 0, clock = 0;
  const fresh = (): string => `value-${++made}`;
  const ledger = new Ledger(":memory:", () => clock);
  // Most histories lose little but what the crashes take: a claim that is lost three times leaves a call without a number, and then nothing is sure.
  const rough = pick([0, 0, 0.05, 0.05, 0.5]), slow = pick([0.1, 0.3, 1]);
  const said: Crashed = { asked: 0, sure: 0, unverified: 0, undone: 0, open: 0, kept: 0, middle: 0, why: [], mistakes: [], openMistakes: [] };
  const machines: Machine[] = [], points: { of: Machine; at: number; memory: Process }[] = [];
  const add = (process: Process, declared: { from: null } | { from: string; at: number; replaces?: string }): Machine => {
    const machine: Machine = { id: `m${machines.length}`, process, replaced: false, killed: false, closing: false };
    machines.push(machine);
    ledger.expect("r", [{ machine: machine.id, ...declared } as Expected]);
    return machine;
  };
  /** What a copy finds of the answers that were on their way to its source. */
  const arrived = ({ path }: Pending): boolean => path.endsWith("/claim") && chance(0.5);
  const reach = ({ id }: Machine, pending: Pending): void => {
    let answer: unknown;
    try {
      answer = { status: 200, text: JSON.stringify(tell(ledger, id, pending.path, pending.body)) };
    } catch (error) {
      answer = { status: 400, text: String(error) };
    }
    pending.reached = { answer };
  };
  /** One thing that the machine waits for happens. */
  const advance = async (machine: Machine, n: number): Promise<void> => {
    const { process } = machine, pending = process.pending.get(n)!;
    const end = (value: unknown, failed = false): Promise<void> => process.take({ end: n, value, failed });
    if (pending.kind === "wait" || pending.kind === "limit") await end(undefined);
    else if (pending.kind === "call") {
      if (pending.dead && chance(0.5)) await end(undefined, true);
      else if (pending.reached) await end(pending.reached.answer);
      else if (chance(0.3)) pending.reached = { answer: fresh() };
      else await end(chance(0.02) ? null : fresh());
    } else if (pending.dead || (!pending.reached && chance(rough))) await end(undefined, true);
    else {
      if (!pending.reached) reach(machine, pending);
      // Its answer may take a while, and a crash or a point may come first.
      if (chance(0.85)) await (chance(rough) ? end(undefined, true) : end(pending.reached!.answer));
    }
  };
  const waiting = ({ process }: Machine): number[] => [...process.pending].filter(([, { kind }]) => kind !== "limit" || process.pending.size === 1).map(([n]) => n);
  /** Some claims are slow: a point then keeps one that says less than its machine has done since. */
  const quick = (machine: Machine): number[] => {
    const all = waiting(machine), some = all.filter((n) => !machine.process.pending.get(n)!.path.endsWith("/claim") || chance(slow));
    return some.length > 0 ? some : all;
  };
  const point = async (of: Machine): Promise<void> => {
    points.push({ of, at: clock, memory: await of.process.copy(fresh, chance(0.9), arrived) });
  };
  const rollBack = async ({ of, at, memory }: (typeof points)[number], old: Machine | undefined, crashes: boolean): Promise<void> => {
    const machine = add(await memory.copy(fresh, chance(0.9), arrived), { from: of.id, at, ...(old ? { replaces: old.id } : {}) });
    machine.closing = memory.inputs.some((input) => "do" in input && input.do === "close");
    if (old) Object.assign(old, { replaced: true, killed: old.killed || crashes });
  };
  const close = async (machine: Machine): Promise<void> => {
    machine.closing = true;
    await machine.process.take({ do: "close" });
  };
  const ask = (): void => {
    const report = ledger.report("r"), answer = atLeast(report);
    said.asked++;
    if (!answer.sure) {
      said.why.push(answer.why);
      return;
    }
    const standing = machines.filter(({ replaced }) => !replaced).map(({ process }) => process);
    const { answers } = held(standing), wrong = wrongly(answer, standing), where = `seed ${seed}, step ${clock}: `;
    said.sure++;
    if (report.verdict === "UNVERIFIED") {
      said.unverified++;
      said.undone += answer.undone.length;
      said.open += answer.open.length;
      said.kept += report.operations.filter(({ response }) => response !== null && answers.has(response)).length;
      if (overACrash(report)) said.middle++;
      if (answer.undone.some(({ response }) => response === null)) said.mistakes.push(`${where}a call without an answer's id is called undone`);
    }
    if (wrong.undone.length > 0) said.mistakes.push(`${where}a machine in place remembers ${wrong.undone.join(", ")}`);
    if (wrong.open.length > 0) said.openMistakes.push(`${where}a machine in place remembers ${wrong.open.join(", ")}`);
  };

  add(new Process([], fresh), { from: null });
  // In half of the histories one replacement follows another: each does some work, several calls at a time, and crashes soon
  // after a point was taken of it, from which the next is made.
  for (let lives = chance(0.5) ? 2 + Math.floor(random() * 2) : 0; lives > 0; lives--) {
    const machine = machines.at(-1)!;
    for (let left = 6 + Math.floor(random() * 12); left > 0; left--, clock++) {
      const moves = quick(machine);
      if (machine.process.pending.size < 4 && (moves.length === 0 || chance(0.4))) await machine.process.take({ do: "start" });
      else await advance(machine, pick(moves));
    }
    await point(machine);
    for (let left = Math.floor(random() * 4); left > 0 && waiting(machine).length > 0; left--, clock++) await advance(machine, pick(waiting(machine)));
    await rollBack(points.at(-1)!, machine, chance(0.8));
  }
  const steps = clock + (clock > 0 ? 5 : 30) + Math.floor(random() * 30);
  for (; clock < steps; clock++) {
    const alive = machines.filter(({ killed }) => !killed), working = alive.filter(({ closing }) => !closing);
    // The machine made last is played the most, and points are taken of it the most.
    const newest = alive.at(-1)!, one = chance(0.7) ? newest : pick(alive);
    const claimed = [...one.process.pending.values()].some(({ path, reached }) => path.endsWith("/claim") && !reached);
    if (points.length < 6 && one.process.inputs.length > 3 && chance(claimed ? 0.25 : 0.1)) {
      await point(one);
      continue;
    }
    if (points.length > 0 && machines.length < 6 && chance(0.12)) {
      const from = chance(0.7) ? points.at(-1)! : pick(points);
      await rollBack(from, chance(0.9) ? pick(machines.filter(({ replaced }) => !replaced)) : undefined, chance(0.7));
      continue;
    }
    // One that was replaced may crash at any moment, and now and then closes before.
    const old = machines.find(({ replaced, killed }) => replaced && !killed);
    if (old && chance(0.15)) {
      if (chance(0.7)) old.killed = true;
      else if (!old.closing) await close(old);
      continue;
    }
    if (chance(0.01) && !one.closing) {
      await close(one);
      continue;
    }
    const moves = quick(one);
    if (working.includes(one) && one.process.pending.size < 5 && (moves.length === 0 || chance(0.35))) await one.process.take({ do: "start" });
    else if (moves.length > 0) await advance(one, pick(moves));
    if (chance(0.03)) ask();
  }
  // Every machine in place ends its work and closes, in any order, and of the others only some.
  const last = machines.filter(({ replaced, killed }) => !killed && (!replaced || chance(0.3)));
  for (let left = last; left.length > 0; left = last.filter((machine) => !machine.closing || waiting(machine).length > 0)) {
    clock++;
    const machine = pick(left), moves = waiting(machine);
    if (!machine.closing && (moves.length === 0 || chance(0.1))) await close(machine);
    else if (moves.length > 0) await advance(machine, pick(moves));
  }
  ask();
  ledger.close();
  return said;
}
