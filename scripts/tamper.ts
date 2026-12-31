// The negative control: breaks copies of recorded runs in ways a wrong ledger, repair or provider would, and passes only if the check notices each.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verify, wrong } from "../src/verify.ts";
import type { Report } from "../src/core/ledger.ts";
import { undoneAnswers, type Undone } from "../src/core/memory.ts";
import { markUndone, repair, toOtlp } from "../src/core/repair.ts";
import type { Delivery, OtlpTraces } from "../src/core/otlp.ts";
import type { Recording, Stage } from "../src/live/replay.ts";
import { seal } from "../src/live/seal.ts";

interface Manifest { run: string; agent: string; rollback?: string; workers?: unknown; cut?: { namedMs: number }; machines: { id: string; from: string | null; replaces?: string | null; last?: unknown; done?: { answers?: string[] } }[] }
/** `undone` is null, and nothing of a rollback is broken, in a run without one. */
interface Run { ledger: Report | null; receipts: string[]; traces: string; deliveries: Delivery[]; manifest: Manifest; undone: { undone: Undone; memory: unknown } | null; /** Only of a run over several workers. */ entries: Recording | null; dark: Stage | null }

const base = process.argv[2] ?? "runs/live";
const work = mkdtempSync(join(tmpdir(), "forkex-tamper-"));
/** Gives a run to another agent, in its name as well. */
const relabel = (manifest: Manifest, names: Record<string, string>): void => {
  const agent = names[manifest.agent]!;
  Object.assign(manifest, { agent, run: manifest.run.replace(manifest.agent, agent) });
};
/** Each changes a run in place, and leaves alone a run it has no way to break. */
const breaks: Record<string, (run: Run) => void> = {
  "a fork's work counted as its source's": ({ ledger }) => { if (ledger) { ledger.operations = ledger.operations.filter(({ machine }) => machine === ledger.operations[0]!.machine); ledger.count = ledger.operations.length; } },
  "one operation lost and another counted twice, with the total unchanged": ({ ledger }) => { if (ledger) ledger.operations[0]!.response = ledger.operations.at(-1)!.response; },
  "one operation too many": ({ ledger }) => { if (ledger) ledger.count = ledger.operations.push({ ...ledger.operations[0]!, response: "msg_invented" }); },
  "one operation listed twice, with the count unchanged": ({ ledger }) => { ledger?.operations.push({ ...ledger.operations[0]! }); },
  "a failed operation under VERIFIED": ({ ledger }) => { if (ledger?.verdict === "VERIFIED") ledger.operations[0]!.outcome = "error"; },
  "no receipts": (run) => { run.receipts = []; },
  "one answered receipt removed": (run) => {
    const attributes = (JSON.parse(run.traces) as OtlpTraces).resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans.flatMap((span) => span.attributes ?? [])));
    const answered = run.receipts.findIndex((line) => attributes.some(({ key, value }) => key === "gen_ai.response.id" && value["stringValue"] === (JSON.parse(line) as { id: string }).id));
    run.receipts = run.receipts.filter((_, index) => index !== answered);
  },
  "no repaired traces": (run) => { run.traces = JSON.stringify({ resourceSpans: [] }); },
  "the agent called by the name of the one with or without Forkex": ({ manifest }) => relabel(manifest, { stock: "forkex", forkex: "stock", openai: "openai-forkex", "openai-forkex": "openai" }),
  "the agent called by the name of the one whose spans somebody else writes": ({ manifest }) => relabel(manifest, { stock: "openai", openai: "stock", forkex: "openai-forkex", "openai-forkex": "forkex" }),
};

