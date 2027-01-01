// Holds back the new calls of one machine while a point of it is saved, and counts those that are still open. All of it is
// in memory, from the requests that pass: neither the ledger nor the journal knows of it. So a machine that made calls
// before this service started gets no gate, for nobody here has heard all of them.
import { epochOf, type Report } from "../core/ledger.ts";
import { claimIn, object, refuse, whole, word } from "../core/told.ts";

/** What a client that waits says in each claim. In a header, because the body is kept and handed on. */
export const waitsHeader = "forkex-waits";
/** After how long a claim that has to wait is to ask again, in ms. */
const again = 100;
/** The shortest and the longest that a gate is closed, in ms. The longest call that is waited for, and a minute to save the point. */
const shortest = 1_000, longest = 660_000;
/** For how long a gate that is open again can be asked how it ended, in ms. */
const remembered = 60_000;
/** Machines and runs that are known at a time. One that was forgotten is as one from before this service started. */
const mostKnown = 10_000;
/** Claims of calls that are over, for each machine and run, that are still known when they arrive once more. */
const mostOver = 256;
/** Calls of others that one machine may have open in a run, and stretches of calls that are over. A client names 10,000 at most. */
const mostNamed = 20_000;
/** The requests that say something of calls. */
const ofCalls: ReadonlySet<string> = new Set(["/forkex/claim", "/forkex/settle", "/forkex/present"]);

/** Whole numbers, as runs in order. They stay few however many there are: only a gap begins another run. */
class Numbers {
  readonly #runs: [from: number, to: number][] = [];
  get stretches(): number { return this.#runs.length; }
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
  /** No new call got through, and it has not said too early that none is open. */
  held: boolean;
  /** It has said that no call is open. */
  quiet?: boolean;
  /** When it was opened, and what the request that did so said of itself. */
  opened?: number; by?: string | undefined;
}
/** An open call. */
interface Open {
  /** The claim that it was granted to. Undefined when it is only known because it was named. */
  claim?: string | undefined;
  /** A claim or a close said that it is open. */
  isNamed?: boolean;
}
/** A machine in a run. */
interface Known {
  /** Why it gets no gate here, when this service has not heard all of its calls. */
  readonly unheard?: string | undefined;
  /** Whether its last claim said that it waits. Undefined before its first one. */
  waits?: boolean;
  /**
   * The calls that were granted to it, or that any claim or close of it said are open,
   * and that it has not settled. A copy names those of its source. Another process of the machine names none of them, and
   * takes none away.
   */
  readonly open: Map<string, Open>;
  /** It had more without a claim, or more that are over, than are kept. Nobody can say how many are open, and nothing more is kept. */
  tooMany?: boolean;
  /** The claims of its own open calls, and of those in `over`, as the ledger knows them: by epoch and nonce. Each with its call. */
  readonly granted: Map<string, string>;
  /** The claims of the last calls of its own that ended. */
  readonly over: string[];
  /** The calls it has settled, by epoch. An older claim may name one of them once more. */
  readonly settled: Map<string, Numbers>;
  /** In how many stretches without a gap those are. */
  stretches: number;
  gate?: Gate;
}
/** What is looked at of a request that the ledger has read, so it is what it should be. Which of it there is depends on the path. */
interface Said { nonce: string; open: string[]; epoch: string; seq: number }
type Reply = readonly [status: number, body: object];
const parts = (key: string): [epoch: string, seq: number] => {
  const at = key.lastIndexOf("#");
  return [key.slice(0, at), Number(key.slice(at + 1))];
};
const isSettled = ({ settled }: Known, key: string): boolean => {
  const [epoch, seq] = parts(key);
  return settled.get(epoch)?.has(seq) ?? false;
};
const keyOf = (...names: string[]): string => JSON.stringify(names);

export class Gates {
  readonly #known = new Map<string, Known>();
  readonly #gates = new Map<string, Gate>();
  /** The machines with an epoch in the ledger, by run, when this service first heard of the run. Undefined when it could not say. */
  readonly #before = new Map<string, ReadonlySet<string> | undefined>();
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

