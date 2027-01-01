// Counts a campaign again from its files: draws every plan again from the seed, looks for a number that is missing, and
// compares the answer ids itself. It needs Node and this repository, and nothing installed.
//   node scripts/recount.ts CAMPAIGN-FOLDER [--raw FOLDER] [--brief]
// --raw is the folder of the recordings that aren't in the campaign's own, as PART/NUMBER. --brief leaves out the
// numbers when everything is right.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { parts, places, planOf, type Check, type Line, type Part, type Place, type Plan } from "../src/live/plan.ts";

export type Judged = "right" | "wrong" | "unverified";
const same = (one: readonly (string | null)[], other: readonly (string | null)[]): boolean => isDeepStrictEqual([...one].sort(), [...other].sort());
/** What a check is, from its lists alone. */
export function judge({ verdict, count, ledger, receipts, undone, machines }: Check): Judged {
  if (verdict !== "VERIFIED") return "unverified";
  if (ledger.includes(null) || !same(ledger, receipts) || count !== ledger.length) return "wrong";
  // Forkex may refuse to give the list. It says so then, and claims nothing.
  if (undone === null) return "right";
  const standing = machines.filter((machine) => machine.standing), remembered = new Set(standing.flatMap(({ remembers }) => remembers ?? []));
  const lost = receipts.filter((id) => !remembered.has(id));
  if (standing.every(({ remembers }) => remembers !== null)) return same(undone, lost) ? "right" : "wrong";
  // One that never told what it remembers may know any of the others.
  for (const id of undone) {
    const at = id === null ? -1 : lost.indexOf(id);
    if (at < 0) return "wrong";
    lost.splice(at, 1);
  }
  return "right";
}
const isRefused = ({ verdict, undone }: Check): boolean => verdict === "VERIFIED" && undone === null;
const isPartly = ({ verdict, undone, machines }: Check): boolean => verdict === "VERIFIED" && undone !== null && machines.some(({ standing, remembers }) => standing && remembers === null);

const said: Record<Place, string> = {
  open: "the provider had a call", settle: "the end of a call was being told", claim: "a call was asking for its number", closing: "the agent was closing", between: "between two calls", after: "all calls were over",
};
/** The points that a run has, and the checks. A long life has a check for each of its points. */
const shapeOf = ({ part, point }: Plan): { checks: number; points: number } => {
  const many = typeof point === "number" ? 1 : point.length;
  return part === "long" ? { checks: many, points: 1 } : { checks: 1, points: many };
};
const isText = (value: unknown): value is string => typeof value === "string";
const listOf = (value: unknown, is: (one: unknown) => boolean): boolean => Array.isArray(value) && value.every(is);
const orNull = (is: (one: unknown) => boolean) => (value: unknown): boolean => value === null || is(value);

/** What can't be read in a check, or undefined. */
function misshapen(check: Check): string | undefined {
  const { where, verdict, count, kinds, ledger, receipts, undone, machines, simple, sha256 } = check ?? {};
  if (verdict !== "VERIFIED" && verdict !== "UNVERIFIED") return `the verdict ${JSON.stringify(verdict)} is unknown`;
  if (!listOf(where, orNull((place) => places.includes(place as Place)))) return "its places can't be read";
  if (!Number.isSafeInteger(count) || !listOf(kinds, isText) || !listOf(ledger, orNull(isText)) || !listOf(receipts, isText) || !orNull((list) => listOf(list, orNull(isText)))(undone)) return "a list or the count is not there";
  if (!listOf(machines, (one) => { const { id, standing, remembers } = (one ?? {}) as Partial<Check["machines"][number]>; return isText(id) && typeof standing === "boolean" && orNull((list) => listOf(list, isText))(remembers); })) return "its machines can't be read";
  if (!orNull(Number.isSafeInteger)(simple?.spans) || !orNull(Number.isSafeInteger)(simple.last)) return "its simple counts are not there";
  if (!isText(sha256?.report) || !isText(sha256.receipts)) return "it has no SHA-256 of its recording";
  return undefined;
}

