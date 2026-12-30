// Several workers for a random history: machines move between them, their journals reach the collector late, twice and in
// any order, workers go away for a while or for good, and one machine may live twice.
import assert from "node:assert/strict";
import type { Expected, Report } from "../src/core/ledger.ts";
import type { Machine, Receipt } from "./play.ts";
import type { Pending, Process } from "./process.ts";
import { brief, declaresOn, from, shuffled, type Collector, type CollectorClass, type Entry, type Station, type StationClass } from "./workers.ts";

interface Worker { name: string; station: Station; /** How many of its entries were sent off. */ sent: number; /** It hands nothing over. */ away: boolean; /** Its service does not answer. */ down: boolean }
interface Point { of: string; processes: Process[] }
interface Told { journal: string; n: number; path: string; nonce: string; attempt: number; granted: boolean; key: string; response: string | null | undefined; order: number }
interface World { harsh: boolean; bad(p: number): boolean; copies(processes: Process[]): Promise<Process[]>; arrived(pending: Pending): boolean }
export interface Classes { Station: StationClass; Collector: CollectorClass }
/** `alone` is one worker without a collector. `lives` lets one machine be started twice. */
export interface Kind { alone?: boolean; lives?: boolean }

const start = 1_800_000_000_000, all = 1e9;
export class Spread {
  readonly workers: Worker[] = [];
  readonly #random: () => number;
  readonly #kind: Kind;
  readonly #classes: Classes;
  /** Milliseconds between two steps. When it is short, the workers' clocks cannot tell what came first. */
  readonly #step: number;
  #collector: Collector | undefined;
  readonly #declared: Expected[] = [];
  readonly #mail: { worker: Worker; entries: Entry[] }[] = [];
  /** What the collector has of each journal. */
  #held = new Map<string, Set<number>>();
  /** What each process sent that a service answered. The process may never have heard the answer. */
  readonly #told = new Map<Process, Told[]>();
  readonly #claims = new Map<string, Told[]>();
  readonly #nonces = new Map<string, Set<string>>();
  readonly #starts: { machine: Machine; processes: Process[] }[] = [];
  #order = 0;
  #clock = 0;
  moves = 0;
  lives = 0;
  /** Whether a process ever moved with two claims in flight. Two workers may then have given one number to both. */
  crowded = false;

