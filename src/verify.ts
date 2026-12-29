// Checks a recorded run against the provider's receipts, offline.
// Forkline's side is worked out first, from its own evidence alone. The receipts are read last.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { repair, toOtlp, type Lineage } from "./core/repair.ts";
import type { Delivery, OtlpSpan } from "./core/otlp.ts";
import type { Report } from "./core/ledger.ts";

const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const responseId = (span: OtlpSpan): string | undefined =>
  span.attributes?.find(({ key }) => key === "gen_ai.response.id")?.value["stringValue"] as string | undefined;
/** A model call, by its name or by its answer. */
const isCall = (span: OtlpSpan): boolean => span.name === "chat" || responseId(span) !== undefined;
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
  /** `answers` is the distinct answer ids delivered: what counting them, without Forkline, would give. */
  delivered: number; ids: number; answers: number; repaired: number; ledger: number | null; ledgerVerdict: string | null; receipts: number;
  /** Whether the answer ids match the receipts one by one, not only in number. */
  repairMatches: boolean; ledgerMatches: boolean | null;
  /** Repaired calls without an answer id, those whose answer no receipt has, and receipts no repaired call answers to. */
  unanswered: number; invented: number; missing: number;
  /** Machines that recorded a lost export. */
  lost: number;
  /** Whether every operation is ok, every epoch closed and no problem listed. */
  ledgerSettled: boolean | null;
  /** Whether traces.json is what repairing the deliveries gives. */
  tracesMatch: boolean;
  problems: string[];
}

export function verify(directory: string): Checked {
  const manifest = json<{ run: string; agent: string; checkpoint: string; flush: boolean; machines: { id: string; from: string | null; done?: { lost?: string } }[] }>(join(directory, "manifest.json"));
  const deliveries = json<Delivery[]>(join(directory, "deliveries.json"));
  const report = existsSync(join(directory, "ledger.json")) ? json<Report>(join(directory, "ledger.json")) : null;
  const parents = new Set(manifest.machines.map(({ from }) => from).filter(Boolean));
  // Nobody declares a stock run's machines to the service, so it repaired those without a lineage.
  const lineage: Lineage = new Map(manifest.agent === "stock" ? [] : manifest.machines.flatMap(({ id, from }) => (from ? [[id, from] as const] : [])));

  const raw = deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter(isCall);
  const repaired = repair(deliveries, lineage);
  const tracesMatch = isDeepStrictEqual(json(join(directory, "traces.json")), toOtlp(repaired));
  const calls = repaired.spans.map(({ span }) => span).filter(isCall);
  const answers = calls.flatMap((span) => responseId(span) ?? []);

  const receipts = readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { id: string }).id);
  const unanswered = calls.length - answers.length, invented = beyond(answers, receipts).length, missing = beyond(receipts, answers).length;
  return {
    run: manifest.run, agent: manifest.agent, checkpoint: manifest.checkpoint, machines: manifest.machines.length, flush: manifest.flush, nested: parents.size > 1,
    delivered: raw.length, ids: new Set(raw.map((span) => `${span.traceId}/${span.spanId}`)).size, answers: new Set(raw.flatMap((span) => responseId(span) ?? [])).size, repaired: calls.length,
    ledger: report?.count ?? null, ledgerVerdict: report?.verdict ?? null, receipts: receipts.length,
    repairMatches: unanswered + invented + missing === 0,
    ledgerMatches: report ? report.count === report.operations.length && report.count === receipts.length && beyond(report.operations.map(({ response }) => response), receipts).length === 0 : null,
    unanswered, invented, missing, lost: manifest.machines.filter(({ done }) => done?.lost).length,
    ledgerSettled: report ? report.problems.length === 0 && report.operations.every(({ outcome }) => outcome === "ok") && report.epochs.every(({ closed }) => closed) : null,
    tracesMatch,
    problems: [
      ...manifest.machines.flatMap(({ id, done }) => (done?.lost ? [`export lost in ${id}: ${done.lost}`] : [])),
      ...(report?.problems.map(({ kind, detail }) => `${kind}: ${detail}`) ?? []),
    ],
  };
}

const capture = (r: Checked): string => `${r.checkpoint}${r.flush ? " + flush" : r.nested ? ", fork of a fork" : ""}`;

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
  if (r.receipts === 0) return "there are no receipts";
  if (!r.tracesMatch) return "traces.json is not what repairing the deliveries gives";
  const forkedInFlight = r.checkpoint === "inflight" && r.machines > 1;
  if (r.agent === "forkline") {
    if (!r.ledgerMatches) return "the ledger and the receipts disagree";
    const want = forkedInFlight ? "UNVERIFIED" : "VERIFIED";
    if (r.ledgerVerdict !== want) return `the verdict is ${r.ledgerVerdict}, and ${want} was due`;
    if (want === "VERIFIED" && !r.ledgerSettled) return "the verdict is VERIFIED, and the ledger lists a problem, a failed operation or an open epoch";
  }
  if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
  // Every fork of a call in flight ends its own copy of the span, and only one of them has the answer.
  if (r.unanswered > 0 && !forkedInFlight) return `${r.unanswered} repaired span(s) have no answer`;
  // After a flush, the stock exporter loses a fork's one unsent call to a dead connection, and says so.
  const excused = r.agent === "stock" && r.flush ? r.lost : 0;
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