  /**
   * Answers what a machine says, with what `ask` gets from the ledger, or that a claim has to wait. Nothing is awaited in
   * here, so a gate is closed before all of it or after it. `only` is the run that the machine is labelled for.
   */
  answer(machine: string, path: string, body: string, { waits, only }: { waits: boolean; only?: string | undefined }, ask: () => object | undefined): object | undefined {
    if (this.#never !== undefined || !ofCalls.has(path)) return ask();
    let claim: ReturnType<typeof claimIn> | undefined, said: (Said & { run?: unknown }) | null | undefined;
    try {
      said = JSON.parse(body) as Said | null;
      if (path === "/forkex/claim" && waits && this.#gates.size > 0) claim = claimIn(body);
    } catch { /* The ledger says what is wrong with it. */ }
    const run = said?.run;
    if (typeof run !== "string" || (only !== undefined && run !== only)) return ask();
    const before = this.#known.get(keyOf(machine, run));
    if (claim && before && this.#isClosed(before.gate) && !before.granted.has(keyOf(epochOf(machine, claim), claim.nonce))) {
      before.waits = waits;
      this.#names(before, claim.open);
      return { wait: again };
    }
    // Looked at before the ledger has this request too.
    const unheard = before ? undefined : this.#unheard(machine, run), answer = ask();
    if (answer) this.#heard(this.#keep(machine, run, before ?? { unheard, open: new Map(), granted: new Map(), over: [], settled: new Map(), stretches: 0 }), path, said!, waits, answer);
    return answer;
  }
  /** Why not all calls of a machine are known here that this service does not know, if that is so. */
  #unheard(machine: string, run: string): string | undefined {
    if (!this.#before.has(run)) {
      let its: ReadonlySet<string> | undefined;
      // With its first claim or close, a machine has an epoch. A copy that has only said what came of its source's call
      // can have one too. The report can't tell that from a copy that made a claim as well, so it is taken for one.
      try { its = new Set(this.#report(run).epochs.map((epoch) => epoch.machine)); } catch { /* Nobody knows who was there. */ }
      this.#before.set(run, its);
      if (this.#before.size > mostKnown) for (const oldest of this.#before.keys()) { this.#before.delete(oldest); break; }
    }
    const its = this.#before.get(run);
    if (!its) return `the ledger could not say whether ${machine} made calls in the run ${run} before this service started`;
    return its.has(machine) ? `not all calls of ${machine} in the run ${run} are known here, because this service was started again since they began, or has heard of too many machines. Only a machine that comes later can have a quiet point` : undefined;
  }
  /** Learns from a request that the ledger has just answered. */
  #heard(known: Known, path: string, said: Said, waits: boolean, answer: object): void {
    if (known.unheard !== undefined || known.tooMany) return;
    if (path === "/forkex/settle") {
      // Deferred, it came before the ledger had its call. That may still be granted, and is open then.
      if ((answer as { settled?: unknown }).settled !== "deferred") this.#settles(known, `${said.epoch}#${said.seq}`);
      return;
    }
    this.#names(known, said.open);
    if (path === "/forkex/present") return;
    known.waits = waits;
    const { granted } = answer as { granted?: { epoch: string; seq: number } };
    if (granted) this.#begins(known, `${granted.epoch}#${granted.seq}`, keyOf(granted.epoch, said.nonce));
  }
  #names(known: Known, open: readonly string[]): void {
    for (const key of open) {
      this.#begins(known, key);
      const its = known.open.get(key);
      if (its) its.isNamed = true;
    }
  }
  /** Takes in that a call is open, unless it was known. With its claim it was granted just now. */
  #begins(known: Known, key: string, claim?: string): void {
    const { gate, open, granted, over } = known, had = claim === undefined ? undefined : granted.get(claim);
    if (had !== undefined && had !== key) return this.#moves(known, claim!, had, key);
    if (open.has(key) || isSettled(known, key)) return;
    if (claim !== undefined) granted.set(claim, key);
    // Those with a claim are the granted ones that are not over.
    else if (open.size - (granted.size - over.length) >= mostNamed) known.tooMany = true;
    if (claim !== undefined || !known.tooMany) open.set(key, { claim });
    if (this.#isClosed(gate) && (claim !== undefined || gate.quiet || known.tooMany)) gate.held = false;
  }
  /** The ledger has given a call another number, because the machine has the old one for another call. It is still one call. */
  #moves(known: Known, claim: string, from: string, to: string): void {
    const { open, granted } = known, its = open.get(from);
    granted.set(claim, to);
    if (!its) return this.#ends(known, to);
    open.delete(from);
    open.set(to, { claim });
    // The machine hasn't taken the old number for this call, so it was the other one that it named.
    if (its.isNamed) this.#names(known, [from]);
  }
  #settles(known: Known, key: string): void {
    // One that nobody spoke of was open until now.
    if (!known.open.has(key)) this.#begins(known, key);
    const claim = known.open.get(key)?.claim;
    this.#ends(known, key);
    if (claim !== undefined && known.over.push(claim) > mostOver) known.granted.delete(known.over.shift()!);
  }
  #ends(known: Known, key: string): void {
    const [epoch, seq] = parts(key), settled = known.settled.get(epoch) ?? new Numbers(), before = settled.stretches;
    settled.add(seq);
    known.settled.set(epoch, settled);
    known.open.delete(key);
    if ((known.stretches += settled.stretches - before) > mostNamed) {
      known.tooMany = true;
      if (this.#isClosed(known.gate)) known.gate.held = false;
    }
  }
  #keep(machine: string, run: string, known: Known): Known {
    const key = keyOf(machine, run);
    // The one that was heard last is at the end.
    this.#known.delete(key);
    this.#known.set(key, known);
    if (this.#known.size > mostKnown) for (const [oldest, { gate }] of this.#known) {
      if (this.#isClosed(gate)) continue;
      this.#known.delete(oldest);
      // The ledger has it, and is asked again who was there.
      this.#before.delete((JSON.parse(oldest) as string[])[1]!);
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
      const unheard = known ? known.unheard : this.#unheard(machine, run);
      if (unheard !== undefined) return no(unheard);
      if (known?.waits === undefined) return no(`${machine} has begun no call in the run ${run} since this service started, so it is not known whether its client waits`);
      if (this.#isClosed(known.gate)) return no(`${machine} has a gate already, and can have one at a time`);
      if (!known.waits) return no(`the client in ${machine} did not say that it waits: it has to be made with waits set to true`);
      if (known.tooMany) return no(`${machine} has more calls, open or over, than can be counted, so nobody could say that a point is quiet`);
      const gate: Gate = { id, machine, run, until: this.#now() + ms, held: true };
      known.gate = gate;
      this.#gates.set(keyOf(run, id), gate);
    }
    return [200, { gate: id, open: this.#counted(this.#gates.get(keyOf(run, id))!) }];
  }
  /** From the first 0 on, a closed gate may learn of no open call. */
  #counted(gate: Gate): number {
    const open = this.#known.get(keyOf(gate.machine, gate.run))?.open.size ?? 0;
    if (open === 0) gate.quiet = true;
    return open;
  }
  look(run: string, id: string): Reply {
    const gate = this.#find(run, id);
    return gate ? [200, { gate: id, open: this.#counted(gate), held: this.#held(gate) }] : this.#unknown(run, id);
  }
  /**
   * Opens it, and says how it was. Asked once more by the same `request`, it says so again. To any other, and to one that
   * doesn't say who it is, a gate that was opened has not held, for they can't know since when.
   */
  open(run: string, id: string, request?: string): Reply {
    const gate = this.#find(run, id);
    if (!gate) return this.#unknown(run, id);
    const isAgain = request !== undefined && gate.by === request, isFirst = this.#isClosed(gate);
    if (isFirst) Object.assign(gate, { opened: this.#now(), by: request });
    return [200, { gate: id, held: this.#held(gate) && (isFirst || isAgain) }];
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
