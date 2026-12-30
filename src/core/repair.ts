// Repairs spans from forked machines, with no help from the agent that made them.
//
// A Point copies two kinds of span, and they need opposite treatment:
//   ended before the capture: every machine delivers the same bytes, and one operation happened;
//   open at the capture, or made after it by a copied id generator: the ids match, the content differs,
//   and each machine did its own work.
// So identity is (trace id, span id, content), and the sender decides whose a differing copy is.
import { createHash } from "node:crypto";
import { int, text, yes, type Delivery, type KeyValue, type OtlpSpan, type OtlpTraces } from "./otlp.ts";

export interface RepairedSpan {
  span: OtlpSpan;
  /** The machine this copy belongs to: the highest in the fork tree of those that delivered it. */
  machine: string;
  deliveries: number;
  original: { traceId: string; spanId: string };
  resource: KeyValue[];
  scope: unknown;
}
export interface Repaired { spans: RepairedSpan[]; delivered: number; copies: number; divergent: number }

/** Child machine to the machine it was forked from. Without it, ties are broken by machine id. */
export type Lineage = ReadonlyMap<string, string>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
/** Only the repair may say these of a span. A delivered attribute with one of these names is not its word. */
const ownNames: ReadonlySet<string> = new Set(["virtax.machine.id", "forktallie.deliveries", "forktallie.parent", "forktallie.original_span_id", "forktallie.undone"]);
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const compare = <T extends string | bigint>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
const idOf = (traceId: string, spanId: string): string => JSON.stringify([traceId, spanId]);

function depth(machine: string, lineage: Lineage): number {
  let steps = 0;
  for (let at = lineage.get(machine); at !== undefined && steps < 1000; at = lineage.get(at)) steps++;
  return steps;
}

export function repair(deliveries: readonly Delivery[], lineage: Lineage = new Map()): Repaired {
  const before = (a: string, b: string): number => depth(a, lineage) - depth(b, lineage) || compare(a, b);
  interface Variant { span: OtlpSpan; machines: string[]; resource: KeyValue[]; scope: unknown; content: string }
  const byId = new Map<string, Map<string, Variant>>();
  let delivered = 0;
  for (const { machine, otlp } of deliveries) {
    for (const { resource, scopeSpans } of otlp.resourceSpans) {
      for (const { scope, spans } of scopeSpans) {
        for (const span of spans) {
          delivered++;
          const id = idOf(span.traceId, span.spanId);
          const content = digest(canonical([resource ?? null, scope ?? null, span]));
          const variants = byId.get(id) ?? new Map<string, Variant>();
          byId.set(id, variants);
          const seen = variants.get(content);
          if (seen) seen.machines.push(machine);
          else variants.set(content, { span, machines: [machine], resource: resource?.attributes ?? [], scope: scope ?? undefined, content });
        }
      }
    }
  }

  const owner = (variant: Variant): string => [...variant.machines].sort(before)[0]!;
  const newId = new Map<Variant, string>();
  const taken = new Set(byId.keys());
  let divergent = 0;
  // In an order of their own, so that who delivered first cannot decide which of two spans gets an id both would have.
  for (const [, variants] of [...byId].sort(([a], [b]) => compare(a, b))) {
    // The copy highest in the fork tree keeps the id; each other one gets an id that depends only on the evidence.
    const [first, ...others] = [...variants.values()].sort((a, b) => before(owner(a), owner(b)) || compare(a.content, b.content));
    newId.set(first!, first!.span.spanId);
    for (const variant of others) {
      const { traceId, spanId } = variant.span;
      let hash = digest(`${traceId}/${spanId}/${owner(variant)}/${variant.content}`);
      while (taken.has(idOf(traceId, hash.slice(0, 16)))) hash = digest(hash);
      taken.add(idOf(traceId, hash.slice(0, 16)));
      newId.set(variant, hash.slice(0, 16));
      divergent++;
    }
  }

  // A machine's spans hang under that machine's own copy of a span they name, or else its nearest ancestor's.
  const resolve = (traceId: string, spanId: string, machine: string): { spanId: string; sure: boolean } => {
    const variants = [...(byId.get(idOf(traceId, spanId))?.values() ?? [])];
    if (variants.length === 0) return { spanId, sure: true };
    for (let at: string | undefined = machine, steps = 0; at !== undefined && steps < 1000; at = lineage.get(at), steps++) {
      const held = variants.filter((candidate) => candidate.machines.includes(at!));
      if (held.length === 1) return { spanId: newId.get(held[0]!)!, sure: true };
      if (held.length > 1) break;
    }
    return variants.length === 1 ? { spanId: newId.get(variants[0]!)!, sure: true } : { spanId, sure: false };
  };

  const spans: RepairedSpan[] = [];
  for (const variants of byId.values()) {
    for (const variant of variants.values()) {
      const { span } = variant;
      const machine = owner(variant), spanId = newId.get(variant)!;
      const parent = span.parentSpanId ? resolve(span.traceId, span.parentSpanId, machine) : undefined;
      const links = (span.links ?? []).map((link) => ({ ...link, spanId: resolve(link.traceId, link.spanId, machine).spanId }));
      const moved = spanId !== span.spanId;
      spans.push({
        machine, deliveries: variant.machines.length, resource: variant.resource, scope: variant.scope,
        original: { traceId: span.traceId, spanId: span.spanId },
        span: {
          ...span, spanId, ...(parent ? { parentSpanId: parent.spanId } : {}),
          attributes: [...(span.attributes ?? []).filter(({ key }) => !ownNames.has(key)), text("virtax.machine.id", machine), int("forktallie.deliveries", variant.machines.length),
            ...(parent && !parent.sure ? [text("forktallie.parent", "ambiguous")] : []),
            ...(moved ? [text("forktallie.original_span_id", span.spanId)] : [])],
          ...(links.length > 0 || moved ? { links: [...links, ...(moved ? [{ traceId: span.traceId, spanId: span.spanId, attributes: [text("forktallie.link", "same span at capture")] }] : [])] } : {}),
        },
      });
    }
  }
  // No two of them share both ids by now, so this leaves no ties.
  spans.sort(({ span: a }, { span: b }) =>
    compare(BigInt(a.startTimeUnixNano), BigInt(b.startTimeUnixNano)) || compare(a.traceId, b.traceId) || compare(a.spanId, b.spanId));
  return { spans, delivered, copies: delivered - spans.length, divergent };
}

/** Marks the spans of undone calls, which are known by their answers' ids. Nothing else about any span changes. */
export function markUndone(repaired: Repaired, answers: ReadonlySet<string>): Repaired {
  const isUndone = ({ attributes }: OtlpSpan): boolean =>
    attributes?.some(({ key, value }) => key === "gen_ai.response.id" && typeof value?.["stringValue"] === "string" && answers.has(value["stringValue"])) ?? false;
  return { ...repaired, spans: repaired.spans.map((one) => (isUndone(one.span) ? { ...one, span: { ...one.span, attributes: [...one.span.attributes!, yes("forktallie.undone")] } } : one)) };
}

/** The repaired spans as one OTLP request, each machine a service instance of its own. */
export function toOtlp(repaired: Repaired): OtlpTraces {
  return {
    resourceSpans: repaired.spans.map(({ span, machine, resource, scope }) => ({
      resource: { attributes: [...resource.filter(({ key }) => key !== "service.instance.id"), text("service.instance.id", machine)] },
      scopeSpans: [{ ...(scope !== undefined ? { scope } : {}), spans: [span] }],
    })),
  };
}
