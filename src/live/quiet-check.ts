// What a recorded pair of runs shows, from its files alone: one run whose point was saved in the middle of a call, and the same
// with a quiet point. It needs no cluster, and asks no service.
//   node src/live/quiet-check.ts FOLDER [--brief]
// FOLDER has a folder for each run, or what src/live/quiet-pack.ts made of them. --brief leaves out the table of the pairs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Report } from "../core/ledger.ts";
import { undoneIn } from "../core/memory.ts";
import type { State, Step } from "../guest/quiet.ts";
import { unpacked } from "./quiet-pack.ts";
import { planOf, type Plan } from "./quiet-plan.ts";
import { broken } from "./seal.ts";

/** "refused": the service was started with FORKEX_QUIET=0, and the run asked for quiet points all the same. */
export type Kind = "without" | "quiet" | "refused";
export interface Machine { id: string; from: string | null; replaces: string | null; done?: State }
export interface Manifest {
  run: string; kind: Kind; seed: string; number: number; plan: Plan; within: number | null; startedAt: string; commit: string | null; virtax: string; node: string;
  /** By this computer's clock right before and right after the provider told its own, in ms. */
  clock?: { before: number; provider: number; after: number };
  /** `waitedMs` is until the service said that none of the agent's calls was open, and `heldMs` how long new ones were held back. */
  point?: { askedAt: number; id?: string; of?: string; answeredMs: number; waitedMs?: number; heldMs?: number };
  /** Why Forkex's helper saved no point. */
  noPoint?: string;
  /** What it answered with FORKEX_QUIET=0, and what was there afterwards. */
  refused?: { point: string; fork: string; points: number; copies: number };
  machines: Machine[]; outcome: "completed" | "failed"; failure?: string; cleanupFailures?: string[]; elapsedMs: number; files: unknown;
}
export interface Checked {
  number: number; kind: Kind; action: Plan["action"];
  /** Why it says nothing: Virtax or the runner failed. */
  void?: string;
  noPoint?: string; verdict?: Report["verdict"]; kinds: string[]; count?: number; receipts?: number;
  /** Whether the provider had a call and had not answered it when the point was saved. Null when no other machine can show it. */
  duringCall?: boolean | null;
  /** Until no call was open any more. The agent's new calls were held back for longer, until the point was saved: `heldMs`. */
  waitedMs?: number; heldMs?: number;
  /** How much longer the provider took over the calls that it had when the point was asked for. */
  leftMs?: number;
  wrong?: string;
}

/** By how much the provider's clock is ahead of the runner's, in ms. Nothing when it can't be told apart. */
export const aheadOf = ({ before, provider, after }: NonNullable<Manifest["clock"]>): number => (before <= provider && provider <= after ? 0 : provider - (before + after) / 2);
/** The calls that the provider had and had not answered, as the two machines remember it. */
export function callsAt(of: readonly Step[], to: readonly Step[]): string[] {
  const open = new Set<string>();
  for (const [nth, { mark, step, call }] of of.entries()) {
    if (to[nth]?.mark !== mark) break;
    if (step === "sent") open.add(call);
    if (step === "answered") open.delete(call);
  }
  return [...open];
}
const sorted = (ids: readonly (string | null)[]): (string | null)[] => [...ids].sort();
const isSame = (one: readonly (string | null)[], other: readonly (string | null)[]): boolean => isDeepStrictEqual(sorted(one), sorted(other));

/** What a VERIFIED says that is not so. Each part is held against the receipts and what the machines say they remember. */
function wronglyVerified(report: Report, receipts: readonly string[], { machines }: Manifest): string | undefined {
  const { operations, problems, epochs, count } = report;
  if (problems.length > 0) return "the verdict is VERIFIED, and the report lists a problem";
  if (count !== receipts.length || operations.length !== count) return `the verdict is VERIFIED for ${count} calls, and the provider has ${receipts.length} receipts`;
  if (operations.some(({ outcome }) => outcome !== "ok") || epochs.some(({ closed }) => closed !== 1)) return "the verdict is VERIFIED, and a call failed or a machine has not closed";
  if (!isSame(operations.map(({ response }) => response), receipts)) return "the verdict is VERIFIED, and the answers are not those of the receipts";
  if (!isDeepStrictEqual(report.machines, machines.map(({ id, from, replaces }) => ({ machine: id, from, replaces })))) return "the verdict is VERIFIED, and the report has other machines than there were";
  if (!machines.every(({ done }) => done?.phase === "done")) return "the verdict is VERIFIED, and a machine was not done";
  const replaced = new Set(machines.map(({ replaces }) => replaces)), kept = new Set(machines.flatMap(({ id, done }) => (replaced.has(id) ? [] : done!.answers)));
  const undone = undoneIn(report);
  if (!undone.sure) return `the verdict is VERIFIED, and the undone calls are not known: ${undone.why}`;
  return isSame(undone.undone.map(({ response }) => response), receipts.filter((id) => !kept.has(id))) ? undefined : "the verdict is VERIFIED, and the undone calls are not the receipts that no standing machine remembers";
}

