// Holds back the new calls of one machine while a point of it is saved, and counts those that are still open. All of it is
// in memory, from the requests that pass: neither the ledger nor the journal knows of it. What passed before this service
// started is read from the ledger's report when a gate is closed.
import type { Report } from "../core/ledger.ts";
import { claimIn, object, refuse, whole, word } from "../core/told.ts";

/** What a client that waits says in each claim. In a header, because the body is kept and handed on. */
export const waitsHeader = "forkex-waits";
/** After how long a claim that has to wait is to ask again, in ms. */
const again = 100;
/** The shortest and the longest that a gate is closed, in ms. The longest call that is waited for, and a minute to save the point. */
const shortest = 1_000, longest = 660_000;
/** For how long a gate that is open again can be asked how it ended, in ms. */
const remembered = 60_000;
/** Machines and runs that are known at a time. One that was forgotten is as one that this service never heard, as after a restart. */
const mostKnown = 10_000;
/** Claims of calls that are over, for each machine and run, that are still known when they arrive once more. */
const mostOver = 256;
/** Calls of others that one machine may name as open in a run. A client names 10,000 at most. */
const mostNamed = 20_000;

/** Whole numbers, as runs in order. They stay few however many there are: only a gap begins another run. */
class Numbers {
  readonly #runs: [from: number, to: number][] = [];
  #at(n: number): number {
    let at = this.#runs.length;
    // New ones are near the end.
    while (at > 0 && this.#runs[at - 1]![0] > n) at--;
    return at;
  }
  has(n: number): boolean {
    const before = this.#runs[this.#at(n) - 1];
    return before !== undefined && n <= before[1];
  }
  add(n: number): void {
    const at = this.#at(n), before = this.#runs[at - 1], after = this.#runs[at];
    if (before && n <= before[1]) return;
    const joins = before?.[1] === n - 1, meets = after?.[0] === n + 1;
    if (joins && meets) this.#runs.splice(at - 1, 2, [before![0], after![1]]);
    else if (joins) before![1] = n;
    else if (meets) after![0] = n;
    else this.#runs.splice(at, 0, [n, n]);
  }
}

interface Gate {
  readonly id: string; readonly machine: string; readonly run: string;
  /** When its time is over. */
  readonly until: number;
  /** No new call got through. */
  held: boolean;
  /** When it was opened, and what the request that did so said of itself. */
  opened?: number; by?: string | undefined;
}
/** A machine in a run. */
interface Known {
  /** Whether its last claim said that it waits. Undefined before its first one. */
  waits?: boolean;
  /** The calls that were granted to it, by the claim's nonce: those that are open, and the last of those that are over. */
  readonly granted: Map<string, string>;
  /**
   * The calls that were granted to it, or that any claim or close of it said are open, and that it has not settled. A copy
   * names those of its source. Another process of the machine names none of them, and takes none away.
   */
  readonly open: Set<string>;
  /** It named more than are kept, so nobody can say how many are open. */
  tooMany?: boolean;
  /** The calls it has settled, by epoch. An older claim may name one of them once more. */
  readonly settled: Map<string, Numbers>;
  gate?: Gate;
}
type Reply = readonly [status: number, body: object];
const parts = (key: string): [epoch: string, seq: number] => {
  const at = key.lastIndexOf("#");
  return [key.slice(0, at), Number(key.slice(at + 1))];
};
const isSettled = ({ settled }: Known, key: string): boolean => {
  const [epoch, seq] = parts(key);
  return settled.get(epoch)?.has(seq) ?? false;
};
const settle = (known: Known, key: string): void => {
  const [epoch, seq] = parts(key), settled = known.settled.get(epoch) ?? new Numbers();
  settled.add(seq);
  known.settled.set(epoch, settled);
  known.open.delete(key);
};
/** Takes in what a claim or a close says is open. */
function names(known: Known, open: readonly string[]): void {
  for (const key of open) {
    if (known.open.has(key) || isSettled(known, key)) continue;
    if (known.open.size >= mostNamed + known.granted.size) return void (known.tooMany = true);
    known.open.add(key);
  }
}
/**
 * Takes in what the ledger has of a machine's calls, and says whether that is all. Its own calls are in the list of calls.
 * Those of its source that it has in its memory are told of as a problem each, until it has said what came of them.
 */
function counts(known: Known, machine: string, { operations, problems, carried = [] }: Report): boolean {
  for (const { epoch, seq, outcome, from, machine: its } of operations) {
    if (its !== machine || from !== null) continue;
    if (outcome === null) known.open.add(`${epoch}#${seq}`);
    else settle(known, `${epoch}#${seq}`);
  }
  for (const { machine: its, origin } of carried) if (its === machine) settle(known, origin);
  const [before, after] = ["the point was saved during ", `, and ${machine} has not said what came of that call`];
  names(known, problems.flatMap(({ detail }) => (detail.startsWith(before) && detail.endsWith(after) ? [detail.slice(before.length, -after.length)] : [])));
  return !known.tooMany && !problems.some(({ kind }) => kind === "more");
}
const keyOf = (...names: string[]): string => JSON.stringify(names);

export class Gates {
  readonly #known = new Map<string, Known>();
  readonly #gates = new Map<string, Gate>();
  readonly #never: string | undefined;
  readonly #now: () => number;
  readonly #report: (run: string) => Report;
  /** `report` is the ledger's. `never` is why every gate is refused, when that is so. `now` is in ms, and never goes back. */
  constructor({ report, never, now = () => performance.now() }: { report: (run: string) => Report; never?: string | undefined; now?: () => number }) {
    this.#report = report;
    this.#never = never;
    this.#now = now;
  }

