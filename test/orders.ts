// Short histories of one run on two or three workers, and every order in which a collector may replay them or be given them.
// A history is built from a row of choices. A chooser goes through all rows, or draws them.
import assert from "node:assert/strict";
import { LedgerError, type Expected, type Limits } from "../src/core/ledger.ts";
import { Memory, shuffled, type At, type Collector, type CollectorClass, type Entry, type From, type Reported, type StationClass } from "./workers.ts";

export type Choose = (among: number) => number;
export interface Came { from: From; entry: Entry; /** What has to be replayed before it, as places in the list. */ after: number[] }
export interface History {
  steps: string[]; bare: boolean; limits: Limits; entries: Came[]; expected: Expected[];
  /** The answers that the provider gave and that a worker was told of. */
  answers: number;
  /** How many requests a worker refused, and what else a request ended in, which should be nothing. */
  refused: number; broken?: string;
  /** Why no report may be VERIFIED, however right its count is. */
  never?: string;
  /** Something was sent that no client sends, though a worker takes it. The count is anybody's guess then, but one guess. */
  odd?: string;
  /** What the only worker says by itself, if there is only one, or how it failed. */
  own?: Reported | string;
}
export interface Classes { Station: StationClass; Collector: CollectorClass }
/** Everything happens around this moment, and the workers' clocks are never 2 s apart. */
const start = 1_800_000_000_000, long = 60_000, workers = ["one", "two", "three"];
interface Op { at: At; claim: string; nonce: string; name: string; settled: boolean }
/** `by` is the machine that first sent it. A copy may send it again. */
interface Lost { path: string; body: any; op?: Op; by: string }

/** A client's memory, with the calls it holds and the requests that it heard nothing of. */
class Actor extends Memory {
  ops: Op[] = [];
  lost: Lost[] = [];
  closes = 0;
  first: string | undefined;
  label = "";
  again(label: string, machine: string): Actor {
    const { epoch, last, came, seen, granted, ops, lost, closes, first } = this;
    return Object.assign(new Actor(this.cluster, machine), structuredClone({ epoch, last, came, seen, granted, ops, lost, closes, first }), { label });
  }
}

/** All that these workers have, and what each entry has to come after. */
export function cameFrom(stations: ReadonlyMap<string, Pick<InstanceType<StationClass>, "journal" | "entries">>): Came[] {
  const entries: Came[] = [], places = new Map<string, number>();
  for (const [worker, station] of stations) for (const entry of station.entries(0, 1e6)) {
    places.set(`${station.journal} ${entry.n}`, entries.length);
    entries.push({ from: { journal: station.journal, worker }, entry, after: [] });
  }
  for (const one of entries) {
    const { seen = {} } = JSON.parse(one.entry.body) as { seen?: Record<string, number> };
    // A journal that nobody has heard of puts nothing before anything.
    const known = Object.entries(seen).filter(([journal]) => entries.some(({ from }) => from.journal === journal));
    for (const [journal, n] of [...known, [one.from.journal, one.entry.n - 1] as const]) if (n > 0) one.after.push(places.get(`${journal} ${n}`) ?? assert.fail("control: an entry that nobody has"));
  }
  return entries;
}