/** One recording. What can't be read is wrong too. */
export function check(folder: string, { seed, number, kind }: { seed: string; number: number; kind: Kind }): Checked {
  const plan = planOf(seed, number), its: Checked = { number, kind, action: plan.action, kinds: [] };
  if (!existsSync(join(folder, "manifest.json"))) return { ...its, void: "it was cut off before its end" };
  try {
    const json = <Thing>(file: string): Thing => JSON.parse(readFileSync(join(folder, file), "utf8")) as Thing;
    const manifest = json<Manifest>("manifest.json"), { point, clock, refused, noPoint, machines } = manifest;
    if (!isDeepStrictEqual([manifest.seed, manifest.number, manifest.kind, manifest.plan], [seed, number, kind, plan])) return { ...its, wrong: "it is not the run that its seed, its number and its folder say" };
    if (manifest.outcome !== "completed") return { ...its, void: manifest.failure ?? "it failed and did not say why" };
    const unlike = broken(folder, manifest.files);
    if (unlike !== undefined) return { ...its, wrong: unlike };
    const report = json<Report>("ledger.json");
    const served = readFileSync(join(folder, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; at: string; asked: { delay: number } });
    const receipts = served.map(({ id }) => id);
    Object.assign(its, { verdict: report.verdict, kinds: [...new Set(report.problems.map(({ kind: one }) => one))].sort(), count: report.count, receipts: receipts.length, ...(noPoint === undefined ? {} : { noPoint }) });
    if (!point || !clock) return { ...its, wrong: "it does not say when the point was asked for" };
    const ahead = aheadOf(clock);
    its.leftMs = Math.round(Math.max(0, ...served.map(({ at, asked }) => [Date.parse(at) - ahead, asked.delay] as const).filter(([at]) => at <= point.askedAt).map(([at, delay]) => at + delay - point.askedAt)));
    if (point.waitedMs !== undefined) its.waitedMs = point.waitedMs;
    if (point.heldMs !== undefined) its.heldMs = point.heldMs;
    const [source, other] = machines;
    its.duringCall = source?.done && other?.done ? callsAt(source.done.steps, other.done.steps).length > 0 : null;
    return { ...its, ...wrongIn(its, manifest, report, receipts, refused) };
  } catch (error) {
    return { ...its, wrong: `it can't be checked: ${String(error)}` };
  }
}
function wrongIn(its: Checked, manifest: Manifest, report: Report, receipts: readonly string[], refused: Manifest["refused"]): { wrong?: string } {
  const say = (wrong: string | undefined): { wrong?: string } => (wrong === undefined ? {} : { wrong });
  if (receipts.length === 0 || new Set(receipts).size !== receipts.length) return say("there are no receipts, or two have the same id");
  if (report.verdict === "VERIFIED") {
    const wrong = wronglyVerified(report, receipts, manifest);
    if (wrong !== undefined) return say(wrong);
  } else if (report.problems.length === 0) return say("the verdict is UNVERIFIED, and no problem says why");
  if (its.kind === "quiet" && its.kinds.includes("uncertain")) return say("it was to be quiet, and the report has `uncertain`");
  // The helper gives a point only when it says that it is quiet.
  if (its.kind === "quiet" && its.noPoint === undefined && its.duringCall !== false) return say(its.duringCall === null ? "nothing shows what the quiet point was saved in" : "the point was called quiet, and the provider had a call then");
  if (its.kind !== "refused") return {};
  if (!refused || ![refused.point, refused.fork].every((said) => said.includes("FORKEX_QUIET=0"))) return say("a quiet point was not refused for the switch");
  if (refused.points + refused.copies > 0 || manifest.machines.length !== 1) return say("a quiet point was refused, and something was made all the same");
  return say(report.verdict === "VERIFIED" ? undefined : "the refusal left the run UNVERIFIED");
}

const middle = (all: readonly number[]): number => {
  const ordered = [...all].sort((one, other) => one - other), half = ordered.length >> 1;
  return ordered.length % 2 === 1 ? ordered[half]! : (ordered[half - 1]! + ordered[half]!) / 2;
};
const seconds = (ms: number | undefined): string => (ms === undefined ? "" : (ms / 1_000).toFixed(2));
const shown = (one: Checked | undefined): string => (!one ? "not played" : one.wrong !== undefined ? "WRONG" : one.void !== undefined ? "void"
  : `${one.noPoint === undefined ? "" : "no point, "}${one.verdict}${one.kinds.length > 0 ? ` (${one.kinds.join(", ")})` : ""}`);
const counted = (one: Checked | undefined): string => (one?.count === undefined ? "" : one.count === one.receipts ? `${one.count}, right` : `${one.count}, and ${one.receipts} receipts`);