  #isClosed(gate: Gate | undefined): gate is Gate {
    return gate !== undefined && gate.opened === undefined && this.#now() < gate.until;
  }
  /** Whether it held until now, or until it was opened. */
  #held(gate: Gate): boolean {
    return gate.held && (gate.opened !== undefined || this.#isClosed(gate));
  }

  /** The answer to a claim that has to wait, or nothing when the ledger is to answer. To be asked right before the ledger is. */
  holds(machine: string, path: string, body: string, waits: boolean): { wait: number } | undefined {
    if (path !== "/forkex/claim" || !waits || this.#gates.size === 0) return undefined;
    let claim: ReturnType<typeof claimIn>;
    // The ledger says what is wrong with it.
    try { claim = claimIn(body); } catch { return undefined; }
    const known = this.#known.get(keyOf(machine, claim.run));
    if (!known || !this.#isClosed(known.gate) || known.granted.has(claim.nonce)) return undefined;
    known.waits = waits;
    this.#names(known, claim.open);
    return { wait: again };
  }

  /** Learns from a request that the ledger has just answered. */
  heard(machine: string, path: string, body: string, waits: boolean, answer: object): void {
    if (this.#never !== undefined || (path !== "/forkex/claim" && path !== "/forkex/settle" && path !== "/forkex/present")) return;
    // The ledger has read it, so it is what it should be.
    const said = JSON.parse(body) as { run: string; nonce: string; open: string[]; epoch: string; seq: number }, known = this.#of(machine, said.run);
    if (path === "/forkex/settle") {
      settle(known, `${said.epoch}#${said.seq}`);
      return;
    }
    this.#names(known, said.open);
    if (path === "/forkex/present") return;
    known.waits = waits;
    const { granted } = answer as { granted?: { epoch: string; seq: number } };
    if (!granted) return;
    const key = `${granted.epoch}#${granted.seq}`, isNew = !known.open.has(key) && !isSettled(known, key);
    known.granted.set(said.nonce, key);
    if (known.granted.size > known.open.size + 2 * mostOver) for (const [nonce, one] of known.granted) {
      if (known.granted.size <= known.open.size + mostOver) break;
      if (!known.open.has(one)) known.granted.delete(nonce);
    }
    if (!isNew) return;
    known.open.add(key);
    if (this.#isClosed(known.gate)) known.gate.held = false;
  }
  #names(known: Known, open: readonly string[]): void {
    names(known, open);
    if (known.tooMany && this.#isClosed(known.gate)) known.gate.held = false;
  }
  #of(machine: string, run: string): Known {
    const key = keyOf(machine, run), known = this.#known.get(key) ?? { granted: new Map(), open: new Set(), settled: new Map() };
    // The one that was heard last is at the end.
    this.#known.delete(key);
    this.#known.set(key, known);
    if (this.#known.size > mostKnown) for (const [oldest, { gate }] of this.#known) {
      if (this.#isClosed(gate)) continue;
      this.#known.delete(oldest);
      break;
    }
    return known;
  }

  /** Closes a gate, or says again how one is that this closed before. */
  close(run: string, body: string): Reply {
    const asked = object(body), machine = word(asked["machine"], "machine"), id = word(asked["id"], "id"), ms = whole(asked["for"], "for", shortest);
    if (ms > longest) refuse(`for must be a whole number of at most ${longest}`);
    this.#forget();
    const no = (error: string): Reply => [409, { error }];
    if (this.#never !== undefined) return no(this.#never);
    const known = this.#known.get(keyOf(machine, run)), before = this.#gates.get(keyOf(run, id));
    if (before && (before.machine !== machine || !this.#isClosed(before))) return no(`the gate ${id} was used before, so another one needs an id of its own`);
    if (!before) {
      if (known?.waits === undefined) return no(`${machine} has begun no call in the run ${run} since this service started, so it is not known whether its client waits`);
      if (this.#isClosed(known.gate)) return no(`${machine} has a gate already, and can have one at a time`);
      if (!known.waits) return no(`the client in ${machine} did not say that it waits: it has to be made with waits set to true`);
      // Read at once, with nothing between this and the closing. From then on each request of the machine passes here.
      let all = false;
      try { all = counts(known, machine, this.#report(run)); } catch { /* It is as good as not all. */ }
      if (!all) return no(`the calls of ${machine} that are under way can't be counted in the ledger, so nobody could say that a point is quiet`);
      const gate: Gate = { id, machine, run, until: this.#now() + ms, held: true };
      known.gate = gate;
      this.#gates.set(keyOf(run, id), gate);
    }
    return [200, { gate: id, open: known!.open.size }];
  }
  look(run: string, id: string): Reply {
    const gate = this.#find(run, id), known = gate && this.#known.get(keyOf(gate.machine, run));
    return gate ? [200, { gate: id, open: known?.open.size ?? 0, held: this.#held(gate) }] : this.#unknown(run, id);
  }
  /**
   * Opens it, and says how it was. Asked once more by the same `request`, it says so again. To any other, a gate that
   * somebody opened has not held, for they can't know since when.
   */
  open(run: string, id: string, request?: string): Reply {
    const gate = this.#find(run, id);
    if (!gate) return this.#unknown(run, id);
    if (this.#isClosed(gate)) Object.assign(gate, { opened: this.#now(), by: request });
    return [200, { gate: id, held: this.#held(gate) && gate.by === request }];
  }
  #find(run: string, id: string): Gate | undefined {
    this.#forget();
    return this.#gates.get(keyOf(run, id));
  }
  #unknown(run: string, id: string): Reply {
    return [404, { error: `this service knows no gate ${id} of the run ${run}` }];
  }
  #forget(): void {
    const now = this.#now();
    for (const [key, { opened, until }] of this.#gates) if (now >= (opened ?? until) + remembered) this.#gates.delete(key);
  }
}