interface Result { text: string[]; wrong: number; faults: string[] }
const json = (path: string): any => JSON.parse(readFileSync(path, "utf8"));
const many = (count: number, what: string): string => `${count} ${what}${count === 1 ? "" : "s"}`;
const listed = (numbers: readonly number[]): string => numbers.length === 0 ? "none" : numbers.join(", ");
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function countPart(folder: string, part: Part, raw: string | undefined): Result {
  const faults: string[] = [], fault = (what: string): void => void faults.push(`${part}: ${what}`);
  const there = (file: string): any => { try { return json(join(folder, file)); } catch { fault(`${file} is not there or can't be read`); return undefined; } };
  const plan = there("plan.json"), end = there("end.json"), planned: number | undefined = isCount(plan?.runs) ? plan.runs : undefined;
  if (plan?.part !== part || !isText(plan.seed) || planned === undefined) fault("plan.json is not the plan of this part");
  if (!isText(end?.ended) || !["runs", "time", "asked", "broken"].includes(end.by) || !isCount(end.played)) fault("end.json doesn't say how the part ended");
  else if (planned === undefined || end.played > planned || (end.by === "runs" && end.played !== planned)) fault("end.json doesn't fit plan.json");

  const lines: Line[] = [];
  try {
    const text = gunzipSync(readFileSync(join(folder, "runs.jsonl.gz"))).toString("utf8");
    for (const [index, line] of text.split("\n").filter(Boolean).entries()) {
      try { lines.push(JSON.parse(line) as Line); } catch { fault(`line ${index + 1} can't be read`); }
    }
  } catch { fault("runs.jsonl.gz is not there or can't be read"); }
  if (end?.played !== lines.length) fault(`end.json says that ${JSON.stringify(end?.played)} runs were played, and there are ${lines.length} lines`);

  const nobody = (): Record<Judged, number> => ({ right: 0, wrong: 0, unverified: 0 });
  const tally = { right: 0, wrong: 0, unverified: 0, void: 0 }, at = new Map<Place | null, Record<Judged, number>>([...places, null].map((place) => [place, nobody()]));
  const slept = nobody(), forked = nobody(), beside = nobody();
  const kinds = new Map<string, number>(), wrongs: number[] = [], unexplained: number[] = [], voids = new Map<string, number[]>();
  let allTheSame = 0, checked = 0, compared = 0, lastWrong = 0, lastUnknown = 0, spansWrong = 0, spansUnknown = 0, refused = 0, partly = 0, helpers = 0;
  const count = (line: Line, number: number): void => {
    const wanted = isText(plan?.seed) ? planOf(plan.seed, part, number) : line?.plan;
    if (line?.number !== number) fault(`line ${number} is of the run ${JSON.stringify(line?.number)}`);
    if (!isDeepStrictEqual(line?.plan, wanted)) fault(`the plan of run ${number} is not the one that the seed gives`);
    let mustKeep = number % 50 === 0;
    if (line?.status === "void") {
      tally.void++;
      mustKeep = true;
      const reason = isText(line.reason) && line.reason !== "" ? line.reason : (fault(`run ${number} is void with no reason`), "no reason");
      // Ids and names differ in every run.
      const kind = reason.replace(/\b[a-z]{3}_\w+/g, "ID").replace(/\brandom-[\w-]+/g, "RUN");
      voids.set(kind, [...voids.get(kind) ?? [], number]);
    } else if (line?.status !== "played") fault(`run ${number} has the unknown status ${JSON.stringify((line as { status?: unknown } | null)?.status)}`);
    if (line?.helper !== undefined) helpers++;
    const shape = shapeOf(wanted), checks = Array.isArray(line?.checks) ? line.checks : [], isVoid = line?.status === "void";
    if (!Array.isArray(line?.checks)) fault(`run ${number} has no list of checks`);
    if (line?.status === "void" && line.judged !== undefined && line.judged !== checks.length) fault(`run ${number} says that ${JSON.stringify(line.judged)} of its checks were judged, and has ${checks.length}`);
    if (!isVoid && checks.length !== shape.checks) fault(`run ${number} has ${many(checks.length, "check")} and should have ${shape.checks}`);
    for (const [nth, check] of checks.entries()) {
      const name = part === "long" ? `check ${nth + 1} of run ${number}` : `run ${number}`, broken = misshapen(check);
      if (broken !== undefined) fault(`${name}: ${broken}`);
      let judged: Judged;
      try { judged = judge(check); } catch { continue; }
      if (judged === "wrong") {
        mustKeep = true;
        if (wrongs.at(-1) !== number) wrongs.push(number);
      }
      if (broken !== undefined) {
        // Nothing but a wrong count is taken from it, and that must not be hidden.
        if (judged === "wrong") tally.wrong++;
        continue;
      }
      if (check.where.length !== shape.points) fault(`${name}: its places are not those of its points`);
      if ((check.verdict === "VERIFIED") !== (check.kinds.length === 0)) fault(`${name}: it is ${check.verdict} with ${check.kinds.length === 0 ? "no problem" : `the problems ${check.kinds.join(", ")}`}`);
      if (isVoid && judged !== "wrong") {
        // It may have failed because of what it found, so only what is wrong counts.
        beside[judged]++;
        continue;
      }
      checked++;
      tally[judged]++;
      (wanted.action === "sleep" ? slept : forked)[judged]++;
      if (wanted.action !== "sleep") for (const place of new Set(check.where)) { const its = at.get(place); if (its) its[judged]++; }
      if (check.simple.last === null) lastUnknown++;
      else if (check.simple.last !== check.receipts.length) lastWrong++;
      if (check.simple.spans === null) spansUnknown++;
      else if (check.simple.spans !== check.receipts.length) spansWrong++;
      if (isRefused(check)) refused++;
      if (isPartly(check)) partly++;
      if (judged !== "unverified") continue;
      if (check.count === check.receipts.length) allTheSame++;
      for (const kind of check.kinds) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      const isDuring = check.where.some((place) => place === "open" || place === "settle" || place === "claim");
      if (wanted.fault === null && wanted.bad === null && !isDuring && unexplained.at(-1) !== number) unexplained.push(number);
    }

    const own = join(folder, "raw", String(number));
    if (mustKeep && !existsSync(own)) fault(`the recording of run ${number} has to be in raw, and isn't there`);
    else if (raw !== undefined && !existsSync(own) && !existsSync(join(raw, part, String(number)))) fault(`the recording of run ${number} is neither in raw nor in ${raw}`);
    for (const recording of [own, ...(raw === undefined ? [] : [join(raw, part, String(number))])]) {
      if (!existsSync(recording)) continue;
      compared++;
      const isLong = part === "long", pairs = Array.from({ length: shape.checks }, (_, nth) => (isLong ? `-${nth + 1}` : "")).filter((end) => existsSync(join(recording, `report${end}.json`)) && existsSync(join(recording, `receipts${end}.jsonl`))).length;
      if (pairs > checks.length) fault(`${recording} has ${many(pairs, "comparison")}, and the line has ${many(checks.length, "check")}`);
      if (isVoid && existsSync(join(recording, "void.json"))) {
        let judged: unknown;
        try { judged = json(join(recording, "void.json"))?.judged; } catch { fault(`${join(recording, "void.json")} can't be read`); }
        if (judged !== undefined && judged !== checks.length) fault(`${join(recording, "void.json")} says that ${JSON.stringify(judged)} of its checks were judged, and the line has ${checks.length}`);
      }
      for (const [nth, check] of checks.entries()) {
        for (const [what, file] of [["report", part === "long" ? `report-${nth + 1}.json` : "report.json"], ["receipts", part === "long" ? `receipts-${nth + 1}.jsonl` : "receipts.jsonl"]] as const) {
          let hash: string | undefined;
          try { hash = createHash("sha256").update(readFileSync(join(recording, file))).digest("hex"); } catch {}
          if (hash === undefined) fault(`${join(recording, file)} is not there`);
          else if (hash !== check?.sha256?.[what]) fault(`${join(recording, file)} is not what was recorded: its SHA-256 is another one`);
        }
      }
    }
  };
  for (const [index, line] of lines.entries()) {
    // One line that can't be read must not keep the others from being counted.
    try { count(line, index + 1); } catch { fault(`line ${index + 1} can't be read`); }
  }

  const counts = ({ right, wrong, unverified }: Record<Judged, number>): string => `${right} VERIFIED and right, ${wrong} wrong, ${unverified} UNVERIFIED`;
  const text = [
    `${part}: ${many(lines.length, "run")}${part === "long" ? ` with ${checked} checks, one after each rollback` : ""}: ${counts(tally)}, ${tally.void} void`,
    ...(part === "long" ? [] : [`  with a fork or a rollback: ${counts(forked)}. Where the point fell:`]),
    ...places.map((place) => { const its = at.get(place)!; return `  ${place} (${said[place]}): ${its.right + its.wrong + its.unverified === 0 ? "none" : counts(its)}`; }),
  ];
  const unknown = at.get(null)!;
  if (unknown.right + unknown.wrong + unknown.unverified > 0) text.push(`  not known: ${counts(unknown)}`);
  if (part !== "long") text.push(`  sleep, which is neither a fork nor a rollback: ${counts(slept)}`);
  if (part !== "long" && lines.some((line) => Array.isArray(line?.plan?.point))) text.push("  A run with two points counts in both of its places.");
  if (end && end.by !== "runs") text.push(`  ${end.played} of the ${plan?.runs} planned runs were played, and it ended ${({ time: "at its time", asked: "when it was asked to", broken: "when its command died" } as Record<string, string>)[end.by] ?? "for no known reason"}`);
  if (refused > 0) text.push(`  list refused: ${refused} of these VERIFIED checks have no list of undone calls`);
  if (partly > 0) text.push(`  memory not known: in ${partly} VERIFIED checks a machine never told what it remembers, so the undone list is compared only in part`);
  if (helpers > 0) text.push(`  helper failed: in ${many(helpers, "run")} Forkex's own helper failed, and what there was is counted`);
  if (beside.right + beside.unverified > 0) text.push(`  in the void runs, and not counted above: ${beside.right} checks VERIFIED and right, ${beside.unverified} UNVERIFIED`);
  if (wrongs.length > 0) text.push(`  wrong: number ${listed(wrongs)}`);
  if (tally.unverified > 0) {
    text.push(`  UNVERIFIED because of: ${[...kinds].sort((one, other) => other[1] - one[1]).map(([kind, count]) => `${kind} ${count}`).join(", ")}`);
    text.push(`  UNVERIFIED with a count that was right all the same: ${allTheSame} of ${tally.unverified}`, `  UNVERIFIED with nothing made to fail and no point during a call: number ${listed(unexplained)}`);
  }
  for (const [reason, numbers] of voids) text.push(`  void ${numbers.length}, number ${listed(numbers)}: ${reason}`);
  text.push(`  Two simple counts beside it, over ${many(checked, "check")}: what the last machine remembers was wrong ${lastWrong} times${lastUnknown === 0 ? "" : ` and not known ${lastUnknown} times`}, the spans of the raw trace ${spansWrong} times${spansUnknown === 0 ? "" : ` and not known ${spansUnknown} times`}`);
  text.push(`  ${many(compared, "recording")} compared with the SHA-256 in the lines`);
  return { text, wrong: tally.wrong, faults };
}

