// Small campaigns for the tests of the plans, the recount and the campaign itself: what a run found, and its files as they are kept.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export type Part = "fresh" | "killed" | "long";
export interface Call { after: number; takes: number; beside?: true }
export interface Plan {
  number: number; part: Part; action: "fork" | "nested" | "once" | "twice" | "sleep" | "many"; copies: number; calls: Call[]; point: number | number[];
  fault: { what: "copy" | "source" | "service"; at: number } | null; bad: { call: number; how: "error" | "dropped" } | null; close: "told" | "itself";
}
export interface Check {
  where: (string | null)[]; verdict: string; count: number; kinds: string[]; ledger: (string | null)[]; receipts: string[]; undone: string[] | null;
  machines: { id: string; standing: boolean; remembers: string[] | null }[]; simple: { last: number | null; spans: number }; sha256: { report: string; receipts: string };
}
export interface Line { number: number; plan: Plan; status: string; reason?: string; seconds: number; load: number; helper?: "failed"; checks: Check[] }
export type PlanOf = (seed: string, part: Part, number: number) => Plan;
export type Recount = (folder: string, options?: { raw?: string }) => { text: string; wrong: number; faults: string[] };
export interface World { play(plan: Plan, folder: string, check: (one: Check) => void): Promise<unknown>; now(): number; load(): number; commit: string; virtax: string }
export type Campaign = (options: { part: Part; seed: string; runs: number; until?: number; together: number; out: string; lead: number; rest?: string; signal?: AbortSignal; only?: number }, world: World) => Promise<void>;

const from = (path: string): Promise<any> => import(new URL(`../${path}`, import.meta.url).href);
export const loadPlanOf = async (): Promise<PlanOf> => (await from("src/live/plan.ts")).planOf;
export const loadRecount = async (): Promise<Recount> => (await from("scripts/recount.ts")).recount;
export const loadCampaign = async (): Promise<Campaign> => (await from("src/live/campaign.ts")).campaign;

export const sha256 = (what: string | Buffer): string => createHash("sha256").update(what).digest("hex");
/** An answer ID as a line has it. */
export const short = (id: string): string => sha256(id).slice(0, 12);

/** What a check of a run found, with the answer IDs themselves. */
export interface Found { verdict: string; count: number; kinds: string[]; ledger: (string | null)[]; receipts: string[]; undone: string[] | null; machines: { id: string; standing: boolean; remembers: string[] | null }[] }
/** Four calls and a rollback: the machine that was replaced knew the third, and the one that stands doesn't. */
export function right(plan: Plan, nth = 1): Found {
  const [one, two, three, four] = [1, 2, 3, 4].map((call) => `msg_${plan.part}-${plan.number}-${nth}-${call}`) as [string, string, string, string];
  return {
    verdict: "VERIFIED", count: 4, kinds: [], ledger: [two, one, four, three], receipts: [one, two, three, four], undone: [three],
    machines: [{ id: "mch_a", standing: false, remembers: [one, two, three] }, { id: "mch_b", standing: true, remembers: [one, two, four] }],
  };
}
/** The recording of a check and its line. `nth` is the check of a long life. */
export function kept(folder: string, found: Found, places: (string | null)[], nth?: number): Check {
  const end = nth === undefined ? "" : `-${nth}`, { verdict, count, kinds, undone, machines } = found;
  const report = `${JSON.stringify({ run: "r", verdict, count, problems: kinds.map((kind) => ({ kind, detail: "" })), operations: found.ledger.map((response, seq) => ({ epoch: "e", seq: seq + 1, outcome: response === null ? "error" : "ok", response })) })}\n`;
  const receipts = found.receipts.map((id) => `${JSON.stringify({ id, asked: { run: "r", task: "plan", delay: 0 } })}\n`).join("");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `report${end}.json`), report);
  writeFileSync(join(folder, `receipts${end}.jsonl`), receipts);
  return {
    where: places, verdict, count, kinds, ledger: found.ledger.map((id) => id && short(id)), receipts: found.receipts.map(short), undone: undone && undone.map(short),
    machines: machines.map(({ remembers, ...machine }) => ({ ...machine, remembers: remembers && remembers.map(short) })), simple: { last: machines.at(-1)?.remembers?.length ?? null, spans: found.ledger.length }, sha256: { report: sha256(report), receipts: sha256(receipts) },
  };
}
export const rollbacks = 25;
export const placesOf = ({ point }: Plan, place: string | null = "between"): (string | null)[] => (typeof point === "number" ? [place] : point.map(() => place));