/** Tried only where a run with a rollback was recorded. */
const rollbackBreaks: typeof breaks = {
  "an undone mark removed": (run) => {
    const traces = JSON.parse(run.traces) as OtlpTraces;
    for (const span of traces.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))) {
      const at = span.attributes?.findIndex(({ key }) => key === "forkex.undone") ?? -1;
      if (at < 0) continue;
      span.attributes!.splice(at, 1);
      run.traces = JSON.stringify(traces);
      return;
    }
  },
  "a call taken out of the list of undone ones": ({ undone }) => { if (undone?.undone.sure) undone.undone.undone.pop(); },
  "an answer added to a machine's own memory": ({ undone, manifest }) => { if (undone) manifest.machines.at(-1)?.done?.answers?.push("msg_invented"); },
  "the last delivery of the replacement given to the machine it replaced": (run) => {
    const one = run.manifest.machines.at(-1), theirs = run.deliveries.findLast(({ machine }) => machine === one?.id);
    if (!one?.replaces || !theirs || !run.ledger) return;
    theirs.machine = one.replaces;
    // Made again, or the traces alone would give it away.
    const lineage = new Map(run.manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])));
    run.traces = JSON.stringify(toOtlp(markUndone(repair(run.deliveries, lineage), undoneAnswers(run.ledger))));
  },
  "the killed machine's last state removed": ({ manifest }) => { for (const machine of manifest.machines) delete machine.last; },
  "the case removed from the manifest": ({ manifest }) => { delete manifest.rollback; },
};

/** The entries of settlements, each with what was told in it. */
const settlements = ({ entries }: Run) => entries?.entries.flatMap((entry) => (entry.path.endsWith("/settle") ? [{ entry, told: JSON.parse(entry.body) as { response: string | null } }] : [])) ?? [];
/** Tried only where a run over several workers was recorded. */
const workerBreaks: typeof breaks = {
  "one entry of a worker's journal removed": ({ entries }) => { entries?.entries.splice(entries.entries.length >> 1, 1); },
  "the last entry of a worker's journal removed": ({ entries }) => { entries?.entries.pop(); },
  "one entry changed: another answer": (run) => { for (const { entry, told } of settlements(run).slice(0, 1)) entry.body = JSON.stringify({ ...told, response: "msg_invented" }); },
  "one entry changed: another machine": ({ entries, manifest }) => {
    const [first] = entries?.entries ?? [], other = manifest.machines.find(({ id }) => id !== first?.machine);
    if (first && other) first.machine = other.id;
  },
  "one entry given to another worker's journal": ({ entries }) => {
    const [first] = entries?.entries ?? [], other = entries?.journals.find(({ journal }) => journal !== first?.journal);
    if (first && other) Object.assign(first, { journal: other.journal, n: other.through + 1 });
  },
  "two workers called by each other's name": ({ entries }) => {
    const [one, other] = entries?.journals ?? [];
    if (one && other) [one.worker, other.worker] = [other.worker, one.worker];
  },
  "a second entry with the number of the first": ({ entries }) => { const [first] = entries?.entries ?? []; if (first) entries!.entries.unshift({ ...first, at: first.at + 1 }); },
  "the same entry twice": ({ entries }) => { const [first] = entries?.entries ?? []; if (first) entries!.entries.push({ ...first }); },
  "a declared machine taken out": ({ entries }) => { const last = entries?.declared.findLast((one) => "expect" in one); if (last && "expect" in last) last.expect.pop(); },
  "the case of the workers removed from the manifest": ({ manifest }) => { delete manifest.workers; },
  "the dark worker called VERIFIED": ({ dark }) => { if (dark) dark.report.verdict = "VERIFIED"; },
  "the dark worker not named": ({ dark }) => { if (dark) dark.report.problems = dark.report.problems.filter(({ kind }) => kind !== "absent" && kind !== "unheard"); },
  "the dark worker named too late": ({ manifest }) => { if (manifest.cut) manifest.cut.namedMs = 60_000; },
};

/**
 * One field of the first entry of each kind changed. The report can come out the same from it, so these are found by the SHA-256
 * in the manifest, which is left as it is. For all other breaks the manifest is made to fit, and what the files say must show them.
 */
