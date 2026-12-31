// The forked workload: an agent with two tasks, `plan` and `review`, and one model call in each.
// "stock" is an ordinary OpenTelemetry setup with nothing of Forkex in it: the SDK's own id generator, batching
// and OTLP exporter. "forkex" adds the fork-safe ids and the ledger.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { context, SpanKind, trace, type Span } from "@opentelemetry/api";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { Forkex, forkSafeExport, ForkSafeIdGenerator } from "../client/index.ts";

/** Where the capture falls. "open": review's call is over and its span is not. "inflight": review's call is under way. */
export type Checkpoint = "before" | "between" | "open" | "inflight" | "after";
export type Agent = "stock" | "forkex";
interface Config {
  run: string; agent: Agent; checkpoint: Checkpoint; flush: boolean; provider: string; forkex: string; /** How long the provider takes over review's call. */ delay?: number;
  /** Makes each call when it is asked to, in place of the two tasks: POST /call?task=NAME&delay=MS, and POST /close at the end. */ directed?: boolean;
}

const config = JSON.parse(readFileSync("/app/config.json", "utf8")) as Config;

// Kept in memory only, so a reboot could not bring it back.
// `answers` is what this agent itself remembers: the provider's ids for the answers it got, in order.
const memory = { marker: randomUUID(), startedAt: Date.now(), counter: 0, answers: [] as string[], /** The tasks whose call is under way. */ calling: [] as string[] };
setInterval(() => memory.counter++, 50);

// The first process of a machine gets no default for this signal, and would be waited for.
process.on("SIGTERM", () => process.exit(0));

let phase: "starting" | "barrier" | "running" | "done" | "failed" = "starting";
let failure: string | undefined;
/** Why the last export was lost, when it was. The agent goes on, as an agent does. */
let lost: string | undefined;
let release: () => void = () => {};
const released = new Promise<void>((resolve) => (release = resolve));

/** What a directed agent does with a request. */
let direct: ((asked: URL) => void) | undefined;
createServer((request, response) => {
  if (request.method === "POST") direct ? direct(new URL(request.url!, "http://agent")) : release();
  response.end(JSON.stringify({ phase, failure, lost, pid: process.pid, wall: Date.now(), ...memory }));
}).listen(8080, "127.0.0.1");

const provider = new TracerProvider({
  resource: resourceFromAttributes({ "service.name": "coding-agent", "agent.run": config.run }),
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${config.forkex}/v1/traces`, ...(config.agent === "forkex" ? forkSafeExport : {}) }) })],
  ...(config.agent === "forkex" ? { idGenerator: new ForkSafeIdGenerator() } : {}),
});
const tracer = provider.getTracer("coding-agent");
const forkex = config.agent === "forkex" ? new Forkex({ url: config.forkex, run: config.run, onProblem: (error) => console.error("forkex:", error) }) : undefined;

/** One model call over a fresh connection, sent once. */
async function send(task: string, delay: number): Promise<{ id: string }> {
  const answer = await fetch(config.provider, {
    method: "POST", headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(8_000 + (config.directed ? delay : 0)),
    body: JSON.stringify({ run: config.run, task, delay }),
  });
  if (!answer.ok) throw new Error(`the provider answered ${answer.status}`);
  return (await answer.json()) as { id: string };
}

async function chat(task: string, parent: Span, delay = 0): Promise<void> {
  memory.calling.push(task);
  const span = tracer.startSpan("chat", { kind: SpanKind.CLIENT, attributes: { "gen_ai.operation.name": "chat", "agent.task": task } }, trace.setSpan(context.active(), parent));
  try {
    const { id } = forkex
      ? await forkex.operation("chat", ({ key }) => (key && span.setAttribute("forkex.operation", key), send(task, delay)), { input: task, responseId: (answer) => answer.id })
      : await send(task, delay);
    memory.answers.push(id);
    span.setAttribute("gen_ai.response.id", id);
  } catch (error) {
    span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
  } finally {
    memory.calling.splice(memory.calling.indexOf(task), 1);
    span.end();
  }
}

async function main(): Promise<void> {
  const root = tracer.startSpan("invoke_agent");
  const under = trace.setSpan(context.active(), root);
  const plan = tracer.startSpan("plan", {}, under);
  const review = tracer.startSpan("review", {}, under);
  const barrier = async (): Promise<void> => {
    if (config.flush) await provider.forceFlush();
    phase = "barrier";
    await released;
    phase = "running";
  };

  if (config.checkpoint === "before") await barrier();
  await chat("plan", plan);
  plan.end();
  if (config.checkpoint === "between") await barrier();
  if (config.checkpoint === "inflight") {
    const calling = chat("review", review, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await barrier();
    await calling;
  } else {
    await chat("review", review, config.delay);
  }
  if (config.checkpoint === "open") await barrier();
  review.end();
  if (config.checkpoint === "after") await barrier();
  root.end();
  await provider.forceFlush().catch((error: unknown) => (lost = String(error)));
  await forkex?.close();
  phase = "done";
}

/** It has no plan of its own, so whoever directs it can copy it, move it or cut its power at any moment. */
async function directed(): Promise<void> {
  const root = tracer.startSpan("invoke_agent");
  await new Promise<void>((close) => {
    direct = ({ pathname, searchParams }) => {
      if (pathname === "/call") void chat(searchParams.get("task") ?? "chat", root, Number(searchParams.get("delay") ?? 0));
      if (pathname === "/close") close();
    };
    phase = "running";
  });
  root.end();
  await provider.forceFlush().catch((error: unknown) => (lost = String(error)));
  await forkex?.close();
  phase = "done";
}

(config.directed ? directed() : main()).catch((error: unknown) => {
  failure = String(error);
  phase = "failed";
});