interface About { /** An operation, its epoch and an answer to it, as they are in this run. */ id: string; epoch: string; answer: string }
type Change = (body: any, about: About) => object;
const settling: Record<string, Change> = {
  "an unknown current epoch": () => ({ current: "unknown" }), "an unknown current epoch, and nothing seen": () => ({ current: "unknown", seen: {} }), "a current epoch named __proto__": () => ({ current: "__proto__" }), "a number that nobody was given": () => ({ seq: 99 }),
  "a claim that nobody made": () => ({ claim: "unknown" }), "no answer": () => ({ response: null }), "an empty answer": () => ({ response: "" }), "half a letter for an answer": () => ({ response: "\ud800" }), "an error": () => ({ outcome: "error" }),
}, claiming: Record<string, Change> = {
  "an operation and an answer for a nonce": (_, { id, answer }) => ({ nonce: `${id} ${answer}` }), "an operation and a fork's answer for a nonce": (_, { id, answer }) => ({ nonce: `${id} ${answer} of b` }), "an operation for a nonce": (_, { id }) => ({ nonce: id }), "a number it had": () => ({ had: 99 }), "a number it was given": () => ({ taken: 1 }),
  "an unknown one open": () => ({ open: ["unknown#1"] }), "one open twice": (_, { id }) => ({ open: [id, id] }), "some missed": () => ({ missed: 3 }), "half a letter for a name": () => ({ name: "\udc00", input: "\u0000" }),
}, closing: Record<string, Change> = {
  "come from an unknown epoch": () => ({ came: { epoch: "unknown", last: 1 } }), "come from its own epoch": ({ epoch }) => ({ came: { epoch: epoch ?? "unknown", last: 0 } }), "an unknown one open": () => ({ open: ["unknown#1"] }), "one open": (_, { id }) => ({ open: [id] }),
  "an unknown one unanswered": () => ({ unanswered: ["unknown"] }), "an unknown settlement": () => ({ settling: { unknown: "unknown" } }), "some missed": () => ({ missed: 2 }), "an unknown epoch granted": () => ({ granted: { unknown: 3 } }),
  "names of an object's own": () => ({ granted: JSON.parse('{"__proto__":1,"constructor":2}') }), "nothing granted": () => ({ granted: {} }), "no operation of its epoch granted": (_, { epoch }) => ({ granted: { [epoch]: 0 } }),
}, sending: Record<string, Change> = {
  "an unknown journal": () => ({ seen: { unknown: 5 } }), "nothing seen": () => ({ seen: {} }), "many attempts": () => ({ attempt: 5 }), "many closes": () => ({ closes: 99 }), "no closes": () => ({ closes: 0 }), "an unknown first request": () => ({ first: "unknown" }),
  "a high last number": () => ({ last: 99 }), "no last number": () => ({ last: 0 }), "an unknown epoch": () => ({ epoch: "unknown" }), "no epoch": ({ seq }) => (seq === undefined ? { epoch: null } : {}), "a nonce named constructor": () => ({ nonce: "constructor" }), "an answer for a nonce": (_, { answer }) => ({ nonce: answer }),
};
/** What a worker takes though no client sends it, by the path that it goes to. */
export const oddities: { path: string; what: string; change: Change }[] = Object.entries({ settle: settling, claim: claiming, present: closing }).flatMap(([path, own]) => Object.entries({ ...own, ...sending }).map(([what, change]) => ({ path: `/forkex/${path}`, what, change })));

/** One of these after the other, by the first machine or by its fork. */
export type Act = "claims" | "settles" | "settles again" | "closes" | "sends the old close again";
export interface Options {
  steps: number; most: number; actors: number; finish: boolean; limits: boolean;
  /** Like an older client: no request says what it has seen, so more orders are possible. */
  bare: boolean;
  /** What comes before the fork that a history begins with: a call that both hold, and before it a close without an answer, which had no epoch yet, or one after a call. */
  begin?: "call" | "close" | "closed call";
  /** Also second answers under one nonce, and machines that never close. */
  wide?: boolean;
  /** Which request is an odd one, counted from 0, and how. */
  odd?: (sent: number, path: string) => (typeof oddities)[number] | undefined;
  /** What is done then, on which of the workers, with one answer that both had or one for each. Who has two calls settles the first that is open. */
  acts?: { list: readonly (readonly [actor: number, act: Act])[]; on: readonly number[]; shared: boolean; /** Each settles with a nonce of its own. */ apart: boolean };
}

