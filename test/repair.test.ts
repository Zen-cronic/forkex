import { test } from "node:test";
import assert from "node:assert/strict";
import { repair, toOtlp } from "../src/core/repair.ts";
import type { Delivery, KeyValue, OtlpSpan } from "../src/core/otlp.ts";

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
  assert.ok(spans.find(({ machine }) => machine === "stranger")!.span.attributes!.some(({ key }) => key === "forktallie.parent"));
});

const sameEitherWay = (deliveries: Delivery[], lineage?: Map<string, string>) => {
  const result = repair(deliveries, lineage);
  assert.deepEqual(repair([...deliveries].reverse(), lineage), result);
  return result;
};
const idOf = ({ traceId, spanId }: OtlpSpan): string => `${traceId}/${spanId}`;
const at = (start: string, spanId: string, more: Partial<OtlpSpan> = {}): OtlpSpan => ({ ...span(spanId, spanId, "9"), startTimeUnixNano: start, ...more });

test("start times written differently are ordered alike whoever delivers first (A10)", () => {
  const { spans } = sameEitherWay([from("m1", at("01", "b")), from("m2", at("1", "a")), from("m3", at("001", "c"))]);
  assert.deepEqual(spans.map(({ span: s }) => s.spanId), ["a", "b", "c"]);
});

test("one span whose start is written two ways comes out in one order (A10)", () => {
  assert.equal(sameEitherWay([from("m1", at("1", "a")), from("m2", at("01", "a"))]).spans.length, 2);
  sameEitherWay([from("m1", at("1", "a")), from("m1", at("01", "a"))]);
});

test("spans are ordered by start time as a number, then trace id, then span id (A10)", () => {
  const { spans } = sameEitherWay([from("m1",
    at("10", "a"), at("9", "z"), at("1790000000000000002", "c"), at("1790000000000000001", "d"),
    at("9", "b", { traceId: "u" }), at("9", "y"))]);
  assert.deepEqual(spans.map(({ span: s }) => idOf(s)), ["t/y", "t/z", "u/b", "t/a", "t/d", "t/c"]);
});

test("a span keeps its id when repair would have given that id to another (A11)", () => {
  const forked = [from("m1", span("review", "b", "7")), from("m2", span("review", "b", "8")), from("m3", span("review", "b", "9"))];
  const deliveries = [...forked];
  // Each round, another span already has an id that the last round gave out.
  for (let round = 0; round < 4; round++) {
    const taken = new Set(deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans.map(idOf)))));
    const given = repair(deliveries).spans.map(({ span: s }) => s).filter((s) => !taken.has(idOf(s)));
    assert.equal(given.length, 2, "two of the three copies got ids of their own");
    deliveries.push(from(`other-${round}`, { ...span(`holder-${round}`, given[0]!.spanId, "5"), traceId: given[0]!.traceId }));
    const { spans } = sameEitherWay(deliveries);
    assert.equal(spans.length, deliveries.length);
    assert.equal(new Set(spans.map(({ span: s }) => idOf(s))).size, spans.length, "no two spans share an id");
    for (const { span: s, original } of spans) if (s.name.startsWith("holder")) assert.equal(s.spanId, original.spanId, `${s.name} keeps its id`);
  }
});

test("a child follows its parent to the id it was given, not to the span that had it (A11)", () => {
  const forked = [from("m1", span("run", "r", "9"), span("chat", "c1", "7", "r")), from("m2", span("run", "r", "10"), span("chat", "c2", "8", "r"))];
  const given = repair(forked).spans.map(({ span: s }) => s).find(({ name, spanId }) => name === "run" && spanId !== "r")!;
  const { spans } = sameEitherWay([...forked, from("m3", { ...span("holder", given.spanId, "5"), traceId: given.traceId })]);
  for (const [machine, chat] of [["m1", "c1"], ["m2", "c2"]]) {
    const run = spans.find((s) => s.machine === machine && s.span.name === "run")!;
    assert.equal(spans.find(({ original }) => original.spanId === chat)!.span.parentSpanId, run.span.spanId);
  }
});

// L9: attributes that only repair may write

const reserved = ["virtax.machine.id", "forktallie.deliveries", "forktallie.parent", "forktallie.original_span_id", "forktallie.undone"];
const own: KeyValue[] = [{ key: "gen_ai.response.id", value: { stringValue: "msg-1" } }, { key: "forktallie.operation", value: { stringValue: "e#1" } }];
/** The agent's own attributes, with false ones before, between and after them. */
const forgedAmong = (values: readonly Record<string, unknown>[]): KeyValue[] =>
  [...reserved.map((key) => ({ key, value: values[0]! })), own[0]!, ...reserved.map((key) => ({ key, value: values.at(-1)! })), own[1]!, { key: "forktallie.undone", value: { boolValue: true } }];
const repairedAttributes = (deliveries: Delivery[], lineage?: Map<string, string>): Record<string, KeyValue[]> =>
  Object.fromEntries(toOtlp(repair(deliveries, lineage)).resourceSpans.flatMap(({ resource, scopeSpans }) => scopeSpans.flatMap(({ spans }) =>
    spans.map((one) => [`${one.name} of ${JSON.stringify(resource?.attributes)}`, one.attributes ?? []] as const))));

for (const [what, history] of [
  ["one span", (attributes) => [from("a", { ...span("run", "r", "9"), attributes })]],
  ["copies of one span", (attributes) => ["a", "b", "c"].map((machine) => from(machine, { ...span("run", "r", "9"), attributes }))],
  ["spans that differ", (attributes) => [from("a", { ...span("run", "r", "9"), attributes }), from("b", { ...span("run", "r", "10"), attributes })]],
  ["a parent that cannot be told apart", (attributes) => [from("a", span("run", "r", "9")), from("b", span("run", "r", "10")), from("stranger", { ...span("chat", "x", "12", "r"), attributes })]],
] as [string, (attributes: KeyValue[]) => Delivery[]][]) {
  for (const values of [[{ boolValue: true }], [{ stringValue: "forged" }, { intValue: "99" }]]) {
    test(`L9: attributes that repair writes are its own in the repaired trace, ${what}, delivered with ${JSON.stringify(values)}`, () => {
      const deliveries = history(forgedAmong(values)), raw = JSON.stringify(deliveries);
      const repaired = repairedAttributes(deliveries);
      assert.deepEqual(repaired, repairedAttributes(history(own)), "as if the false ones had not been delivered");
      for (const attributes of Object.values(repaired)) {
        const keys = attributes.map(({ key }) => key).filter((key) => reserved.includes(key));
        assert.deepEqual(keys, [...new Set(keys)], "each at most once");
      }
      assert.equal(JSON.stringify(deliveries), raw, "the deliveries are not touched");
    });
  }
}

test("L9: which spans are the same is decided on what was delivered, false attributes included", () => {
  const { spans, divergent } = repair([from("a", { ...span("run", "r", "9"), attributes: own }), from("b", { ...span("run", "r", "9"), attributes: forgedAmong([{ boolValue: true }]) })]);
  assert.deepEqual([spans.length, divergent], [2, 1]);
});

test("L9: a link that the agent sent with forktallie.link stays as it is", () => {
  const links = [{ traceId: "t", spanId: "other", attributes: [{ key: "forktallie.link", value: { stringValue: "the agent's" } }] }];
  const { spans } = toOtlp(repair([from("a", { ...span("run", "r", "9"), links, attributes: forgedAmong([{ boolValue: true }]) })])).resourceSpans[0]!.scopeSpans[0]!;
  assert.deepEqual(spans[0]!.links, links);
});