/** Everything in a folder of pairs, as text, with what is wrong in it. */
export function checkAll(folder: string): { text: string; wrong: number; checked: Checked[] } {
  const lines: string[] = [], checked: Checked[] = [], faults: string[] = [];
  const plans = join(folder, "plan.json"), refused = join(folder, "refused");
  if (existsSync(plans)) {
    const { seed, pairs } = JSON.parse(readFileSync(plans, "utf8")) as { seed: string; pairs: number };
    lines.push("| Pair | From the point | Without `quiet` | Count | With `quiet` | Count | Calls still took, s | No call open after, s | New calls held back, s |", "|---:|---|---|---|---|---|---:|---:|---:|");
    for (let number = 1; number <= pairs; number++) {
      const [without, quiet] = (["without", "quiet"] as const).map((kind) => {
        const its = join(folder, `${number}-${kind}`);
        if (existsSync(its)) return check(its, { seed, number, kind });
        faults.push(`pair ${number}, ${kind}: it was not played, or its recording is gone`);
        return undefined;
      });
      checked.push(...[without, quiet].flatMap((one) => one ?? []));
      lines.push(`| ${number} | ${planOf(seed, number).action === "fork" ? "a copy" : "a rollback"} | ${shown(without)} | ${counted(without)} | ${shown(quiet)} | ${counted(quiet)} | ${seconds(quiet?.leftMs)} | ${seconds(quiet?.waitedMs)} | ${seconds(quiet?.heldMs)} |`);
    }
    for (const kind of ["without", "quiet"] as const) {
      const all = checked.filter((one) => one.kind === kind), ended = all.filter((one) => one.void === undefined), played = ended.filter(({ noPoint }) => noPoint === undefined), without = ended.length - played.length, many = (is: (one: Checked) => boolean): number => played.filter(is).length;
      lines.push("", `${kind === "quiet" ? "With" : "Without"} \`quiet\`: ${played.length} runs played, ${all.length - ended.length} void, ${without} that got no point`,
        `  VERIFIED ${many(({ verdict }) => verdict === "VERIFIED")}, UNVERIFIED ${many(({ verdict }) => verdict === "UNVERIFIED")}, and ${many(({ kinds }) => kinds.includes("uncertain"))} of those for \`uncertain\``,
        `  the count was right in ${many(({ count, receipts }) => count !== undefined && count === receipts)}, the point was saved during a call in ${many(({ duringCall }) => duringCall === true)}`);
      if (kind === "quiet" && (all.length - played.length) * 20 > all.length) faults.push(`${all.length - played.length} of ${all.length} quiet runs got no point`);
    }
    const quiet = checked.filter(({ kind, noPoint }) => kind === "quiet" && noPoint === undefined), waits = quiet.flatMap(({ waitedMs }) => waitedMs ?? []), left = quiet.flatMap(({ leftMs }) => leftMs ?? []), held = quiet.flatMap(({ heldMs }) => heldMs ?? []);
    if (waits.length > 0) lines.push("", `A quiet point waited ${seconds(middle(waits))} s in the median and ${seconds(Math.max(...waits))} s at the longest until no call was open. The calls under way still took ${seconds(middle(left))} s and ${seconds(Math.max(...left))} s.`);
    if (held.length > 0) lines.push(`The agent's new calls were held back for longer, until the point was saved: ${seconds(middle(held))} s in the median and ${seconds(Math.max(...held))} s at the longest.`);
  }
  if (existsSync(refused)) {
    const file = join(refused, "manifest.json"), { seed = "", number = 1 } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Partial<Manifest> : {};
    const one = check(refused, { seed, number, kind: "refused" });
    checked.push(one);
    // There is only this one, so without it nothing shows what the switch does.
    if (one.void !== undefined) faults.push(`refused: nothing was shown, ${one.void}`);
    lines.push("", `With FORKEX_QUIET=0: ${one.void !== undefined ? `void, ${one.void}` : one.wrong !== undefined ? "WRONG" : `every quiet point was refused, nothing was saved or made, and the run ended ${shown(one)} with the count ${counted(one)}`}`);
  }
  for (const { number, kind, void: reason, noPoint, wrong } of checked) {
    if (wrong !== undefined) faults.push(`${number}-${kind}: ${wrong}`);
    else if (reason !== undefined) lines.push(`void ${number}-${kind}: ${reason}`);
    else if (noPoint !== undefined) lines.push(`no point ${number}-${kind}: ${noPoint}`);
  }
  if (checked.every((one) => one.void !== undefined)) faults.push("nothing was played");
  for (const fault of faults) lines.push(`WRONG ${fault}`);
  lines.push("", `${checked.length} recordings checked, ${faults.length} wrong`);
  return { text: lines.join("\n"), wrong: faults.length, checked };
}

if (import.meta.main) {
  const [folder, brief] = process.argv.slice(2);
  if (folder === undefined || (brief !== undefined && brief !== "--brief") || !existsSync(folder) || readdirSync(folder).length === 0) throw new Error("give the folder of the pairs");
  const { text, wrong, checked } = unpacked(folder, checkAll);
  // The README says how often `npm run replay` prints "0 wrong", of other recordings. So the short form says it in other words.
  const isWhole = wrong === 0 && checked.every((one) => one.void === undefined && one.noPoint === undefined);
  const short = text.split("\n").filter((line) => !line.startsWith("|")).slice(0, isWhole ? -1 : undefined).join("\n").trim();
  console.log(brief === undefined ? text : !isWhole ? short : `${short}\n\nAll ${checked.length} recordings are as they must be.`);
  process.exitCode = wrong > 0 ? 1 : 0;
}
