// What the tests of the lineage share: the shapes, and a cluster whose stream and answers the test holds in its hand.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Clock, settle } from "./clock.ts";

export type Origin = { machine: string } & ({ from: string; point: string } | { from: null } | { unknown: string });
export type Happened = { at: string } & ({ captured: { point: string; of: string } } | { created: string } | { other: string } | { gap: true });
export interface Seen { id: string; from: string | null; begun: boolean }
export interface Cluster {
  events(after: string | null, signal: AbortSignal): AsyncIterable<Happened>;
  machine(id: string): Promise<Seen | undefined>;
}
export type Kind = "same" | "differs" | "undeclared" | "unknown";
export interface Lineage {
  watch(cluster: Cluster, told: (origin: Origin) => void, options?: { signal?: AbortSignal; wait?: (ms: number) => Promise<void> }): Promise<void>;
  compare(origins: readonly Origin[], declared: readonly { machine: string; from: string | null }[]): { machine: string; kind: Kind; detail: string }[];
}
/** Loaded when a test asks for it, so that a missing module fails that test and not its whole file. */
export async function loadLineage(): Promise<Lineage> {
  const file = new URL("../src/lineage/watch.ts", import.meta.url);
  assert.ok(existsSync(file), "src/lineage/watch.ts is not there");
  return await import(file.href) as Lineage;
}

export const captured = (at: string, point: string, of: string): Happened => ({ at, captured: { point, of } });
export const created = (at: string, machine: string): Happened => ({ at, created: machine });
export const gap = (at: string): Happened => ({ at, gap: true });
export const other = (at: string): Happened => ({ at, other: "machine_phase" });

/** One opening of the stream. */
class Connection implements AsyncIterableIterator<Happened> {
  readonly #queue: Happened[] = [];
  #end: "open" | "ended" | { error: Error } = "open";
  #wake = (): void => {};
  get open(): boolean { return this.#end === "open"; }
  say(...events: Happened[]): void { this.#queue.push(...events); this.#wake(); }
  end(error?: Error): void { if (this.open) this.#end = error ? { error } : "ended"; this.#wake(); }
  [Symbol.asyncIterator](): this { return this; }
  async return(): Promise<IteratorResult<Happened>> { this.end(); return { done: true, value: undefined }; }
  async next(): Promise<IteratorResult<Happened>> {
    for (;;) {
      const value = this.#queue.shift();
      if (value) return { done: false, value };
      if (this.#end === "ended") return { done: true, value: undefined };
      if (this.#end !== "open") throw this.#end.error;
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }
}

type Reply = Seen | undefined | Error;
export class Hand implements Cluster {
  /** Where each opening of the stream was to go on from. */
  readonly opened: (string | null)[] = [];
  readonly asked: string[] = [];
  readonly held = new Map<string, (reply: Reply) => void>();
  readonly signals: AbortSignal[] = [];
  /** What a machine is, for as long as the test does not hold the answer back. */
  readonly answers = new Map<string, Reply>();
  /** Fails the next openings, one for each. */
  readonly refusals: Error[] = [];
  /** Answers are held until the test gives them. */
  hold = false;
  #now: Connection | undefined;

  events(after: string | null, signal: AbortSignal): AsyncIterable<Happened> {
    this.opened.push(after);
    this.signals.push(signal);
    const connection = new Connection(), refusal = this.refusals.shift();
    if (refusal) connection.end(refusal);
    signal.addEventListener("abort", () => connection.end(), { once: true });
    if (signal.aborted) connection.end();
    return this.#now = connection;
  }
  machine(id: string): Promise<Seen | undefined> {
    this.asked.push(id);
    return new Promise((resolve, reject) => {
      const reply = (one: Reply): void => (one instanceof Error ? reject(one) : resolve(one));
      if (this.hold) this.held.set(id, reply);
      else reply(this.answers.get(id));
    });
  }
  get connected(): boolean { return this.#now?.open === true; }
  async say(...events: Happened[]): Promise<void> { this.#now!.say(...events); await settle(); }
  /** The stream breaks off, with an error or without a word. */
  async lose(error?: Error): Promise<void> { this.#now!.end(error); await settle(); }
  async reply(id: string, reply: Reply): Promise<void> {
    const give = this.held.get(id) ?? assert.fail(`${id} was not asked for`);
    this.held.delete(id);
    give(reply);
    await settle();
  }
}

/** A machine that has not begun, made from this point, or from none. */
export const fresh = (id: string, from: string | null): Seen => ({ id, from, begun: false });

export async function watching(cluster = new Hand()) {
  const { watch } = await loadLineage();
  const clock = new Clock(), stop = new AbortController(), told: Origin[] = [];
  let ended: "no" | "yes" | { error: unknown } = "no";
  const running = watch(cluster, (origin) => { told.push(origin); }, { signal: stop.signal, wait: clock.wait }).then(() => { ended = "yes"; }, (error: unknown) => { ended = { error }; });
  await settle();
  return {
    cluster, clock, told, running,
    get ended() { return ended; },
    of: (machine: string): Origin | undefined => { const all = told.filter((one) => one.machine === machine); assert.ok(all.length <= 1, `${machine} was told ${all.length} times`); return all[0]; },
    /** Time passes until the stream is open again. */
    again: async (openings = cluster.opened.length + (cluster.connected ? 0 : 1)): Promise<void> => {
      assert.ok(await clock.until(() => cluster.opened.length >= openings && cluster.connected), "the stream was not opened again");
      await settle();
    },
    stop: async (): Promise<void> => { stop.abort(); await settle(); },
  };
}
export function assertUnknown(origin: Origin | undefined, why = ""): void {
  assert.ok(origin, `nothing was told${why && `: ${why}`}`);
  assert.deepEqual(Object.keys(origin).sort(), ["machine", "unknown"], `${why}: ${JSON.stringify(origin)}`);
  assert.ok("unknown" in origin && typeof origin.unknown === "string" && origin.unknown.trim() !== "", "it says why");
}
