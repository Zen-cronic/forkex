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
import { Forkex, forkSafeExport, ForkSafeIdGenerator, kernelHex } from "../client/index.ts";
import type { Bad, Call } from "../live/plan.ts";

/** Where the capture falls. "open": review's call is over and its span is not. "inflight": review's call is under way. */
export type Checkpoint = "before" | "between" | "open" | "inflight" | "after";
export type Agent = "stock" | "forkex";
interface Config {
  run: string; agent: Agent; checkpoint: Checkpoint; flush: boolean; provider: string; forkex: string; /** How long the provider takes over review's call. */ delay?: number;
  /** Makes each call when it is asked to, in place of the two tasks: POST /call?task=NAME&delay=MS, and POST /close at the end. */ directed?: boolean;
  /** Plays these calls by itself, in place of the two tasks: POST /play?in=MS begins them so much later. */
  schedule?: Call[];
  /**
   * With a schedule: after so many calls it waits, until POST /go or POST /close. It can go on after it has closed. When
   * the number of all calls is not among them, it closes by itself after the last.
   */
  holds?: number[];
  /** The call of the schedule that the provider answers badly. */
  bad?: Bad;
}
/**
 * What the agent notes as it goes: a call asks for its number, its work is entered, its answer is read, it returns, and the
 * machine closes and has closed. "frozen": the machine stood still between the entry before and this one.
 */
export interface Step { /** Random, so that two machines share an entry only when it is older than the point they come from. */ mark: string; step: "asks" | "entered" | "read" | "returned" | "closing" | "closed" | "frozen"; call?: string; /** In ms, by a clock that stands still with the machine. */ at: number }

const config = JSON.parse(readFileSync("/app/config.json", "utf8")) as Config;

// Kept in memory only, so a reboot could not bring it back.
// `answers` is what this agent itself remembers: the provider's ids for the answers it got, in order.
const memory = { marker: randomUUID(), startedAt: Date.now(), counter: 0, answers: [] as string[], /** The tasks whose call is under way. */ calling: [] as string[] };
setInterval(() => memory.counter++, 50);

/** Only with a schedule. A copy inherits it, so it says where the machine it comes from was when it was saved. */
const steps: Step[] | undefined = config.schedule && [];
// After a machine is woken, or a copy begins, the clock on the wall has moved on and the other one has not.
const apart = (): number => Date.now() - performance.now();
let looked = { apart: apart(), at: performance.now() };
function look(): void {
  const now = { apart: apart(), at: performance.now() };
  if (Math.abs(now.apart - looked.apart) > 100) steps?.push({ mark: kernelHex(4), step: "frozen", at: looked.at });
  looked = now;
}
function note(step: Step["step"], call?: string): void {
  if (!steps) return;
  look();
  steps.push({ mark: kernelHex(4), step, ...(call === undefined ? {} : { call }), at: performance.now() });
}
if (steps) setInterval(look, 10);

// The first process of a machine gets no default for this signal, and would be waited for.
process.on("SIGTERM", () => process.exit(0));

let phase: "starting" | "barrier" | "running" | "ready" | "held" | "closing" | "done" | "failed" = "starting";
let failure: string | undefined;
/** Why the last export was lost, when it was. The agent goes on, as an agent does. */
let lost: string | undefined;
let release: () => void = () => {};
const released = new Promise<void>((resolve) => (release = resolve));

/** What an agent that is directed, or has a schedule, does with a request. */
let direct: ((asked: URL) => void) | undefined;
createServer((request, response) => {
  if (request.method === "POST") direct ? direct(new URL(request.url!, "http://agent")) : release();
  response.end(JSON.stringify({ phase, failure, lost, pid: process.pid, wall: Date.now(), ...memory, ...(steps ? { steps, clock: performance.now() } : {}) }));
}).listen(8080, "127.0.0.1");

