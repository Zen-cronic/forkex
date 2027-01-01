// Sets OpenAI's own list of calls beside Forkex's report again, for each run in a folder, from the recorded files alone.
// It goes through the code of `forkex compare`, and then takes something out of the list, which has to be noticed.
//   node scripts/compare-recorded.ts FOLDER
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compareList, recordsIn, type Compared } from "../src/core/compare-list.ts";
import type { Report } from "../src/core/ledger.ts";
import { memoryOf, undoneIn } from "../src/core/memory.ts";

/** A call as the script that made the run noted it. One that went past Forkex on purpose is `outside`, and has no key. */
interface Noted { what: "wrapped" | "outside"; id: string; key: string | null }
interface Manifest { run: string; provider: string; calls: Noted[] }
interface Page { data: { id: string; metadata: { run: string; forkex?: string } }[]; has_more: boolean }

/** What is not as it must be, and what to say of the run. */
export function check(folder: string): { faults: string[]; lines: string[] } {
  const read = (file: string): string => readFileSync(join(folder, file), "utf8"), json = <T>(file: string): T => JSON.parse(read(file)) as T;
  const faults: string[] = [], must = (is: boolean, what: string): void => void (is || faults.push(what));
  const { run, provider, calls } = json<Manifest>("manifest.json"), report = json<Report>("report.json"), text = read("provider-list.jsonl");
  const wrapped = calls.filter(({ what }) => what === "wrapped"), outside = calls.filter(({ what }) => what === "outside");
  must(provider === "OpenAI" && report.run === run && wrapped.length > 0 && outside.length > 0, "it is no run on OpenAI with calls through Forkex and past it");
  must(report.verdict === "VERIFIED" && report.count === wrapped.length && report.operations.length === wrapped.length, `the report is not VERIFIED with ${wrapped.length} calls`);
  const undone = undoneIn(report), remembered = json<Record<string, { machine: string }>>("memory.json");
  must(undone.sure && isDeepStrictEqual(undone, json("undone.json")), "undone.json is not what the report gives");
  must(Object.keys(remembered).length === report.machines.length && Object.values(remembered).every(({ machine, ...said }) => isDeepStrictEqual(said, memoryOf(report, machine))), "memory.json is not what the report gives");

  const pages = text.trim().split("\n").map((line) => JSON.parse(line) as Page), records = pages.flatMap(({ data }) => data);
  must(records.every(({ metadata, ...rest }) => Object.keys(rest).every((name) => ["id", "created", "model"].includes(name)) && Object.keys(metadata).every((name) => ["run", "forkex"].includes(name))), "the list has more in it than IDs, times, the model and the metadata");
  const named = (one: { id: string; key: string | null }[]): string => JSON.stringify(one.map(({ id, key }) => [id, key]).sort());
  must(named(records.map(({ id, metadata }) => ({ id, key: metadata.forkex ?? null }))) === named(calls), "the list does not have the calls that the run made");

  const compared = (some: readonly Page[]): Compared => {
    const list = recordsIn(some.map((page) => JSON.stringify(page)).join("\n"), run);
    return compareList(report, list.records, list.complete);
  };
  const without = (gone: readonly string[]): Page[] => pages.map(({ data, has_more }) => ({ data: data.filter(({ id }) => !gone.includes(id)), has_more }));
  const other = ({ found }: Compared): string => found.filter(({ kind }) => kind !== "same").map(({ kind, response }) => `${kind} ${response}`).sort().join(", ");
  const rogue = outside.map(({ id }) => id), all = rogue.map((id) => `outside ${id}`).sort().join(", ");
  const whole = compared(pages), agreed = compared(without(rogue)), first = compared(pages.slice(0, 1));
  must(!whole.agrees && whole.complete && other(whole) === all, `with the whole list, only what went past Forkex must be outside, and it says ${other(whole) || "nothing"}`);
  must(agreed.agrees && agreed.records === wrapped.length, `without that, both must have the same calls, and it says ${other(agreed) || "nothing"}`);
  must(pages.length > 1 && !first.agrees && !first.complete, "with the first page only, it must not agree");
  for (const { id } of wrapped) {
    const fewer = compared(without([...rogue, id]));
    must(!fewer.agrees && other(fewer) === `unlisted ${id}`, `without ${id}, that one must be unlisted, and it says ${other(fewer) || "nothing"}`);
  }
  return {
    faults, lines: [
      `${run}: ${report.verdict}, ${report.count} calls, ${undone.sure ? undone.undone.length : "not sure how many"} of them undone. OpenAI's list has ${whole.records}.`,
      `  the whole list: ${whole.found.length - rogue.length} are the same, and ${rogue.length} went past Forkex on purpose, which Forkex doesn't know`,
      "  without that one: both lists have the same calls", "  the first page only: not complete, so no agreement", `  each of the ${wrapped.length} others taken out in turn: named as missing in OpenAI's list`,
    ],
  };
}

const [base, ...more] = process.argv.slice(2);
if (base === undefined || more.length > 0) {
  console.error("usage: node scripts/compare-recorded.ts FOLDER");
  process.exit(2);
}
const runs = readdirSync(base).sort();
let isWrong = runs.length === 0;
for (const run of runs) {
  let said: ReturnType<typeof check>;
  try {
    said = check(join(base, run));
  } catch (error) {
    said = { faults: [`its files can't be read: ${(error as Error).message}`], lines: [] };
  }
  const { faults, lines } = said;
  console.log(faults.length === 0 ? lines.join("\n") : [`${run} is not as it must be:`, ...faults.map((fault) => `  ${fault}`)].join("\n"));
  isWrong ||= faults.length > 0;
}
if (runs.length === 0) console.log(`${base} has no runs`);
process.exitCode = isWrong ? 1 : 0;
