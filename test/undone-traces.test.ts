// K3, K4 and L9: the undone calls of a run are marked in its repaired trace. The spans are those of the OpenTelemetry SDK,
// sent by its own exporter to the real service, and the ledger is written by the real client.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { Delivery, KeyValue, OtlpSpan, OtlpTraces } from "../src/core/otlp.ts";
import { repair, toOtlp } from "../src/core/repair.ts";
import { serve } from "../src/service/server.ts";
import { World } from "./world.ts";

const ended: ReadableSpan[] = [];
// It keeps what has ended, as a processor's queue does. The tests send it.
const provider = new TracerProvider({ spanProcessors: [{ onStart: () => {}, onEnd: (span) => void ended.push(span), forceFlush: async () => {}, shutdown: async () => {} }] });
after(() => provider.shutdown());
const tracer = provider.getTracer("an-unmodified-tracer");
/** A finished span of a model call. */
function spanOf(name: string, attributes: Record<string, string | number | boolean> = { "gen_ai.response.id": name }): ReadableSpan {
  tracer.startSpan(`chat ${name}`, { attributes: { "gen_ai.operation.name": "chat", ...attributes } }).end();
  return ended.at(-1)!;
}

/** The service over a world's ledger. */
async function serving(world: World) {
  let sender = "";
  const server = serve(world.ledger, { whoIs: async () => (sender === "" ? undefined : { id: sender }), isHost: () => sender === "" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  after(() => server.close());
  const exporter = new OTLPTraceExporter({ url: `${url}/v1/traces` });
  /** The machine exports these spans. */
  const send = async (machine: string, ...spans: ReadableSpan[]): Promise<void> => {
    sender = machine;
    try {
      const { code } = await new Promise<{ code: number }>((resolve) => exporter.export(spans, resolve));
      assert.equal(code, 0, "control: the export was taken");
    } finally {
      sender = "";
    }
  };
  const read = async <Body>(path: string): Promise<Body> => {
    const answer = await fetch(`${url}/forktallie/${path}`);
    assert.equal(answer.status, 200);
    return await answer.json() as Body;
  };
  return { send, traces: (query = "run=r") => read<OtlpTraces>(`traces?${query}`), deliveries: (query = "run=r") => read<Delivery[]>(`deliveries?${query}`) };
}

const key = "forktallie.undone";
const spansIn = ({ resourceSpans }: OtlpTraces): OtlpSpan[] => resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans));
const marksOn = (span: OtlpSpan): KeyValue[] => (span.attributes ?? []).filter((one) => one.key === key);
/** The names of all spans, and of those marked. Each mark must be the one that K3 describes, once. */
function marked(traces: OtlpTraces): [all: string[], marked: string[]] {
  const spans = spansIn(traces), names = (some: OtlpSpan[]): string[] => some.map(({ name }) => name.replace("chat ", "")).sort();
  const undone = spans.filter((span) => marksOn(span).length > 0);
  for (const span of undone) assert.deepEqual(marksOn(span), [{ key, value: { boolValue: true } }], span.name);
  return [names(spans), names(undone)];
}
const unmarked = (traces: OtlpTraces): OtlpTraces => {
  const copy = structuredClone(traces);
  for (const span of spansIn(copy)) if (marksOn(span).length > 0) span.attributes = span.attributes!.filter((one) => one.key !== key);
  return copy;
};

/** Case 1 of spec G with its spans: a1, a point, a2, and B from the point, which replaces A and does b1. */
async function caseOne(replacing = true) {
  const w = new World();
  const service = await serving(w);
  const [a1, a2, b1] = [spanOf("a1"), spanOf("a2"), spanOf("b1")];
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B", ...(replacing ? ["A"] : []));
  await w.work("B", "b1");
  await service.send("A", a1, a2);
  // The first span was still queued at the point.
  await service.send("B", a1, b1);
  return { w, p, ...service };
}

test("K3: the repaired trace has each call once, and only the undone one is marked", async () => {
  const { w, traces } = await caseOne();
  await w.close("A", "B");
  assert.deepEqual(marked(await traces()), [["a1", "a2", "b1"], ["a2"]]);
});

test("K3: after a second rollback to the same point, the first replacement's call is marked too", async () => {
  const { w, p, send, traces } = await caseOne();
  await w.from(p, "C", "B");
  await w.work("C", "c1");
  await send("C", spanOf("c1"));
  await w.close("A", "B", "C");
  assert.deepEqual(marked(await traces()), [["a1", "a2", "b1", "c1"], ["a2", "b1"]]);
});

test("K3: while the run is UNVERIFIED no span is marked, and the traces are those of the repair alone", async () => {
  const { w, traces, deliveries } = await caseOne();
  await w.close("B");
  const before = await traces();
  assert.deepEqual(marked(before), [["a1", "a2", "b1"], []]);
  assert.deepEqual(before, JSON.parse(JSON.stringify(toOtlp(repair(await deliveries(), new Map([["B", "A"]]))))));
  await w.close("A");
  assert.deepEqual(marked(await traces())[1], ["a2"], "and once it is VERIFIED it is");
});