export function recount(folder: string, { raw }: { raw?: string } = {}): { text: string; wrong: number; faults: string[] } {
  const there = parts.filter((part) => existsSync(join(folder, part)));
  if (there.length === 0) return { text: `${folder} has no part of a campaign`, wrong: 0, faults: [`${folder} has none of the folders ${parts.join(", ")}`] };
  const results = there.map((part) => countPart(join(folder, part), part, raw));
  return { text: results.map(({ text }) => text.join("\n")).join("\n\n"), wrong: results.reduce((sum, { wrong }) => sum + wrong, 0), faults: results.flatMap(({ faults }) => faults) };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { raw: { type: "string" }, brief: { type: "boolean" } } }), [folder, ...more] = positionals;
  if (folder === undefined || more.length > 0) {
    console.error("usage: node scripts/recount.ts CAMPAIGN-FOLDER [--raw FOLDER] [--brief]");
    process.exit(2);
  }
  const { text, wrong, faults } = recount(folder, values.raw === undefined ? {} : { raw: values.raw });
  const isWhole = wrong === 0 && faults.length === 0;
  if (!values.brief || !isWhole) console.log(`${text}\n`);
  if (faults.length > 0) console.log(`${many(faults.length, "fault")} in the files:\n${faults.map((fault) => `  ${fault}`).join("\n")}\n`);
  console.log(isWhole ? `${values.brief ? `${folder}: every` : "Every"} VERIFIED count matches the receipts, and no number is missing.` : `FAILED: ${wrong} wrong, ${many(faults.length, "fault")}`);
  if (!isWhole) process.exitCode = 1;
}
