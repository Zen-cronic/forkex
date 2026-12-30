// What the tests of a run over several workers share: the shapes, a client written by hand, and a world of real clients.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { Epoch, Expected, Forking, Limits, Operation, Report } from "../src/core/ledger.ts";
import { World } from "./world.ts";

export interface Entry { n: number; at: number; machine: string; path: string; body: string }
export interface From { journal: string; worker: string }
export interface Heard { journal: string; worker: string | null; has: number; needs: number; heard: number | null }
/** A worker the collector knows, that this run shows nothing of, and that was not heard since the run ended. */
export interface Quiet { journal: string; worker: string | null; heard: number | null }
export type Reported = Omit<Report, "problems"> & { problems: { kind: string; detail: string }[]; workers: Heard[]; quiet: Quiet[] };
export interface Declares {
  expect(run: string, machines: readonly Expected[], forking?: string): void;
  forking(run: string, forking: Forking): void;
}
export interface Station extends Declares {
  readonly journal: string;
  tell(machine: string, path: string, body: string, only?: string): object | undefined;
  entries(after: number, most?: number): Entry[];
  report(run: string): Reported;
  close(): void;
}
export interface Collector extends Declares {
  /** `upto` is the service's clock at a moment when all it had answered was in this request or acknowledged before. */
  take(from: From, entries: readonly Entry[], upto?: number): { through: number };
  report(run: string): Reported;
  close(): void;
}
export type StationClass = new (file: string, options: { worker: string; now?: () => number; limits?: Limits }) => Station;
export type CollectorClass = new (file: string, options?: { now?: () => number; limits?: Limits }) => Collector;
export type ServeCollector = (collector: Collector, options: { token: string; version?: string }) => Server;
export type HandOver = (station: Station, options: { url: string; token: string; send?: typeof fetch; wait?: (ms: number) => Promise<void>; signal?: AbortSignal }) => Promise<void>;

/** Loaded when a test asks for it, so that a missing module fails that test and not its whole file. */
async function load<Name extends string, Thing>(path: string, name: Name): Promise<Thing> {
  const file = new URL(`../src/${path}`, import.meta.url);
  assert.ok(existsSync(file), `src/${path} is not there`);
  const thing = (await import(file.href) as Record<Name, Thing | undefined>)[name];
  assert.ok(thing, `src/${path} has no ${name}`);
  return thing;
}
export const loadStation = (): Promise<StationClass> => load("core/station.ts", "Station");
export const loadCollector = (): Promise<CollectorClass> => load("core/collector.ts", "Collector");
export const loadServeCollector = (): Promise<ServeCollector> => load("service/collect.ts", "serveCollector");
export const loadHandOver = (): Promise<HandOver> => load("service/hand-over.ts", "handOver");

export const kinds = ({ problems }: Reported): string[] => problems.map(({ kind }) => kind);
export const detailsOf = ({ problems }: Reported, wanted: string): string[] => problems.filter(({ kind }) => kind === wanted).map(({ detail }) => detail);
/** The verdict, the count and what stands in the way, short enough for a message. */
export const brief = ({ verdict, count, problems }: Reported): string => `${verdict} ${count} ${problems.slice(0, 4).map(({ kind, detail }) => `${kind}: ${detail}`).join("; ").slice(0, 400)}`;
export const assertVerified = (report: Reported, count: number, why = ""): void => {
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", count], `${why} ${brief(report)}`);
};
export const assertUnverified = (report: Reported, why = ""): void => assert.equal(report.verdict, "UNVERIFIED", `${why} ${brief(report)}`);
export const answers = (report: { operations: Operation[] }): string[] => report.operations.map(({ response }) => response ?? "none").sort();