const small: Limits[] = [{}, { operations: 1 }, { epochs: 1 }, { operations: 2 }, { problems: 1 }, { requests: 1_200 }];
export function historyOf({ Station }: Classes, choose: Choose, { steps: count, most, actors: lives, finish, limits: limit, bare, begin, wide, odd, acts: given }: Options): History {
  const pick = <T>(list: readonly T[]): T => list[list.length === 1 ? 0 : choose(list.length)]!;
  const limits = limit ? pick([small[0]!, ...small]) : {}, stations = new Map<string, InstanceType<StationClass>>(), steps: string[] = [], replies = new Set<string>();
  const expected: Expected[] = [{ machine: "a", from: null }];
  let now = start, drawn = 0, sent = 0, refused = 0, turn = 0, broken: string | undefined, odder: string | undefined;
  /** When each machine was last granted a call, and last closed by itself. Answers by machine, call and nonce. */
  const worked = new Map<string, number>(), closed = new Map<string, number>(), told = new Map<string, Set<string>>(), about: About = { id: "unknown#1", epoch: "unknown", answer: "call 2" };
  const fresh = (what: string): string => `nonce-of-${what}-${++drawn}`;
  const cluster = { tell(worker: string, machine: string, path: string, body: string): object | undefined {
    if (!stations.has(worker)) stations.set(worker, new Station(":memory:", { worker, now: () => now, limits }));
    now++;
    sent++;
    return stations.get(worker)!.tell(machine, path, body);
  } };
  const actors = [Object.assign(new Actor(cluster as never, "a"), { label: "a" })];
  /** A worker that was used, or one new one. */
  const where = (actor: Actor): string => (given ? workers[given.on[(actor.label === "a" ? 0 : 1) + (turn++ % 2)]!]! : pick(workers.slice(0, Math.min(stations.size + 1, workers.length))));
  /** Sends it, and unless its answer is lost the memory follows it, as a client does. */
  const send = (actor: Actor, worker: string, request: Lost, heard: boolean): string => {
    let answer: any;
    const change = odd?.(sent, request.path), at = sent;
    if (change) {
      request = { ...request, body: { ...request.body, ...change.change(request.body, about) } };
      odder = `${odder ? `${odder}, and ` : ""}request ${sent + 1} has ${change.what}`;
    }
    try { answer = actor.send(worker, request.path, request.body); } catch (error) {
      // No client sends an odd one, and what is wrong with it is no limit.
      if (error instanceof LedgerError) refused += odd ? 0 : 1;
      else broken = String(error);
      return error instanceof LedgerError ? "refused" : "broken";
    }
    if (request.path.endsWith("settle")) {
      replies.add(request.body.response);
      const key = `${actor.machine} ${request.body.epoch}#${request.body.seq} ${request.body.nonce}`;
      told.set(key, (told.get(key) ?? new Set()).add(request.body.response));
    }
    // A fork's close is its own, and not the one it has from its source. What a close names as open may still be settled after it.
    if (request.path.endsWith("present")) {
      if (request.by === actor.machine) closed.set(actor.machine, at);
    } else if (answer?.granted && (request.body.attempt === 1 || request.by !== actor.machine)) worked.set(actor.machine, at);
    if (!heard) {
      actor.lost.push(request);
      return "lost";
    }
    if (request.path.endsWith("present")) {
      actor.hear({ at: answer.at });
      if (answer.epoch !== undefined && answer.epoch !== actor.epoch) [actor.came, actor.epoch, actor.last] = [actor.epoch === null ? null : { epoch: actor.epoch, last: actor.last }, answer.epoch, 0];
      return "heard";
    }
    const before = actor.last;
    actor.hear(answer);
    if (answer.forked) {
      actor.lost.push({ ...request, by: actor.machine, body: { ...request.body, epoch: actor.epoch, last: 0 } });
      return "forked";
    }
    if (answer.granted) {
      actor.last = Math.max(before, answer.granted.seq);
      actor.ops.push({ at: answer.granted, claim: request.body.nonce, nonce: `${request.body.nonce}-settled`, name: `call ${++drawn}`, settled: false });
      Object.assign(about, { id: `${answer.granted.epoch}#${answer.granted.seq}`, epoch: answer.granted.epoch, answer: `call ${drawn}` });
      return `granted ${answer.granted.seq}`;
    }
    return "heard";
  };
  const seen = (actor: Actor): object => (bare ? {} : { seen: { ...actor.seen } });
  const common = (actor: Actor): object => ({ run: "r", ...seen(actor), closes: actor.closes, ...(actor.epoch === null ? { first: actor.first } : {}) });
  const acts = {
    claim(actor: Actor, heard: boolean): string {
      const nonce = fresh("claim"), worker = where(actor);
      actor.first ??= nonce;
      return `claims on ${worker}: ${send(actor, worker, { by: actor.machine, path: "/forkex/claim", body: { ...common(actor), epoch: actor.epoch, last: actor.last, had: actor.last, nonce, name: "chat", input: "h", missed: 0, open: [], attempt: 1 } }, heard)}`;
    },
    settle(actor: Actor, op: Op, response: string, heard: boolean, attempt = 1): string {
      const worker = where(actor), own = given ? given.apart : attempt === 1 && wide === true && actors.length > 1 && choose(2) === 0;
      // A client may have drawn the nonce before it was copied, or after.
      if (own && attempt === 1) op.nonce += ` of ${actor.label}`;
      op.settled = true;
      return `settles ${op.name} with "${response}" on ${worker}: ${send(actor, worker, { by: actor.machine, path: "/forkex/settle", op, body: { ...common(actor), epoch: op.at.epoch, seq: op.at.seq, claim: op.claim, current: actor.epoch, last: actor.last, nonce: op.nonce, outcome: "ok", response, attempt } }, heard)}`;
    },
    repeat(actor: Actor, heard: boolean): string {
      const [{ path, body, op, by }] = actor.lost.splice(actor.lost.indexOf(pick(actor.lost)), 1) as [Lost], worker = where(actor);
      return `repeats a ${path.slice(8)} on ${worker}: ${send(actor, worker, { path, op, by, body: { ...body, ...seen(actor), attempt: body.attempt + 1 } }, heard)}`;
    },
    close(actor: Actor, heard: boolean): string {
      const nonce = fresh("close"), worker = where(actor), unanswered = actor.lost.filter(({ path }) => path.endsWith("claim")).map(({ body }) => body.nonce as string);
      actor.first ??= nonce;
      actor.closes++;
      const open = actor.ops.filter(({ settled }) => !settled).map(({ at }) => `${at.epoch}#${at.seq}`);
      return `closes on ${worker}: ${send(actor, worker, { by: actor.machine, path: "/forkex/present", body: { ...common(actor), epoch: actor.epoch, last: actor.last, nonce, came: actor.came, missed: unanswered.length, open, unanswered, granted: { ...actor.granted }, attempt: 1 } }, heard)}`;
    },
    copy(actor: Actor, life: boolean): string {
      const label = life ? `${actor.label}'` : "bcd"[actors.length - 1]!, machine = life ? actor.machine : label;
      // Its source had begun long before the point if the point knows of it, or long after it.
      if (!life) expected.push({ machine, from: actor.machine, at: actor.first === undefined ? start - long : start + long });
      actors.push(actor.again(label, machine));
      return life ? `goes on, and so does ${label}` : `is forked to ${label}`;
    },
  };
  const step = (actor: Actor): void => {
    const open = actor.ops.filter(({ settled }) => !settled);
    const what = pick([...(actor.ops.length < 3 ? ["claim"] : []), ...(open.length > 0 ? ["settle"] : []), ...(wide && actor.ops.some(({ settled }) => settled) ? ["again"] : []), ...(actor.lost.length > 0 ? ["repeat"] : []), "close", ...(actors.length < lives ? ["fork", "life"] : [])]);
    const heard = (): boolean => pick([true, false]);
    steps.push(`${actor.label} ${
      what === "claim" ? acts.claim(actor, heard())
      : what === "settle" ? settling(actor, pick(open), heard())
      : what === "again" ? again(actor, pick(actor.ops.filter(({ settled }) => settled)))
      : what === "repeat" ? acts.repeat(actor, true)
      : what === "close" ? acts.close(actor, heard())
      : acts.copy(actor, what === "life")}`);
  };
  /** Copies may both have read one answer, or each have asked for one. */
  const settling = (actor: Actor, op: Op, heard: boolean): string => acts.settle(actor, op, `${op.name}${actors.length > 1 && pick([true, false]) ? ` of ${actor.label}` : ""}`, heard);
  const again = (actor: Actor, op: Op): string => acts.settle(actor, op, `${op.name} of ${actor.label}, another`, true, 2);
  if (begin) {
    const [a] = actors as [Actor];
    if (begin === "closed call") {
      steps.push(`a ${acts.claim(a, true)}`);
      if (a.ops[0]) steps.push(`a ${acts.settle(a, a.ops[0], a.ops[0].name, true)}`);
    }
    if (begin !== "call") steps.push(`a ${acts.close(a, false)}`);
    steps.push(`a ${acts.claim(a, true)}`, `a ${acts.copy(a, false)}`);
  }
  for (const [who, act] of given?.list ?? []) {
    const actor = actors[who]!, op = actor.ops.find(({ settled }) => !settled) ?? actor.ops.at(-1)!;
    // There may be nothing to send again, or no call where a claim was refused.
    if (act === "sends the old close again" ? actor.lost.length === 0 : act.startsWith("settles") && !op) continue;
    if (act === "claims") {
      steps.push(`${actor.label} ${acts.claim(actor, true)}`);
      // It is told that it is in a copy, and asks again.
      while (actor.lost.some(({ path }) => path.endsWith("claim")) && sent < most) steps.push(`${actor.label} ${acts.repeat(actor, true)}`);
      continue;
    }
    steps.push(`${actor.label} ${act === "settles" ? acts.settle(actor, op, `${op.name}${given!.shared ? "" : ` of ${actor.label}`}`, true) : act === "settles again" ? again(actor, op) : act === "closes" ? acts.close(actor, true) : acts.repeat(actor, true)}`);
  }
  for (let n = 0; n < count && sent < most; n++) step(pick(actors));
  if (finish) for (const actor of actors) {
    // A claim that a copy has to send again in its own epoch is asked for up to three times.
    for (let n = 0; n < 3 && actor.lost.length > 0 && sent < most; n++) steps.push(`${actor.label} ${acts.repeat(actor, true)}`);
    for (const op of actor.ops) if (!op.settled && sent < most) steps.push(`${actor.label} ${settling(actor, op, true)}`);
    if (sent < most && !(wide && choose(4) === 0)) steps.push(`${actor.label} ${acts.close(actor, true)}`);
  }
  const entries = cameFrom(stations), silent = expected.find(({ machine }) => !closed.has(machine) || (worked.get(machine) ?? -1) > closed.get(machine)!), twice = [...told].find(([, all]) => all.size > 1);
  const never = silent ? `${silent.machine} never closed after its last call` : twice ? `${twice[0].split(" ")[0]} gave two answers under one nonce` : undefined;
  let own: Reported | string | undefined;
  if (stations.size === 1 && entries.length > 0) {
    const [station] = stations.values();
    try {
      station!.expect("r", expected);
      own = station!.report("r");
    } catch (error) { own = String(error); }
  }
  for (const station of stations.values()) station.close();
  return { steps, bare, limits, entries, expected, answers: replies.size, refused, broken, never, odd: odder, own };
}

