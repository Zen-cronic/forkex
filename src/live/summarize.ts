// Naive counts over raw evidence, next to the provider's own receipts.
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface OtlpSpan { traceId: string; spanId: string; name: string }
interface Delivery { machine: string; from: string; otlp: { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] } }

export function lines<T>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

export function summarize(directory: string) {
  const receipts = lines<{ asked: { task: string } }>(join(directory, "receipts.jsonl"));
  const spans = lines<Delivery>(join(directory, "deliveries.jsonl")).flatMap((delivery) =>
    delivery.otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  const count = (task: string) => {
    const of = spans.filter((span) => span.name === task);
    return { deliveries: of.length, ids: new Set(of.map((s) => `${s.traceId}/${s.spanId}`)).size, receipts: receipts.filter((r) => r.asked.task === task).length };
  };
  const plan = count("plan"), review = count("review");
  return {
    plan, review,
    total: { deliveries: plan.deliveries + review.deliveries, ids: plan.ids + review.ids, receipts: receipts.length, usd: receipts.length * 0.1 },
  };
}
