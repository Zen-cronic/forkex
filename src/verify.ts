// Checks a recorded run against the provider's receipts, offline.
// ForkTallie's side is worked out first, from its own evidence alone. The receipts are read last.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { undoneAnswers } from "./core/memory.ts";
import { markUndone, repair, toOtlp, type Lineage } from "./core/repair.ts";
import type { Delivery, OtlpSpan } from "./core/otlp.ts";
import type { Report } from "./core/ledger.ts";

const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const responseIds = (span: OtlpSpan): string[] =>
  (span.attributes ?? []).flatMap(({ key, value }) => (key === "gen_ai.response.id" && typeof value["stringValue"] === "string" ? [value["stringValue"]] : []));
/** Whether each is an id of its own. A receipt written only in part has none. */
const distinct = (ids: readonly unknown[]): boolean => ids.every((id) => typeof id === "string" && id !== "") && new Set(ids).size === ids.length;
/** A model call, by its name or by its answer. */
const isCall = (span: OtlpSpan): boolean => span.name === "chat" || responseIds(span).length > 0;
/** What `a` has beyond `b`. Each item of `b` stands for one of `a`, so a duplicate is left over. */
function beyond(a: readonly (string | null)[], b: readonly (string | null)[]): (string | null)[] {
  const rest = [...b];
  return a.filter((item) => {
    const at = rest.indexOf(item);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
}

export interface Checked {
  run: string; agent: string; checkpoint: string; machines: number; flush: boolean; nested: boolean;
  /** What was killed under way, if anything was. */
  kill: string | null;
  /** Whether the machines that never said they were done are the ones the kill took: the last fork, or none. */
  killTook: boolean;
  /** Receipts, and operations of machines that lived on, which the kill does not explain. */
  unexplained: number;
  /** Machines that did not live to say they were done. */
  died: number;
  /** Whether the one call made before the capture has a receipt, a repaired span and an operation, each with its answer. */
  plan: boolean;
  /** Answers in the ledger that no receipt has. */
  ledgerInvented: number;
  /** `answers` is the distinct answer ids delivered: what counting them, without ForkTallie, would give. */
  delivered: number; ids: number; answers: number; repaired: number; ledger: number | null; ledgerVerdict: string | null; receipts: number;
  /** Whether the answer ids match the receipts one by one, not only in number. */
  repairMatches: boolean; ledgerMatches: boolean | null;
  /** Repaired calls without an answer id, those whose answer no receipt has, and receipts no repaired call answers to. */
  unanswered: number; /** Calls with more than one answer. */ crowded: number; invented: number; missing: number;
  /** Machines that recorded a lost export. */
  lost: number;
  /** Whether every operation is ok, every epoch closed and no problem listed. */
  ledgerSettled: boolean | null;
  /** How many problems the ledger lists. */
  ledgerProblems: number;
  /** Whether every receipt is whole and has an id no other has. */
  receiptsWhole: boolean;
  /** Whether traces.json is what repairing the deliveries gives, with the calls marked that the report shows to be undone. */
  tracesMatch: boolean;
  problems: string[];
}

export function verify(directory: string): Checked {
  const manifest = json<{ run: string; agent: string; checkpoint: string; flush: boolean; kill?: { what: unknown; after: unknown } | null; machines: { id: string; from: string | null; done?: { lost?: string } }[] }>(join(directory, "manifest.json"));
  const deliveries = json<Delivery[]>(join(directory, "deliveries.json"));
  const report = existsSync(join(directory, "ledger.json")) ? json<Report>(join(directory, "ledger.json")) : null;
  const parents = new Set(manifest.machines.map(({ from }) => from).filter(Boolean));
  // Nobody declares a stock run's machines to the service, so it repaired those without a lineage.
  const lineage: Lineage = new Map(manifest.agent === "stock" ? [] : manifest.machines.flatMap(({ id, from }) => (from ? [[id, from] as const] : [])));

  const raw = deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter(isCall);
  const repaired = repair(deliveries, lineage);
  const marked = markUndone(repaired, report ? undoneAnswers(report) : new Set());
  const tracesMatch = isDeepStrictEqual(json(join(directory, "traces.json")), toOtlp(marked));
  const calls = repaired.spans.map(({ span }) => span).filter(isCall);
  const answers = calls.flatMap(responseIds);

  const served = readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; asked?: { task?: unknown } });
  const receipts = served.map(({ id }) => id), plans = served.filter(({ asked }) => asked?.task === "plan");
  const crowded = calls.filter((span) => responseIds(span).length > 1).length;
  const unanswered = calls.filter((span) => responseIds(span).length === 0).length, invented = beyond(answers, receipts).length, missing = beyond(receipts, answers).length;
  const kill = manifest.kill, isKill = (kill?.what === "fork" || kill?.what === "service") && Number.isInteger(kill.after) && (kill.after as number) >= 0;
  const died = manifest.machines.filter(({ done }) => typeof done !== "object" || done === null), last = manifest.machines.at(-1);
  // A fork that was killed leaves one call unaccounted for: its own. The machines that lived on account for all the others.
  const machineOf = new Map(report?.epochs.map(({ id, machine }) => [id, machine]));
  const lived = report?.operations.filter(({ epoch, machine }) => machineOf.get(epoch) !== machine || machine !== last?.id) ?? [];
  const settled = lived.flatMap(({ epoch, machine, outcome, response }) => (machineOf.get(epoch) === machine && outcome === "ok" && answers.includes(response ?? "") ? [response] : []));
  // A service that was killed loses the export of a machine that says so and that nothing came from: one call each.
  const silent = new Set(manifest.machines.filter(({ id, done }) => typeof done?.lost === "string" && done.lost !== "" && !deliveries.some(({ machine }) => machine === id)).map(({ id }) => id));
  const lost = beyond(receipts, answers).map((id) => report?.operations.find(({ response }) => response === id));
  const known = lost.filter((operation) => operation !== undefined);
  const strays = known.filter(({ epoch, machine }) => machineOf.get(epoch) !== machine || !silent.delete(machine)).length;
  const unexplained = kill?.what === "fork" ? lived.length - settled.length + Math.max(0, beyond(receipts, settled).length - 1) : strays + Math.max(0, lost.length - known.length - silent.size);
  return {
    run: manifest.run, agent: manifest.agent, checkpoint: manifest.checkpoint, machines: manifest.machines.length, flush: manifest.flush, nested: parents.size > 1,
    kill: kill === undefined ? null : isKill ? `${kill.what} killed at ${kill.after} ms` : "a kill that is not one",
    killTook: kill?.what === "fork" ? died.length === 1 && died[0] === last && Boolean(last?.from) : died.length === 0,
    unexplained,
    plan: plans.length === 1 && plans.every(({ id }) => answers.includes(id) && report?.operations.some(({ outcome, response }) => outcome === "ok" && response === id)),
    died: died.length,
    ledgerInvented: beyond(report?.operations.flatMap(({ response }) => response ?? []) ?? [], receipts).length,
    delivered: raw.length, ids: new Set(raw.map((span) => `${span.traceId}/${span.spanId}`)).size, answers: new Set(raw.flatMap(responseIds)).size, repaired: calls.length,
    ledger: report?.count ?? null, ledgerVerdict: report?.verdict ?? null, receipts: receipts.length,
    repairMatches: unanswered + crowded + invented + missing === 0 && distinct(receipts),
    ledgerMatches: report ? report.count === report.operations.length && report.count === receipts.length && distinct(report.operations.map(({ response }) => response)) && beyond(report.operations.map(({ response }) => response), receipts).length === 0 : null,
    unanswered, crowded, invented, missing, lost: manifest.machines.filter(({ done }) => done?.lost).length,
    ledgerSettled: report ? report.problems.length === 0 && report.operations.every(({ outcome }) => outcome === "ok") && report.epochs.every(({ closed }) => closed === 1) : null,
    ledgerProblems: report?.problems.length ?? 0,
    receiptsWhole: distinct(receipts),
    tracesMatch,
    problems: [
      ...manifest.machines.flatMap(({ id, done }) => (done?.lost ? [`export lost in ${id}: ${done.lost}`] : [])),
      ...(report?.problems.map(({ kind, detail }) => `${kind}: ${detail}`) ?? []),
    ],
  };
}