/** Every order that has each entry after what comes before it in its journal and after what it has seen. */
export function* replays({ entries }: History, done: number[] = []): Generator<number[]> {
  if (done.length === entries.length) return yield [...done];
  for (const [place, { after }] of entries.entries()) {
    if (!done.includes(place) && after.every((one) => done.includes(one))) yield* replays({ entries } as History, [...done, place]);
  }
}
/** The history with clocks that lead to this order. */
export const timed = (history: History, order: readonly number[]): Came[] => history.entries.map((one, place) => ({ ...one, entry: { ...one.entry, at: start + 1 + order.indexOf(place) } }));
const late = start + 2 * long;
const lasts = (entries: readonly Came[]): Came[] => entries.filter(({ from, entry }) => !entries.some((one) => one.from.journal === from.journal && one.entry.n > entry.n));
function collecting<T>({ Collector }: Classes, { limits, expected }: History, use: (collector: Collector) => T): T {
  const collector = new Collector(":memory:", { now: () => late, limits });
  try {
    collector.expect("r", expected);
    return use(collector);
  } finally { collector.close(); }
}
export const replayed = (classes: Classes, history: History, order: readonly number[]): Reported => collecting(classes, history, (collector) => {
  const entries = timed(history, order);
  for (const { from, entry: { n } } of lasts(entries)) collector.take(from, entries.filter((one) => one.from.journal === from.journal).map(({ entry }) => entry).slice(0, n), late);
  return collector.report("r");
});