/** A generator of numbers from 0 to 1 that gives the same ones for the same seed. */
export function from(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
export function shuffled<T>(list: readonly T[], random: () => number): T[] {
  const all = [...list];
  for (let left = all.length; left > 1; left--) {
    const at = Math.floor(random() * left);
    [all[left - 1], all[at]] = [all[at]!, all[left - 1]!];
  }
  return all;
}

/** Far more than the difference of clocks that counts as unknown. */
export const pause = 10_000;
/** How long after the last entry of a run each of its workers must be heard. */
export const heardAfter = 2_000;
/** One station for each name, and a collector that has nothing yet. Every message takes 10 s, and each worker's clock may be off by `skew`. */
export class Cluster {
  readonly stations = new Map<string, Station>();
  readonly time = { now: 1_800_000_000_000 };
  readonly #Collector: CollectorClass;
  readonly #Station: StationClass;
  readonly #skew: Record<string, number>;
  readonly collector: Collector;
  /** All that was declared, for a collector that is made later. */
  readonly declared: { run: string; machines: Expected[] }[] = [];

  constructor(classes: { Station: StationClass; Collector: CollectorClass }, names: readonly string[], skew: Record<string, number> = {}) {
    [this.#Station, this.#Collector, this.#skew] = [classes.Station, classes.Collector, skew];
    for (const name of names) this.add(name);
    this.collector = this.another();
  }
  static async of(...names: string[]): Promise<Cluster> {
    return new Cluster({ Station: await loadStation(), Collector: await loadCollector() }, names);
  }
  add(name: string): Station {
    const station = new this.#Station(":memory:", { worker: name, now: () => this.time.now + (this.#skew[name] ?? 0) });
    this.stations.set(name, station);
    return station;
  }
  /** From here on the workers' clocks are this machine's, for what tells `upto` by itself. */
  live(): void {
    Object.defineProperty(this.time, "now", { get: () => Date.now(), set: () => {} });
  }
  at(name: string): Station {
    return this.stations.get(name) ?? assert.fail(`control: no worker ${name}`);
  }
  tell(name: string, machine: string, path: string, body: string): object | undefined {
    this.time.now += pause;
    return this.at(name).tell(machine, path, body);
  }
  /** Declared with the time a point would be ready at now. */
  expect(run: string, ...machines: ([machine: string, from: string | null] | Expected)[]): void {
    const all = machines.map((one): Expected => (!Array.isArray(one) ? one : one[1] === null ? { machine: one[0], from: null } : { machine: one[0], from: one[1], at: this.time.now }));
    this.declared.push({ run, machines: all });
    this.collector.expect(run, all);
  }
  /**
   * A moment on this worker's clock when it had answered the first `count` of its entries and no more. If those are all it
   * has, that is half a pause from now, so that it may answer more at the next message.
   */
  upto(name: string, count = Infinity): number {
    const [next] = count === Infinity ? [] : this.at(name).entries(count, 1);
    return next ? next.at - pause / 2 : this.time.now + (this.#skew[name] ?? 0) + pause / 2;
  }
  /**
   * Hands over what `name` has from `after` on, `most` of it, and says how far the collector has all of it. What is before
   * `after` was acknowledged earlier. A worker tells `upto` with it, unless the test gives another, or null for none.
   */
  deliver(name: string, { after = 0, most = 1e6, to = this.collector, upto }: { after?: number; most?: number; to?: Collector; upto?: number | null } = {}): number {
    const entries = this.at(name).entries(after, most), origin = { journal: this.at(name).journal, worker: name };
    return (upto === null ? to.take(origin, entries) : to.take(origin, entries, upto ?? this.upto(name, after + entries.length))).through;
  }
  /** Nothing new, and up to when: from every worker, for as much as the collector has without a gap. */
  still(to = this.collector): void {
    for (const [worker, { journal }] of this.stations) to.take({ journal, worker }, [], this.upto(worker, to.take({ journal, worker }, []).through));
  }
  deliverAll(): void {
    for (const name of this.stations.keys()) this.deliver(name);
  }
  /** Every entry of every worker, each with where it is from. */
  all(): { from: From; entry: Entry }[] {
    return [...this.stations].flatMap(([worker, station]) => station.entries(0, 1e6).map((entry) => ({ from: { journal: station.journal, worker }, entry })));
  }
  /** A collector whose clock stands still, told of the same runs, with nothing else yet. */
  another(): Collector {
    const collector = new this.#Collector(":memory:", { now: () => 1_900_000_000_000 });
    for (const { run, machines } of this.declared) collector.expect(run, machines);
    return collector;
  }
  report(run = "r"): Reported {
    return this.collector.report(run);
  }
}

export interface At { epoch: string; seq: number }
interface Answer { granted?: At; forked?: { epoch: string; parent: string; at: number }; settled?: string; epoch?: string; at?: { journal: string; n: number } }
let drawn = 0;
export const nonce = (): string => `nonce-of-a-hand-written-client-${++drawn}`;

/** What a client keeps in memory, and what it sends, written by hand. A fork is a copy with another machine's id, and a second life one with the same. */
export class Memory {
  epoch: string | null = null;
  last = 0;
  came: { epoch: string; last: number } | null = null;
  seen: Record<string, number> = {};
  granted: Record<string, number> = {};
  readonly cluster: Cluster;
  readonly machine: string;
  readonly run: string;

  constructor(cluster: Cluster, machine: string, run = "r") {
    [this.cluster, this.machine, this.run] = [cluster, machine, run];
  }
  copy(machine = this.machine): Memory {
    return Object.assign(new Memory(this.cluster, machine, this.run), structuredClone({ epoch: this.epoch, last: this.last, came: this.came, seen: this.seen, granted: this.granted }));
  }
  /** Sends a body as it is, and hears nothing. */
  send(worker: string, path: string, body: object): Answer {
    return this.cluster.tell(worker, this.machine, path, JSON.stringify(body)) as Answer;
  }
  hear(answer: Answer): Answer {
    const { at, forked, granted } = answer;
    if (at) this.seen[at.journal] = Math.max(at.n, this.seen[at.journal] ?? 0);
    if (forked) [this.came, this.epoch, this.last] = [{ epoch: this.epoch!, last: this.last }, forked.epoch, 0];
    if (granted) {
      [this.epoch, this.last] = [granted.epoch, granted.seq];
      this.granted[granted.epoch] = (this.granted[granted.epoch] ?? 0) + 1;
    }
    return answer;
  }
  claiming(id = nonce(), attempt = 1): object {
    return { run: this.run, epoch: this.epoch, last: this.last, nonce: id, name: "chat", input: "h", missed: 0, open: [], seen: { ...this.seen }, attempt };
  }
  claim(worker: string, id = nonce(), attempt = 1): At {
    for (let asked = attempt; asked < attempt + 3; asked++) {
      const { granted } = this.hear(this.send(worker, "/forkex/claim", this.claiming(id, asked)));
      if (granted) return granted;
    }
    assert.fail(`${this.machine} was granted nothing in three requests`);
  }
  settling({ epoch, seq }: At, response: string | null, id = nonce(), attempt = 1): object {
    return { run: this.run, epoch, seq, current: this.epoch, last: this.last, nonce: id, outcome: "ok", response, seen: { ...this.seen }, attempt };
  }
  settle(worker: string, at: At, response: string | null): string | undefined {
    return this.hear(this.send(worker, "/forkex/settle", this.settling(at, response))).settled;
  }
  closing(open: string[] = [], id = nonce(), attempt = 1): object {
    return { run: this.run, epoch: this.epoch, last: this.last, nonce: id, came: this.came, missed: 0, open, seen: { ...this.seen }, attempt, granted: { ...this.granted } };
  }
  close(worker: string, open: string[] = []): void {
    const before = { epoch: this.epoch, last: this.last };
    const { epoch } = this.hear(this.send(worker, "/forkex/present", this.closing(open)));
    if (epoch !== undefined && epoch !== before.epoch) [this.epoch, this.last, this.came] = [epoch, 0, before.epoch === null ? null : { epoch: before.epoch, last: before.last }];
  }
  /** Claimed, answered and settled. */
  call(worker: string, response = `msg-${++drawn}`): At {
    const at = this.claim(worker);
    this.settle(worker, at, response);
    return at;
  }
}

/** Real clients in machines on several workers. The test says who is where, when each message arrives, and what the collector gets. */
export class Workers extends World {
  readonly cluster: Cluster;
  readonly on = new Map<string, string>();

  constructor(cluster: Cluster, first: string) {
    super();
    this.cluster = cluster;
    this.on.set("A", first);
    cluster.expect("r", ["A", null]);
  }
  static async of(...names: string[]): Promise<Workers> {
    return new Workers(await Cluster.of(...names), names[0]!);
  }
  override answer(machine: string, path: string, body: string): object | undefined {
    return this.cluster.tell(this.on.get(machine)!, machine, path, body);
  }
  override declare(machine: Expected): void {
    this.cluster.expect("r", machine);
  }
  override tick(): number {
    return (this.cluster.time.now += pause);
  }
  /** The machine sleeps and wakes on another worker: the memory carries on, and every connection is dead. */
  move(machine: string, to: string): void {
    this.processes.get(machine)!.cut(false);
    this.on.set(machine, to);
  }
  async fork(source: string, machine: string, to: string): Promise<void> {
    this.on.set(machine, to);
    await this.from(await this.point(source), machine);
  }
  /** The report once everything has been handed over. */
  report(): Reported {
    this.cluster.deliverAll();
    return this.cluster.report();
  }
}
export type { Epoch };