test("K3: without a rollback no span is marked", async () => {
  const { w, traces } = await caseOne(false);
  await w.close("A", "B");
  assert.deepEqual(marked(await traces()), [["a1", "a2", "b1"], []]);
});

test("K3: a call in flight at the point is marked under the answer that is undone, not under the replacement's", async () => {
  const w = new World();
  const { send, traces } = await serving(w);
  await w.begin("A");
  const p = await w.point("A");
  await w.finish("A", "x");
  await w.from(p, "B", "A");
  await w.finish("B", "y");
  await w.close("A", "B");
  await send("A", spanOf("x"));
  await send("B", spanOf("y"));
  assert.deepEqual(marked(await traces()), [["x", "y"], ["x"]]);
});

test("K3: every span that carries the undone call's answer id is marked, and no other", async () => {
  const { w, send, traces } = await caseOne();
  await w.close("A", "B");
  await send("A", spanOf("another library's", { "gen_ai.response.id": "a2" }), spanOf("without an id", {}), spanOf("unknown", { "gen_ai.response.id": "a22" }),
    spanOf("elsewhere", { "gen_ai.request.id": "a2" }), spanOf("a number", { "gen_ai.response.id": 2 }));
  assert.deepEqual(marked(await traces())[1], ["a2", "another library's"]);
});

test("K3 (derived): an undone call whose answer had no id marks nothing", async () => {
  const w = new World();
  const { send, traces } = await serving(w);
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.end("A", await w.begin("A"), null);
  await w.from(p, "B", "A");
  await w.close("A", "B");
  await send("A", spanOf("a1"), spanOf("without an id", {}), spanOf("an empty id", { "gen_ai.response.id": "" }), spanOf("null", { "gen_ai.response.id": "null" }));
  assert.deepEqual(marked(await traces())[1], []);
});

test("K4: a mark changes nothing else, and leaves the same spans in the same order", async () => {
  const { w, traces, deliveries } = await caseOne();
  const before = await traces();
  await w.close("A", "B");
  const now = await traces();
  assert.equal(marked(now)[1].length, 1, "control: there is a mark");
  assert.deepEqual(unmarked(now), before);
  assert.deepEqual(before, JSON.parse(JSON.stringify(toOtlp(repair(await deliveries(), new Map([["B", "A"]]))))));
});

test("K4: reading by machine marks nothing, and deliveries stay as they arrived", async () => {
  const { w, traces, deliveries } = await caseOne();
  const before = [await traces("machine=A"), await traces("machine=A&machine=B"), await deliveries(), await deliveries("machine=A")];
  await w.close("A", "B");
  assert.equal(marked(await traces())[1].length, 1, "control: there is a mark");
  const now = [await traces("machine=A"), await traces("machine=A&machine=B"), await deliveries(), await deliveries("machine=A")];
  assert.deepEqual(now, before);
  assert.ok(!JSON.stringify(now).includes(key));
});

test("K4: a request that names a machine gets no marks, though it names the run too", async () => {
  const { w, traces } = await caseOne();
  const queries = ["run=r&machine=A", "machine=A&run=r", "run=r&machine=A&machine=B"];
  const read = (): Promise<OtlpTraces[]> => Promise.all(queries.map((query) => traces(query)));
  const before = await read();
  await w.close("A", "B");
  assert.equal(marked(await traces())[1].length, 1, "control: there is a mark");
  const now = await read();
  assert.deepEqual(now, before);
  for (const one of now) assert.ok(marked(one)[0].includes("a2"), "control: the undone call's span is there");
});

// L9

const forged = (name: string, id = name): ReadableSpan => spanOf(name, { "gen_ai.response.id": id, [key]: true, "forktallie.deliveries": 99, "virtax.machine.id": "forged" });
test("L9: a mark that came with a span is not in the traces, by run or by machine, and stays in the deliveries", async () => {
  const w = new World();
  const { send, traces, deliveries } = await serving(w);
  await w.work("A", "a1");
  const p = await w.point("A");
  await w.work("A", "a2");
  await w.from(p, "B", "A");
  await w.work("B", "b1");
  await send("A", forged("a1"), forged("a2"));
  await send("B", forged("b1"));
  const check = async (undone: string[]): Promise<void> => {
    for (const [query, marks] of [["run=r", undone], ["machine=A&machine=B", []], ["run=r&machine=A&machine=B", []]] as const) {
      const read = await traces(query);
      assert.deepEqual(marked(read), [["a1", "a2", "b1"], marks], query);
      for (const { attributes } of spansIn(read)) {
        const machines = attributes!.filter((one) => one.key === "virtax.machine.id");
        assert.ok(machines.length === 1 && ["A", "B"].includes(String(machines[0]!.value["stringValue"])), "the machine is the one that the worker named");
        assert.deepEqual(attributes!.filter((one) => one.key === "forktallie.deliveries").map(({ value }) => value["intValue"]), ["1"]);
      }
    }
  };
  await check([]);
  await w.close("A", "B");
  await check(["a2"]);
  const raw = (await deliveries()).flatMap(({ otlp }) => spansIn(otlp));
  assert.deepEqual(raw.map((span) => marksOn(span).length), [1, 1, 1], "the deliveries are as they arrived");
});
