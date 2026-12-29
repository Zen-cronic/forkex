import { test } from "node:test";
import assert from "node:assert/strict";
import { repair } from "../src/core/repair.ts";
import type { Delivery, OtlpSpan } from "../src/core/otlp.ts";

const span = (name: string, spanId: string, end: string, parentSpanId?: string): OtlpSpan =>
  ({ traceId: "t", spanId, name, startTimeUnixNano: "1", endTimeUnixNano: end, ...(parentSpanId ? { parentSpanId } : {}) });
const from = (machine: string, ...spans: OtlpSpan[]): Delivery => ({ machine, otlp: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
const names = (deliveries: Delivery[]) => repair(deliveries).spans.map(({ span: s }) => s.name).sort();

test("a finished span delivered by every fork counts once", () => {
  const done = span("plan", "a", "5");
  assert.deepEqual(names([from("m1", done), from("m2", done), from("m3", done)]), ["plan"]);
});

test("a span open at the capture counts once for each machine that ended it", () => {
  const repaired = repair([from("m1", span("review", "b", "7")), from("m2", span("review", "b", "8")), from("m3", span("review", "b", "9"))]);
  assert.equal(repaired.spans.length, 3);
  assert.equal(new Set(repaired.spans.map(({ span: s }) => s.spanId)).size, 3);
  assert.equal(repaired.divergent, 2);
});

test("a retried export adds nothing, before or after a fork", () => {
  const one = from("m1", span("plan", "a", "5"), span("review", "b", "7"));
  assert.equal(repair([one, one, from("m2", span("plan", "a", "5"), span("review", "b", "8")), one]).spans.length, 3);
});

test("the result does not depend on who delivers first", () => {
  const deliveries = [
    from("m1", span("plan", "a", "5", "r"), span("review", "b", "7", "r"), span("run", "r", "9")),
    from("m2", span("plan", "a", "5", "r"), span("review", "b", "8", "r"), span("run", "r", "10")),
    from("m3", span("plan", "a", "5", "r"), span("review", "b", "6", "r"), span("run", "r", "11")),
  ];
  const expected = JSON.stringify(repair(deliveries).spans.map((s) => s.span));
  for (const order of [[2, 1, 0], [1, 0, 2], [2, 0, 1]]) {
    assert.equal(JSON.stringify(repair(order.map((n) => deliveries[n]!)).spans.map((s) => s.span)), expected);
  }
});

test("a machine's spans hang under its own copy of the parent", () => {
  const { spans } = repair([
    from("m1", span("run", "r", "9"), span("chat", "c", "7", "r")),
    from("m2", span("run", "r", "10"), span("chat", "c", "8", "r")),
  ]);
  for (const machine of ["m1", "m2"]) {
    const of = (name: string) => spans.find((s) => s.machine === machine && s.span.name === name)!;
    assert.equal(of("chat").span.parentSpanId, of("run").span.spanId);
  }
});

test("the source keeps its ids when the fork tree is known, whatever the machine ids are", () => {
  const { spans } = repair([from("a-child", span("run", "r", "10")), from("z-source", span("run", "r", "9"))], new Map([["a-child", "z-source"]]));
  assert.equal(spans.find(({ machine }) => machine === "z-source")!.span.spanId, "r");
});

test("a grandchild's span hangs under the nearest ancestor's copy of the parent", () => {
  const lineage = new Map([["b", "a"], ["c", "b"]]);
  const { spans } = repair([from("a", span("run", "r", "9")), from("b", span("run", "r", "10")), from("c", span("chat", "x", "12", "r"))], lineage);
  assert.equal(spans.find(({ machine }) => machine === "c")!.span.parentSpanId, spans.find(({ machine }) => machine === "b")!.span.spanId);
});

test("a parent that cannot be told apart is marked, not guessed", () => {
  const { spans } = repair([from("a", span("run", "r", "9")), from("b", span("run", "r", "10")), from("stranger", span("chat", "x", "12", "r"))]);
  assert.ok(spans.find(({ machine }) => machine === "stranger")!.span.attributes!.some(({ key }) => key === "forkline.parent"));
});
