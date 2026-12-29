// The forked workload: two sibling agent tasks, each with one external model call.
// Runs as the main process of a Virtax OCI machine. Its only persistent state is memory.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { context, trace, type Span } from "@opentelemetry/api";
import { TracerProvider, SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";

export type Checkpoint = "before" | "between" | "after";
interface Config {
  runId: string;
  checkpoint: Checkpoint;
  /** "hold" keeps ended spans in memory until release; "flush" exports them before the barrier. */
  exporting: "hold" | "flush";
  providerUrl: string;
  receiverUrl: string;
}

const config = JSON.parse(readFileSync(process.env["FORKLINE_CONFIG"] ?? "/app/config.json", "utf8")) as Config;

// Memory-only identity: never written to disk, so a reboot could not reproduce it.
const memory = { marker: randomUUID(), startedAt: Date.now(), counter: 0, boots: 1 };
setInterval(() => memory.counter++, 50);

let machine = "unreleased";
let phase: "starting" | "barrier" | "running" | "done" | "failed" = "starting";
let failure: string | undefined;

/** Holds ended spans in process memory until opened, so a Point can copy them. */
class GatedExporter implements SpanExporter {
  private held: ReadableSpan[] = [];
  export(spans: ReadableSpan[], done: (result: { code: number }) => void): void {
    this.held.push(...spans);
    done({ code: 0 });
  }
  get waiting(): number {
    return this.held.length;
  }
  async open(): Promise<void> {
    const spans = this.held;
    this.held = [];
    if (spans.length === 0) return;
    const body = JsonTraceSerializer.serializeRequest(spans);
    if (body === undefined) throw new Error("nothing serialized");
    // The sender travels beside the OTLP body, never inside it: the spans go out as the SDK made them.
    const answer = await fetch(config.receiverUrl, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close", "x-forkline-run": config.runId, "x-forkline-machine": machine },
      body: Buffer.from(body),
    });
    if (!answer.ok) throw new Error(`receiver answered ${answer.status}`);
    await answer.arrayBuffer();
  }
  async shutdown(): Promise<void> {}
}

const gate = new GatedExporter();
const provider = new TracerProvider({
  resource: resourceFromAttributes({ "service.name": "forkline-agent", "forkline.run": config.runId }),
  spanProcessors: [new SimpleSpanProcessor({ exporter: gate })],
});
const tracer = provider.getTracer("forkline-spike");

/** One model call over a fresh connection, with no retry. */
async function callModel(task: string): Promise<void> {
  const answer = await fetch(config.providerUrl, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ runId: config.runId, task, machine, prompt: `${task} the change` }),
  });
  if (!answer.ok) throw new Error(`provider answered ${answer.status}`);
  await answer.json();
}

let release: (id: string) => void = () => {};
const released = new Promise<string>((resolve) => (release = resolve));

// Machine-scoped control, reached only through the control API's exec.
createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://guest");
  if (request.method === "POST" && url.pathname === "/release") {
    machine = url.searchParams.get("machine") ?? "unnamed";
    release(machine);
  }
  response.end(JSON.stringify({ phase, failure, machine, held: gate.waiting, pid: process.pid, ...memory }));
}).listen(8080, "127.0.0.1");

async function main(): Promise<void> {
  const parent = tracer.startSpan("agent.run");
  const under = trace.setSpan(context.active(), parent);
  const tasks: [string, Span][] = ["plan", "review"].map((name) => [name, tracer.startSpan(name, {}, under)]);
  const settledFirst = { before: 0, between: 1, after: 2 }[config.checkpoint];
  const run = async ([name, span]: [string, Span]): Promise<void> => {
    await callModel(name);
    span.end();
  };
  for (const task of tasks.slice(0, settledFirst)) await run(task);
  if (config.exporting === "flush") await gate.open();
  // Every started call has settled here: nothing is in flight when the Point is captured.
  phase = "barrier";
  await released;
  phase = "running";
  for (const task of tasks.slice(settledFirst)) await run(task);
  parent.end();
  await gate.open();
  phase = "done";
}

main().catch((error: unknown) => {
  failure = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
  phase = "failed";
});