const fieldBreaks = (runs: readonly Run[]): typeof breaks => {
  const fields = new Map<string, Set<string>>(), kindOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
  for (const { entries } of runs) for (const { path, body } of entries?.entries ?? []) for (const field of Object.keys(JSON.parse(body))) fields.set(kindOf(path), (fields.get(kindOf(path)) ?? new Set()).add(field));
  return Object.fromEntries([...fields].flatMap(([kind, its]) => [...its].map((field) => [`an entry of ${kind} with another ${field}`, ({ entries }: Run) => {
    const one = entries?.entries.find(({ path, body }) => kindOf(path) === kind && field in JSON.parse(body));
    if (one) one.body = JSON.stringify({ ...JSON.parse(one.body), [field]: "changed" });
  }])));
};

/** What is wrong with a recorded run. One that cannot be read is wrong too. */
function fault(directory: string): string | undefined {
  try {
    return wrong(verify(directory));
  } catch (error) {
    return String(error);
  }
}
function read(directory: string): Run {
  const file = (name: string): string => readFileSync(join(directory, name), "utf8");
  const manifest = JSON.parse(file("manifest.json")) as Manifest;
  return {
    ledger: existsSync(join(directory, "ledger.json")) ? JSON.parse(file("ledger.json")) as Report : null,
    receipts: file("receipts.jsonl").split("\n").filter(Boolean), traces: file("traces.json"), deliveries: JSON.parse(file("deliveries.json")) as Delivery[], manifest,
    undone: manifest.rollback !== undefined ? JSON.parse(file("undone.json")) as Run["undone"] : null,
    entries: existsSync(join(directory, "entries.json")) ? JSON.parse(file("entries.json")) as Recording : null,
    dark: existsSync(join(directory, "dark.json")) ? JSON.parse(file("dark.json")) as Stage : null,
  };
}

let missed = 0, tried = 0;
try {
  // Only a run that is right can show that it was the break that was noticed.
  const right = readdirSync(base).sort().filter((name) => fault(join(base, name)) === undefined);
  const single = fieldBreaks(right.map((name) => read(join(base, name))));
  for (const [what, breaking] of Object.entries({ ...breaks, ...(right.some((name) => read(join(base, name)).undone) ? rollbackBreaks : {}), ...(right.some((name) => read(join(base, name)).entries) ? workerBreaks : {}), ...single })) {
    const noticed: string[] = [], unnoticed: string[] = [];
    for (const name of right) {
      const run = read(join(base, name)), before = JSON.stringify(run);
      breaking(run);
      if (JSON.stringify(run) === before) continue;
      const copy = join(work, `${tried++}`);
      cpSync(join(base, name), copy, { recursive: true });
      if (run.ledger) writeFileSync(join(copy, "ledger.json"), JSON.stringify(run.ledger));
      writeFileSync(join(copy, "receipts.jsonl"), run.receipts.map((line) => `${line}\n`).join(""));
      writeFileSync(join(copy, "traces.json"), run.traces);
      writeFileSync(join(copy, "deliveries.json"), JSON.stringify(run.deliveries));
      writeFileSync(join(copy, "manifest.json"), JSON.stringify(run.manifest));
      if (run.entries) writeFileSync(join(copy, "entries.json"), JSON.stringify(run.entries));
      if (run.dark) writeFileSync(join(copy, "dark.json"), JSON.stringify(run.dark));
      if (run.undone) writeFileSync(join(copy, "undone.json"), JSON.stringify(run.undone));
      if (run.entries && !Object.hasOwn(single, what)) seal(copy);
      (fault(copy) === undefined ? unnoticed : noticed).push(name);
    }
    missed += unnoticed.length;
    if (noticed.length > 0) console.log(`- noticed: ${what} (${noticed.length} run(s))`);
    if (unnoticed.length > 0) console.log(`- MISSED: ${what} (${unnoticed.join(", ")})`);
    if (noticed.length + unnoticed.length === 0) console.log(`- not tried, for want of a run it could break: ${what}`);
  }
} finally {
  rmSync(work, { recursive: true });
}
if (tried === 0) console.error("no run that is right to break");
process.exitCode = tried === 0 || missed > 0 ? 1 : 0;