const capture = (r: Checked): string => `${r.checkpoint}${r.flush ? " + flush" : r.nested ? ", fork of a fork" : ""}${r.kill ? `, ${r.kill}` : ""}`;

export function table(rows: readonly Checked[]): string {
  const yes = (value: boolean | null): string => (value === null ? "" : value ? "match" : "NO MATCH");
  return [
    "| Agent | Capture | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|",
    ...rows.map((r) => `| ${r.agent} | ${capture(r)} | ${r.machines} | ${r.delivered} | ${r.ids} | ${r.answers} | ${r.repaired} | ${r.ledger ?? ""} | ${r.receipts} | ${yes(r.repairMatches)} | ${yes(r.ledgerMatches)} | ${r.ledgerVerdict ?? ""} |`),
  ].join("\n");
}

/** The table for a terminal: plain columns, and no more than 100 of them. */
export function brief(rows: readonly Checked[]): string {
  const cells = [
    ["Agent", "Capture", "Machines", "Spans", "IDs", "Receipts", "Ledger", "Verdict"],
    ...rows.map((r) => [r.agent, capture(r), r.machines, r.delivered, r.ids, r.receipts, r.ledger ?? "", r.ledgerVerdict ?? ""].map(String)),
  ];
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  const isNumber = (column: number): boolean => column >= 2 && column <= 6;
  return cells.map((row) => row.map((cell, column) => (isNumber(column) ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join("  ").trimEnd()).join("\n");
}

/** What each capture position must show. An UNVERIFIED run is right only where nothing could be known. */
export function wrong(r: Checked): string | undefined {
  if (r.agent !== "stock" && r.agent !== "forktallie") return `there is no agent called ${r.agent}`;
  if (r.receipts === 0) return "there are no receipts";
  if (!r.receiptsWhole) return "a receipt has no id, or two have the same";
  if (r.crowded > 0) return `${r.crowded} repaired span(s) carry more than one answer`;
  if (r.repaired === 0) return "there are no repaired calls";
  if (!r.tracesMatch) return "traces.json is not what repairing the deliveries and marking the undone calls gives";
  const forkedInFlight = r.checkpoint === "inflight" && r.machines > 1;
  if (r.kill !== null) {
    if (!/^(fork|service) killed at \d+ ms$/.test(r.kill)) return "the record of the kill is not one";
    // Which calls the ledger can vouch for after a kill cannot be foretold. Which spans may be missing can.
    if (r.checkpoint !== "between") return "only a capture between the calls has runs with a kill";
    if (!r.killTook) return `${r.died} machine(s) never said they were done, and the kill does not account for that`;
    if (r.ledgerInvented > 0) return `${r.ledgerInvented} answer(s) in the ledger have no receipt`;
    if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
    if (r.unanswered > 0) return `${r.unanswered} repaired span(s) have no answer`;
    if (r.unexplained > 0) return `the kill does not explain ${r.unexplained} call(s) without a repaired span or an answer in the ledger`;
    if (r.ledgerVerdict !== "VERIFIED" && r.ledgerVerdict !== "UNVERIFIED") return "there is no verdict";
    // It was over before anything was killed.
    if (!r.plan) return "the call before the capture must have one receipt, and its answer in a repaired span and in the ledger";
    if (r.ledgerVerdict === "VERIFIED") return r.ledgerMatches && r.ledgerSettled ? undefined : "the verdict is VERIFIED, and the run does not bear it out";
    return r.ledgerProblems > 0 ? undefined : "the verdict is UNVERIFIED, and no problem says why";
  }
  if (r.agent === "forktallie") {
    if (!r.ledgerMatches) return "the ledger and the receipts disagree";
    const want = forkedInFlight ? "UNVERIFIED" : "VERIFIED";
    if (r.ledgerVerdict !== want) return `the verdict is ${r.ledgerVerdict}, and ${want} was due`;
    if (want === "VERIFIED" && !r.ledgerSettled) return "the verdict is VERIFIED, and the ledger lists a problem, a failed operation or an open epoch";
  }
  if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
  // Every fork of a call in flight ends its own copy of the span, and only one of them has the answer.
  if (r.unanswered > 0 && !forkedInFlight) return `${r.unanswered} repaired span(s) have no answer`;
  // After a flush, the stock exporter loses a fork's one unsent call to a dead connection, and says so.
  const excused = r.agent === "stock" && r.flush && !forkedInFlight ? r.lost : 0;
  return r.missing > excused ? `${r.missing} receipt(s) have no repaired span, and ${excused} could be excused` : undefined;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { brief: { type: "boolean", default: false } } });
  const base = positionals[0] ?? "runs/live";
  const directories = existsSync(join(base, "manifest.json")) ? [base] : readdirSync(base).sort().map((name) => join(base, name)).filter((path) => existsSync(join(path, "manifest.json")));
  const rows: Checked[] = [];
  const faults: string[] = [];
  for (const directory of directories) {
    try {
      const row = verify(directory);
      rows.push(row);
      const fault = wrong(row);
      if (fault) faults.push(`${row.run}: ${fault}`);
    } catch (error) {
      faults.push(`${directory}: cannot be checked: ${String(error)}`);
    }
  }
  console.log(values.brief ? brief(rows) : table(rows));
  for (const row of rows) for (const problem of row.problems) console.log(`\n${row.run}\n  ${problem}`);
  for (const fault of faults) console.error(`\nWRONG ${fault}`);
  console.log(`\n${rows.length} run(s) checked, ${faults.length} wrong`);
  process.exitCode = faults.length > 0 || rows.length === 0 ? 1 : 0;
}
