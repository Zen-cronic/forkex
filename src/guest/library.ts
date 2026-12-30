// The forked workload of workload.ts, built from stock parts: the OpenAI SDK makes the calls, and OpenTelemetry's own
// instrumentation of it writes their spans. "openai" has nothing of Forkallie in it. "openai-forkallie" adds the fork-safe
// ids and export, and the ledger.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { context, trace, type Span } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OpenAIInstrumentation } from "@opentelemetry/instrumentation-openai";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Forkallie, forkSafeExport, ForkSafeIdGenerator } from "../client/index.ts";
import type { Checkpoint } from "./workload.ts";

export type LibraryAgent = "openai" | "openai-forkallie";
interface Config { run: string; agent: LibraryAgent; checkpoint: Checkpoint; flush: boolean; provider: string; forkallie: string; /** How long the provider takes over review's call. */ delay?: number }

const config = JSON.parse(readFileSync("/app/config.json", "utf8")) as Config;
const tallied = config.agent === "openai-forkallie";

// Kept in memory only, as in workload.ts.
const memory = { marker: randomUUID(), startedAt: Date.now(), counter: 0, answers: [] as string[] };
setInterval(() => memory.counter++, 50);
process.on("SIGTERM", () => process.exit(0));

let phase: "starting" | "barrier" | "running" | "done" | "failed" = "starting";
let failure: string | undefined, lost: string | undefined;
let release: () => void = () => {};
const released = new Promise<void>((resolve) => (release = resolve));
createServer((request, response) => {
  if (request.method === "POST") release();
  response.end(JSON.stringify({ phase, failure, lost, pid: process.pid, wall: Date.now(), ...memory }));
}).listen(8080, "127.0.0.1");

const provider = new TracerProvider({
  resource: resourceFromAttributes({ "service.name": "openai-agent", "agent.run": config.run }),
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${config.forkallie}/v1/traces`, ...(tallied ? forkSafeExport : {}) }) })],
  ...(tallied ? { idGenerator: new ForkSafeIdGenerator() } : {}),
});
// The library's spans find their parent through this.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
// Said here, so that no environment variable can put prompts and answers into the spans.
const instrumentation = new OpenAIInstrumentation({ captureContent: "no_content" });
instrumentation.setTracerProvider(provider);
// It patches the SDK when Node loads it. In a bundle nothing is loaded and no span would be written, so it is handed the class.
for (const definition of instrumentation.getModuleDefinitions()) definition.patch?.({ OpenAI });

const openai = new OpenAI({
  apiKey: "none", baseURL: config.provider, timeout: 8_000,
  // A kept connection would be dead in a fork. A retry inside the SDK is one that nobody outside it sees.
  defaultHeaders: { connection: "close" }, maxRetries: 0,
});
const forkallie = tallied ? new Forkallie({ url: config.forkallie, run: config.run, onProblem: (error) => console.error("forkallie:", error) }) : undefined;

/** One model call. The library writes its span, under `parent`. */
async function chat(task: string, parent: Span, delay = 0): Promise<void> {
  const send = () => openai.chat.completions.create({ model: "stand-in", messages: [{ role: "user", content: task }], metadata: { run: config.run, task, delay: String(delay) } });
  try {
    const { id } = await context.with(trace.setSpan(context.active(), parent), () => (forkallie ? forkallie.operation("chat", send, { input: task, responseId: (answer) => answer.id }) : send()));
    memory.answers.push(id);
  } catch {
    // Its span says so.
  }
}

async function main(): Promise<void> {
  const tracer = provider.getTracer("openai-agent");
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
  await forkallie?.close();
  phase = "done";
}

main().catch((error: unknown) => {
  failure = String(error);
  phase = "failed";
});