  constructor(random: () => number, harsh: boolean, classes: Classes, kind: Kind = {}) {
    [this.#random, this.#kind, this.#classes] = [random, kind, classes];
    this.#step = harsh ? this.#pick([50, 700, 10_000, 10_000]) : 10_000;
    const count = kind.alone ? 1 : 2 + Math.floor(random() * 4);
    for (let index = 0; index < count; index++) {
      const name = `worker-${index}`, skew = kind.alone ? 0 : Math.floor(random() * 1_800) - 900;
      this.workers.push({ name, station: new classes.Station(":memory:", { worker: name, now: () => this.now(this.#clock) + skew }), sent: 0, away: false, down: false });
    }
    if (!kind.alone) this.#collector = this.#another();
  }
  #another(): Collector {
    return new this.#classes.Collector(":memory:", { now: () => start });
  }
  #chance(p: number): boolean {
    return this.#random() < p;
  }
  #pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.#random() * list.length)]!;
  }
  now(clock: number): number {
    return start + clock * this.#step;
  }
  next(): number {
    return ++this.#order;
  }
  somewhere(): number {
    return Math.floor(this.#random() * this.workers.length);
  }
  expect(run: string, machines: Expected[]): void {
    (this.#collector ?? declaresOn(this.workers[0]!.station)).expect(run, machines);
    this.#declared.push(...machines);
  }
  tell(on: number, machine: string, process: Process, path: string, body: string): object | undefined {
    const answer = this.workers[on]!.station.tell(machine, path, body) as { at: { journal: string; n: number }; granted?: { epoch: string; seq: number } };
    const { nonce, attempt, epoch, seq, response } = JSON.parse(body) as { nonce: string; attempt: number; epoch: string; seq?: number; response?: string | null };
    const told: Told = { ...answer.at, path, nonce: `${machine} ${nonce}`, attempt, granted: answer.granted !== undefined, key: `${epoch}#${seq}`, response, order: this.next() };
    this.#told.set(process, [...(this.#told.get(process) ?? []), told]);
    if (path.endsWith("/claim")) this.#claims.set(told.nonce, [...(this.#claims.get(told.nonce) ?? []), told]);
    if (answer.granted) {
      const key = `${answer.granted.epoch}#${answer.granted.seq}`;
      this.#nonces.set(key, (this.#nonces.get(key) ?? new Set()).add(told.nonce));
    }
    return answer;
  }
  report(): Report {
    return (this.#collector ?? this.workers[0]!.station).report("r") as unknown as Report;
  }
  #has({ journal, n }: Told): boolean {
    return !this.#collector || this.#held.get(journal)?.has(n) === true;
  }

  /**
   * Whether nothing that has arrived can tell of this request to the provider. These are all the ways there are:
   * - work after the machine's last close that arrived, of which nothing arrived;
   * - work of a process of which nothing arrived, in a machine that had another process as well;
   * - work of one of a machine's two lives, of which nothing arrived since the work was done.
   * "perhaps" is for such work whose answer had no id: when the other life settles one without an id, that may be this one.
   */
  unknowable(receipt: Receipt, machines: readonly Machine[]): boolean | "perhaps" {
    const settled = [...this.#told.values()].flat().filter((told) => told.key === receipt.key && told.path.endsWith("/settle") && this.#has(told));
    // The memory that made the request may have been copied, and told of its answer from there.
    if (receipt.named && settled.some(({ response }) => response === receipt.id)) return false;
    return this.#untold(receipt, machines) && (receipt.named || !settled.some(({ response }) => response === null) || "perhaps");
  }
  #untold({ process, key, unclaimed, order, machine }: Receipt, machines: readonly Machine[]): boolean {
    const own = this.#told.get(process) ?? [], arrived = own.filter((told) => this.#has(told)), same = machines.filter(({ id }) => id === machine);
    if (arrived.length === 0 && same.flatMap(({ ever }) => ever).length > 1) return true;
    const claims = unclaimed ? [] : [...(this.#nonces.get(key) ?? [])].flatMap((nonce) => this.#claims.get(nonce)!), first = Math.min(...claims.map((claim) => claim.order));
    const unheard = !unclaimed && !claims.some((claim) => this.#has(claim));
    if (unheard && arrived.some((told) => told.path.endsWith("/present") && told.order < first)) return true;
    if (same.length < 2) return false;
    // A claim that was only told of a fork is no operation, and says nothing of the work before it.
    const tells = (told: Told): boolean => told.granted || told.path.endsWith("/present") || (told.path.endsWith("/settle") && told.key === key);
    return unheard || !arrived.some((told) => told.order > order && tells(told));
  }

  /**
   * What has arrived of two lives of one machine and gives them away: one request sent by both under one number, or
   * operations of each that are not in the other's memory.
   */
  givenAway(machines: readonly Machine[]): string | undefined {
    for (const [index, one] of machines.entries()) for (const other of machines.slice(index + 1)) {
      if (one.id !== other.id) continue;
      const [mine, theirs] = [one, other].map(({ ever }) => ever.flatMap((process) => this.#told.get(process) ?? []).filter((told) => this.#has(told))) as [Told[], Told[]];
      if (mine.some((told) => theirs.some(({ path, nonce, attempt }) => path === told.path && nonce === told.nonce && attempt === told.attempt))) return `${one.id} sent one request twice`;
      const alone = (these: Told[], { ever }: Machine): boolean => {
        const known = new Set(ever.flatMap(({ randoms }) => randoms.map((value) => `${one.id} ${value}`)));
        return these.some(({ granted, nonce }) => granted && !known.has(nonce));
      };
      if (alone(mine, other) && alone(theirs, one)) return `${one.id} did work in both of its lives`;
    }
    return undefined;
  }
  /** Goes on with a collector that has only a part: of some journals the beginning, and of some all but a few. The function it gives brings the real one back. */
  loseSome(): () => void {
    const [collector, held] = [this.#collector, this.#held];
    if (!collector) return () => {};
    [this.#collector, this.#held] = [this.#another(), new Map()];
    for (const machine of this.#declared) this.#collector.expect("r", [machine]);
    for (const worker of this.workers) {
      const entries = worker.station.entries(0, all), how = this.#random();
      const some = how < 0.4 ? entries : how < 0.8 ? entries.slice(0, Math.floor(this.#random() * entries.length)) : entries.filter(() => this.#chance(0.8));
      if (some.length > 0) this.#take({ worker, entries: some });
    }
    return () => {
      this.#collector!.close();
      [this.#collector, this.#held] = [collector, held];
    };
  }

  /** One thing that only a run over several workers has. False if the step is left for something else. */
  async turn(clock: number, machines: Machine[], points: readonly Point[], { harsh, bad, copies, arrived }: World): Promise<boolean> {
    this.#clock = clock;
    if (this.#kind.alone) return false;
    if (this.#kind.lives) for (const machine of machines) {
      if (machine.id === "m0" || machine.processes.length === 0 || this.#starts.some((one) => one.machine.id === machine.id)) continue;
      this.#starts.push({ machine, processes: await copies(machine.processes) });
    }
    if (this.#chance(0.2)) this.#handSome(harsh);
    if (this.#chance(0.02)) {
      const free = ({ processes }: Machine): boolean => processes.every(({ pending }) => [...pending.values()].every(({ kind }) => kind !== "send"));
      const able = machines.filter((machine) => !machine.killed && (harsh || machine.cuts < 2 || free(machine)));
      if (able.length > 0) {
        const machine = this.#pick(able);
        if (!free(machine)) machine.cuts++;
        for (const process of machine.processes) {
          if ([...process.pending.values()].filter(({ kind, path }) => kind === "send" && path.endsWith("/claim")).length > 1) this.crowded = true;
          process.cut(bad(0.5), arrived);
        }
        machine.on = this.somewhere();
        this.moves++;
        return true;
      }
    }
    for (const worker of this.workers) {
      if (bad(worker.down ? 0.1 : 0.004)) worker.down = !worker.down;
      if (bad(worker.away ? 0.02 : 0.01)) worker.away = !worker.away;
      // Its power is cut. The machines on it are gone, or come back later, here or elsewhere.
      if (bad(0.002)) {
        worker.down = worker.away = true;
        for (const machine of machines) if (!machine.killed && this.workers[machine.on] === worker) {
          if (this.#chance(0.3)) Object.assign(machine, { killed: true, asleep: false, processes: [] });
          else {
            machine.asleep = true;
            machine.cuts++;
            for (const process of machine.processes) process.cut(false);
          }
        }
      }
    }
    if (this.#kind.lives && this.lives < 2 && this.#chance(0.04)) {
      // Started again from the same point, or brought back to a later one while the other still runs.
      const again = [...this.#starts.map(({ machine, processes }) => ({ of: machine.id, processes })), ...points].filter(({ of }) => machines.filter(({ id }) => id === of).length === 1);
      if (again.length > 0) {
        const { of, processes } = this.#pick(again), first = machines.find(({ id }) => id === of)!, second = await copies(processes);
        machines.push({ ...first, on: this.somewhere(), cuts: first.cuts + 1, processes: second, ever: [...second], asleep: false, killed: false });
        if (this.#chance(0.5)) Object.assign(first, { killed: true, asleep: false, processes: [] });
        this.lives++;
        return true;
      }
    }
    return false;
  }

  #handSome(harsh: boolean): void {
    const worker = this.#pick(this.workers);
    if (!worker.away) {
      const entries = worker.station.entries(worker.sent, 1 + Math.floor(this.#random() * 8));
      worker.sent += entries.length;
      // Some of it is sent once more, and now and then a part is lost on the way until the end.
      if (entries.length > 0 && !(harsh && this.#chance(0.02))) this.#mail.push({ worker, entries });
      if (this.#chance(0.2)) this.#mail.push({ worker, entries: worker.station.entries(Math.floor(this.#random() * worker.sent), 4) });
    }
    while (this.#mail.length > 0 && this.#chance(0.6)) this.#take(this.#mail.splice(Math.floor(this.#random() * this.#mail.length), 1)[0]!);
  }
  #take({ worker, entries }: { worker: Worker; entries: Entry[] }): void {
    const { journal } = worker.station, held = this.#held.get(journal) ?? new Set();
    this.#held.set(journal, held);
    const { through } = this.#collector!.take({ journal, worker: worker.name }, entries);
    for (const { n } of entries) held.add(n);
    let whole = 0;
    while (held.has(whole + 1)) whole++;
    // A collector may leave out what comes after a gap, and then it says so here.
    if (through < whole) for (const n of [...held]) if (n > through) held.delete(n);
  }
  /** Hands over what is left, of every worker or of those that are not away. */
  handOver(every: boolean): void {
    if (!this.#collector) return;
    for (const mail of this.#mail.splice(0)) this.#take(mail);
    for (const worker of this.workers) if (every || !worker.away) this.#take({ worker, entries: worker.station.entries(0, all) });
  }
  how(): string {
    return `${brief(this.report() as never)} with ${this.workers.map(({ name, station }) => `${name} ${this.#held.get(station.journal)?.size ?? 0} of ${station.entries(0, all).length}`).join(", ")}`;
  }
  /** At the end everything has arrived. Another collector is given the same in another order, and has to say the same. */
  close(what: string): void {
    if (this.#collector && this.#chance(0.2)) {
      const other = this.#another(), entries = this.workers.flatMap(({ name: worker, station }) => station.entries(0, all).map((entry) => ({ from: { journal: station.journal, worker }, entry })));
      for (const machine of this.#declared) other.expect("r", [machine]);
      for (const { from: origin, entry } of shuffled(entries, from(entries.length))) other.take(origin, [entry]);
      assert.deepEqual(other.report("r"), this.report(), `${what}: another order gives another report`);
      other.close();
    }
    this.#collector?.close();
    for (const { station } of this.workers) station.close();
  }
}