/** What arrives: an entry, or a hand-over with nothing in it. Each says up to when its worker had told all up to `n`. */
export interface Arrival { from: From; entries: Entry[]; upto: number; last: number }
/** `apart`: the last word of each worker comes by itself, and otherwise with its last entry. */
export function arrivals(history: History, order: readonly number[], apart: boolean): Arrival[] {
  const entries = timed(history, order), ends = lasts(entries);
  return [
    ...entries.map((one): Arrival => ({ from: one.from, entries: [one.entry], upto: ends.includes(one) && !apart ? late : one.entry.at, last: one.entry.n })),
    ...(apart ? ends.map(({ from, entry }): Arrival => ({ from, entries: [], upto: late, last: entry.n })) : []),
  ];
}
export function arrived(classes: Classes, history: History, all: readonly Arrival[], apart: boolean): Reported {
  return collecting(classes, history, (collector) => {
    for (const [place, { from, entries, upto, last }] of all.entries()) {
      (collector.take as (...of: unknown[]) => unknown).call(collector, from, entries, upto, ...(entries.length === 0 ? [last] : []));
      // It may be asked at any time, and that changes nothing.
      if (place % 3 === 1) collector.report("r");
    }
    // A worker goes on saying that there is nothing new.
    if (apart) for (const { from, last, entries } of all) if (entries.length === 0) (collector.take as (...of: unknown[]) => unknown).call(collector, from, [], late, last);
    return collector.report("r");
  });
}
export const permutations = <T>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((one, place) => permutations(list.toSpliced(place, 1)).map((rest) => [one, ...rest])));
/** All orders if there are no more than `most`. Otherwise the reverse, or any if it is one only, and then by turns one moved to the front, one to the end, and any. */
export function* deliveries<T>(list: readonly T[], random: () => number, most: number): Generator<T[]> {
  if (most === 0) return;
  if (list.reduce((all, _, place) => all * (place + 1), 1) <= most) return yield* permutations(list);
  yield most > 1 || random() < 0.5 ? list.toReversed() : shuffled(list, random);
  for (let n = 1; n < most; n++) {
    const place = Math.floor(random() * list.length), rest = list.toSpliced(place, 1);
    yield n % 3 === 0 ? [list[place]!, ...rest] : n % 3 === 1 ? [...rest, list[place]!] : shuffled(list, random);
  }
}

/** Goes through all rows of choices, one after the other: `next` is false once there is none left. */
export class Odometer {
  #row: { at: number; of: number }[] = [];
  #place = 0;
  readonly choose: Choose = (of) => (this.#row[this.#place] ??= { at: 0, of }, this.#row[this.#place++]!.at);
  next(): boolean {
    this.#row.length = this.#place;
    this.#place = 0;
    while (this.#row.length > 0 && this.#row.at(-1)!.at + 1 === this.#row.at(-1)!.of) this.#row.pop();
    if (this.#row.length === 0) return false;
    this.#row.at(-1)!.at++;
    return true;
  }
}
