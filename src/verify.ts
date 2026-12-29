// Checks a recorded run against the provider's receipts, offline.
// Forkline's side is worked out first, from its own evidence alone. The receipts are read last.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { repair, type Lineage } from "./core/repair.ts";
import type { Delivery, OtlpSpan } from "./core/otlp.ts";
import type { Report } from "./core/ledger.ts";

const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const responseId = (span: OtlpSpan): string | undefined =>
  span.attributes?.find(({ key }) => key === "gen_ai.response.id")?.value["stringValue"] as string | undefined;
const sameSet = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const left = new Set(a), right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
};

export interface Checked {
  run: string; agent: string; checkpoint: string; machines: number; flush: boolean; nested: boolean;
  delivered: number; ids: number; repaired: number; ledger: number | null; ledgerVerdict: string | null; receipts: number;
  /** Whether the answer ids match the receipts one by one, not only in number. */
  repairMatches: boolean; ledgerMatches: boolean | null;
  problems: string[];
}

export function verify(directory: string): Checked {
  const manifest = json<{ run: string; agent: string; checkpoint: string; flush: boolean; machines: { id: string; from: string | null; done?: { lost?: string } }[] }>(join(directory, "manifest.json"));
  const deliveries = json<Delivery[]>(join(directory, "deliveries.json"));
  const report = existsSync(join(directory, "ledger.json")) ? json<Report>(join(directory, "ledger.json")) : null;
  const parents = new Set(manifest.machines.map(({ from }) => from).filter(Boolean));
  const lineage: Lineage = new Map(manifest.machines.flatMap(({ id, from }) => (from ? [[id, from] as const] : [])));

  const raw = deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter(({ name }) => name === "chat");
  const chats = repair(deliveries, lineage).spans.filter(({ span }) => span.name === "chat");
  const answered = chats.map(({ span }) => responseId(span));

  const receipts = readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { id: string }).id);
  return {
    run: manifest.run, agent: manifest.agent, checkpoint: manifest.checkpoint, machines: manifest.machines.length, flush: manifest.flush, nested: parents.size > 1,
    delivered: raw.length, ids: new Set(raw.map((span) => `${span.traceId}/${span.spanId}`)).size, repaired: chats.length,
    ledger: report?.count ?? null, ledgerVerdict: report?.verdict ?? null, receipts: receipts.length,
    repairMatches: chats.length === receipts.length && answered.every((id) => id !== undefined) && sameSet(answered as string[], receipts),
    ledgerMatches: report ? report.count === receipts.length && sameSet(report.operations.flatMap(({ response }) => (response ? [response] : [])), receipts) : null,
    problems: [
      ...manifest.machines.flatMap(({ id, done }) => (done?.lost ? [`export lost in ${id}: ${done.lost}`] : [])),
      ...(report?.problems.map(({ kind, detail }) => `${kind}: ${detail}`) ?? []),
    ],
  };
}

export function table(rows: readonly Checked[]): string {
  const yes = (value: boolean | null): string => (value === null ? "" : value ? "match" : "NO MATCH");
  return [
    "| Agent | Capture | Machines | Spans delivered | Distinct ids | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |",
    "|---|---|---:|---:|---:|---:|---:|---:|---|---|---|",
    ...rows.map((r) => `| ${r.agent} | ${r.checkpoint}${r.flush ? " + flush" : r.nested ? ", fork of a fork" : ""} | ${r.machines} | ${r.delivered} | ${r.ids} | ${r.repaired} | ${r.ledger ?? ""} | ${r.receipts} | ${yes(r.repairMatches)} | ${yes(r.ledgerMatches)} | ${r.ledgerVerdict ?? ""} |`),
  ].join("\n");
}

/** What each capture position must show. An UNVERIFIED run is right only where nothing could be known. */
export function wrong(r: Checked): string | undefined {
  if (r.agent === "forkline") {
    if (!r.ledgerMatches) return "the ledger and the receipts disagree";
    const want = r.checkpoint === "inflight" ? "UNVERIFIED" : "VERIFIED";
    if (r.ledgerVerdict !== want) return `the verdict is ${r.ledgerVerdict}, and ${want} was due`;
  }
  // Repair cannot settle a call in flight, and the stock exporter loses spans to dead connections after a flush.
  const excused = r.checkpoint === "inflight" || (r.agent === "stock" && r.flush);
  return r.repairMatches || excused ? undefined : "the repaired spans and the receipts disagree";
}

if (import.meta.main) {
  const base = process.argv[2] ?? "runs/live";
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
  console.log(table(rows));
  for (const row of rows) for (const problem of row.problems) console.log(`\n${row.run}\n  ${problem}`);
  for (const fault of faults) console.error(`\nWRONG ${fault}`);
  console.log(`\n${rows.length} run(s) checked, ${faults.length} wrong`);
  process.exitCode = faults.length > 0 || rows.length === 0 ? 1 : 0;
}