const provider = new TracerProvider({
  resource: resourceFromAttributes({ "service.name": "coding-agent", "agent.run": config.run }),
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${config.forkex}/v1/traces`, ...(config.agent === "forkex" ? forkSafeExport : {}) }) })],
  ...(config.agent === "forkex" ? { idGenerator: new ForkSafeIdGenerator() } : {}),
});
const tracer = provider.getTracer("coding-agent");
const forkex = config.agent === "forkex" ? new Forkex({ url: config.forkex, run: config.run, onProblem: (error) => console.error("forkex:", error) }) : undefined;

/** One model call over a fresh connection, sent once. */
async function send(task: string, delay: number, bad?: Bad["how"]): Promise<{ id: string }> {
  const answer = await fetch(config.provider, {
    method: "POST", headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(config.schedule ? delay + 3_000 : 8_000 + (config.directed ? delay : 0)),
    body: JSON.stringify({ run: config.run, task, delay, bad }),
  });
  if (!answer.ok) throw new Error(`the provider answered ${answer.status}`);
  return (await answer.json()) as { id: string };
}

async function chat(task: string, parent: Span, delay = 0, bad?: Bad["how"]): Promise<void> {
  memory.calling.push(task);
  const span = tracer.startSpan("chat", { kind: SpanKind.CLIENT, attributes: { "gen_ai.operation.name": "chat", "agent.task": task } }, trace.setSpan(context.active(), parent));
  const sent = async (): Promise<{ id: string }> => {
    note("entered", task);
    try { return await send(task, delay, bad); } finally { note("read", task); }
  };
  note("asks", task);
  try {
    const { id } = forkex
      ? await forkex.operation("chat", ({ key }) => (key && span.setAttribute("forkex.operation", key), sent()), { input: task, responseId: (answer) => answer.id })
      : await sent();
    memory.answers.push(id);
    span.setAttribute("gen_ai.response.id", id);
  } catch (error) {
    span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
  } finally {
    note("returned", task);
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

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function scheduled(calls: readonly Call[], holds: readonly number[]): Promise<void> {
  let begin: (after: number) => void = () => {}, tell: ((what: "go" | "close") => void) | undefined, isTold = false;
  const begun = new Promise<number>((resolve) => (begin = resolve));
  direct = ({ pathname, searchParams }) => {
    if (pathname === "/play") begin(Number(searchParams.get("in") ?? 0));
    if (pathname === "/go") tell?.("go");
    if (pathname === "/close") tell ? tell("close") : (isTold = true);
  };
  phase = "ready";
  const after = await begun;
  phase = "running";
  await wait(after);

  let root: Span | undefined;
  const shut = async (): Promise<void> => {
    phase = "closing";
    // What it remembers, for the comparison. Forkex never sees it.
    await fetch(new URL("/memory", config.provider), {
      method: "POST", headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(3_000), body: JSON.stringify({ run: config.run, answers: memory.answers, steps }),
    }).catch((error: unknown) => (lost = String(error)));
    note("closing");
    root?.end();
    root = undefined;
    await provider.forceFlush().catch((error: unknown) => (lost = String(error)));
    await forkex?.close();
    note("closed");
    phase = "done";
  };
  const hold = async (isEnd: boolean): Promise<void> => {
    for (phase = "held"; ;) {
      const told = isEnd && isTold ? "close" : await new Promise<"go" | "close">((resolve) => (tell = resolve));
      tell = undefined;
      if (told === "close") await shut();
      else phase = "running";
      if (told === "go" || isEnd) return;
    }
  };
  const ends: Promise<void>[] = [];
  for (const [nth, { after, takes, beside }] of calls.entries()) {
    // One that is beside another counts its pause from that one's start, which was just now.
    if (!beside) await ends[nth - 1];
    if (holds.includes(nth)) await hold(false);
    await wait(after);
    ends.push(chat(`call-${nth + 1}`, (root ??= tracer.startSpan("invoke_agent")), takes, config.bad?.call === nth ? config.bad.how : undefined));
  }
  await Promise.all(ends);
  if (holds.includes(calls.length)) await hold(true);
  else await shut();
}

(config.schedule ? scheduled(config.schedule, config.holds ?? []) : config.directed ? directed() : main()).catch((error: unknown) => {
  failure = String(error);
  phase = "failed";
});
