// What one run of a campaign will do, drawn from the campaign's seed and the run's number alone. The same seed gives the
// same plans on every computer: only whole hashes and sums and products of numbers are used, never a clock or Math.random.
import { createHash } from "node:crypto";

export type Part = "fresh" | "killed" | "long";
export const parts = ["fresh", "killed", "long"] as const satisfies Part[];
/** `after` is a pause in ms: from the start of the call before it with `beside`, else from that one's end. `takes` is how long the provider takes. */
export interface Call { after: number; takes: number; beside?: true }
export type Action = "fork" | "nested" | "once" | "twice" | "sleep" | "many";
export interface Fault { what: "copy" | "source" | "service"; /** In ms, from when the copies or the replacement run. */ at: number }
/** One call that the provider keeps a receipt of and does not answer well. `call` counts from 0. */
export interface Bad { call: number; how: "error" | "dropped" }
export interface Plan {
  number: number; part: Part; action: Action; copies: number; calls: Call[];
  /** A share of the time that the calls take. A second one is of what is left after the first. In the part "long" the number of calls before each point. */
  point: number | number[];
  fault: Fault | null; bad: Bad | null;
  /** "told": after its last call the agent waits until the last point is ready. "itself": it closes at once. */
  close: "told" | "itself";
}

/**
 * What was under way when a point was saved. Of several calls the first of this list counts: the provider had one, the end
 * of one was being told, one asked for its number, the agent closed, no call was under way, all calls were over.
 */
export const places = ["open", "settle", "claim", "closing", "between", "after"] as const;
export type Place = (typeof places)[number];
/** One report of Forkex, held against the receipts and the machines. Answer ids are the first 12 hex characters of their SHA-256. */
export interface Check {
  where: (Place | null)[]; verdict: "VERIFIED" | "UNVERIFIED"; count: number; kinds: string[];
  ledger: (string | null)[]; receipts: string[]; undone: (string | null)[] | null;
  machines: { id: string; standing: boolean; remembers: string[] | null }[];
  /** Two simple counts. `last` is null when that machine never told what it remembers, and `spans` when the traces could not be read. */
  simple: { last: number | null; spans: number | null };
  sha256: { report: string; receipts: string };
}
export type Line = { number: number; plan: Plan; seconds: number; load: number; checks: Check[]; /** Forkex's own helper failed, and what there was is judged. */ helper?: "failed" } & ({ status: "played" } | { status: "void"; reason: string; /** The checks that it had handed over when it failed, if any. */ judged?: number });

/** When each call begins and ends, in ms from the start of the first, if nothing but the provider takes time. */
export function timesOf(calls: readonly Call[]): { start: number; end: number }[] {
  const times: { start: number; end: number }[] = [];
  for (const { after, takes, beside } of calls) {
    const before = times.at(-1), start = before ? (beside ? before.start : before.end) + after : 0;
    times.push({ start, end: start + takes });
  }
  return times;
}
export const lengthOf = (calls: readonly Call[]): number => Math.max(...timesOf(calls).map(({ end }) => end));
const mostAtOnce = 3;
/**
 * Plays the calls. `before` is asked before each, when nothing of those it waits for is under way. A call takes longer than the
 * provider does, so one that would be the fourth at once waits until another has ended.
 */
export async function playCalls(calls: readonly Call[], { call, wait, before }: { call: (nth: number) => Promise<void>; wait: (ms: number) => Promise<void>; before: (nth: number) => Promise<void> }): Promise<void> {
  const ends: Promise<void>[] = [], running = new Set<Promise<void>>();
  for (const [nth, { after, beside }] of calls.entries()) {
    // One that is beside another counts its pause from that one's start, which was just now.
    if (!beside) await ends[nth - 1];
    await before(nth);
    await wait(after);
    while (running.size >= mostAtOnce) await Promise.race(running);
    const end: Promise<void> = call(nth).finally(() => running.delete(end));
    running.add(end);
    ends.push(end);
  }
  await Promise.all(ends);
}

/** The most calls under way at one moment. */
function atOnce(calls: readonly Call[]): number {
  const times = timesOf(calls);
  return Math.max(...times.map((one) => Math.max(1, times.filter(({ start, end }) => start <= one.start && one.start < end).length)));
}

const longest = 3_000, rollbacks = 25;
/** Numbers from 0 up to 1, evenly. */
function dice(name: string): () => number {
  let drawn = 0;
  return () => createHash("sha256").update(`${name} ${drawn++}`).digest().readUIntBE(0, 6) / 2 ** 48;
}
/** From 1 to 3,000 ms, evenly on a log scale. Math.pow may differ from one computer to another, and products can't. */
function duration(draw: number): number {
  let ms = 1;
  for (let step = Math.floor(draw * 805); step > 0; step--) ms *= 1.01;
  return Math.min(Math.round(ms), longest);
}

export function planOf(seed: string, part: Part, number: number): Plan {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("the runs are numbered from 1");
  const draw = dice(JSON.stringify([seed, part, number]));
  /** A whole number from `least` to `most`. */
  const whole = (least: number, most: number): number => least + Math.floor(draw() * (most - least + 1));
  const one = <Thing>(things: readonly Thing[]): Thing => things[whole(0, things.length - 1)]!;

  const action: Action = part === "long" ? "many" : one(["fork", "nested", "once", "twice", "sleep"] as const);
  const copies = action === "fork" ? whole(1, 3) : action === "nested" ? 1 : 0;
  // The moments of a claim and of a settlement are short, so in some runs there is nothing else.
  const isFast = part !== "long" && draw() < 1 / 3, many = part === "long" ? whole(rollbacks + 1, 40) : isFast ? 8 : whole(2, 8), most = part === "long" ? 1 : whole(1, mostAtOnce), calls: Call[] = [];
  while (calls.length < many) {
    const before = calls.at(-1), takes = isFast ? 0 : duration(draw()), after = before ? whole(0, isFast ? 50 : 1_000) : 0;
    const beside: Call | undefined = before && before.takes > 0 && draw() < 1 / 2 ? { after: whole(0, Math.min(1_000, before.takes - 1)), takes, beside: true } : undefined;
    calls.push(beside && atOnce([...calls, beside]) <= most ? beside : { after, takes });
  }

  /** Four digits are enough: the share is only aimed at. */
  const share = (): number => Math.floor(draw() * 10_000) / 10_000;
  let point: Plan["point"];
  if (action === "many") {
    point = Array.from({ length: many - 1 }, (_, index) => index + 1);
    while (point.length > rollbacks) point.splice(whole(0, point.length - 1), 1);
  } else point = action === "nested" || action === "twice" ? [share(), share()] : share();
  const isStruck = part === "killed" || (part === "fresh" && action !== "sleep" && draw() < 0.35);
  const what = part === "killed" ? "service" : action === "fork" || action === "nested" ? one(["copy", "source"] as const) : "copy";
  const fault = isStruck ? { what, at: whole(0, 6_000) } satisfies Fault : null;
  const bad = part === "fresh" && draw() < 0.1 ? { call: whole(0, many - 1), how: one(["error", "dropped"] as const) } satisfies Bad : null;
  return { number, part, action, copies, calls, point, fault, bad, close: part !== "long" && draw() < 0.1 ? "itself" : "told" };
}