/** A seed whose first plans are all forks and rollbacks, so that a part's own line counts them all. */
export function awake(planOf: PlanOf, part: Part, runs: number): string {
  for (let n = 1; n < 100_000; n++) if (Array.from({ length: runs }, (_, index) => planOf(`seed ${n}`, part, index + 1)).every(({ action }) => action !== "sleep")) return `seed ${n}`;
  throw new Error(`no seed has ${runs} plans without a sleep`);
}
/** What is not as in `right`, by number. A void run has a reason, and one check that it came to before if `found` has it too. */
export interface Shape { part?: Part; seed?: string; runs?: number; found?: Record<number, (good: Found, nth: number) => Found>; voids?: Record<number, string>; place?: string }
/** Writes a part that ended, with all that has to be there, and gives its folder. `keeps` says which recordings stay in it, if not only those that must. */
export function written(campaign: string, planOf: PlanOf, { part = "fresh", runs = 3, seed = runs > 12 ? "a seed" : awake(planOf, part, runs), found = {}, voids = {}, place = "between" }: Shape = {}, keeps?: (number: number) => boolean): string {
  const must = new Set([...Object.keys(found), ...Object.keys(voids)].map(Number));
  const folder = join(campaign, part), aside = join(campaign, "..", `aside-${sha256(folder).slice(0, 8)}`), lines: Line[] = [];
  mkdirSync(join(folder, "raw"), { recursive: true });
  for (let number = 1; number <= runs; number++) {
    const plan = planOf(seed, part, number), raw = join((keeps?.(number) ?? (number % 50 === 0 || must.has(number))) ? join(folder, "raw") : aside, `${number}`), reason = voids[number];
    mkdirSync(raw, { recursive: true });
    if (reason !== undefined) {
      writeFileSync(join(raw, "manifest.json"), "{}\n");
      const one = found[number], long = part === "long";
      lines.push({ number, plan, status: "void", reason, seconds: 1.5, load: 2, checks: one ? [kept(raw, one(right(plan), 1), long ? [place] : placesOf(plan, place), long ? 1 : undefined)] : [] });
      continue;
    }
    const checks = Array.from({ length: part === "long" ? rollbacks : 1 }, (_, index) => kept(raw, (found[number] ?? ((good) => good))(right(plan, index + 1), index + 1), part === "long" ? [place] : placesOf(plan, place), part === "long" ? index + 1 : undefined));
    lines.push({ number, plan, status: "played", seconds: 4.5, load: 3.25, checks });
  }
  writeFileSync(join(folder, "plan.json"), `${JSON.stringify({ seed, part, runs, until: null, commit: "0".repeat(40), virtax: "0.1.26", started: "2026-12-31T23:30:00.000Z", lead: 40 })}\n`);
  writeFileSync(join(folder, "end.json"), `${JSON.stringify({ ended: "2027-01-01T08:30:00.000Z", by: "runs", played: runs })}\n`);
  write(folder, lines);
  return folder;
}
const packed = (folder: string): string => join(folder, "runs.jsonl.gz");
export const textOf = (folder: string): string => gunzipSync(readFileSync(packed(folder))).toString("utf8");
export const linesOf = (folder: string): Line[] => textOf(folder).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
export const writeText = (folder: string, text: string): void => writeFileSync(packed(folder), gzipSync(text));
export const write = (folder: string, lines: readonly unknown[]): void => writeText(folder, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
/** Changes one JSON file. */
export function edit(path: string, change: (all: any) => void): void {
  const all = JSON.parse(readFileSync(path, "utf8")) as unknown;
  change(all);
  writeFileSync(path, `${JSON.stringify(all)}\n`);
}
