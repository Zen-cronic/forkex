// P1: the agent that is built on the OpenAI SDK, whose call spans OpenTelemetry's own instrumentation writes, and the
// provider's chat path. Both run as the bundles that `npm run build` makes, with no node_modules to be found.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { Ledger } from "../src/core/ledger.ts";
import type { OtlpSpan, OtlpTraces } from "../src/core/otlp.ts";
import { serve } from "../src/service/server.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkallie-library-"));
const closers: (() => void)[] = [];
after(() => {
  for (const close of closers.reverse()) close();
  rmSync(scratch, { recursive: true, force: true });
});
/** Where the bundles are run, away from the packages they were made from. */
const alone = join(scratch, "alone");
before(() => {
  const project = join(scratch, "project");
  for (const part of ["src", "package.json"]) cpSync(join(root, part), join(project, part), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
  execFileSync("npm", ["run", "-s", "build"], { cwd: project });
  mkdirSync(alone);
  for (const bundle of ["library", "recorder"]) copyFileSync(join(project, `dist/${bundle}.mjs`), join(alone, `${bundle}.mjs`));
});
const listen = async (server: Server): Promise<string> => {
  closers.push(() => (server.closeAllConnections(), server.close()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
let started = 0;
/** Runs a bundle whose files and port are those of a machine of its own: its files are put into a folder, and its port is any. */
async function run(bundle: string, files: Record<string, string> = {}, env: Record<string, string> = {}) {
  const machine = join(scratch, `machine-${++started}`);
  mkdirSync(machine);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(machine, name), content);
  const elsewhere = join(machine, "elsewhere.mjs");
  writeFileSync(elsewhere, `import fs from "node:fs"; import { Server } from "node:net"; import { basename, join } from "node:path"; import { syncBuiltinESMExports } from "node:module";
    const { readFileSync, appendFileSync } = fs, { listen } = Server.prototype;
    const its = (path) => (/^\\/(app|data)\\//.test(path) ? join(${JSON.stringify(machine)}, basename(path)) : path);
    fs.readFileSync = (path, ...rest) => readFileSync(its(path), ...rest);
    fs.appendFileSync = (path, ...rest) => appendFileSync(its(path), ...rest);
    Server.prototype.listen = function () { return listen.call(this, 0, "127.0.0.1", () => console.log(this.address().port)); };
    syncBuiltinESMExports();`);
  const child = spawn(process.execPath, ["--import", elsewhere, join(alone, `${bundle}.mjs`)], { stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env["PATH"]!, ...env } });
  closers.push(() => child.kill("SIGKILL"));
  const url = `http://127.0.0.1:${await new Promise<string>((resolve) => child.stdout.once("data", (line) => resolve(String(line).trim())))}`;
  const end = async (): Promise<unknown> => {
    const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
    child.kill("SIGTERM");
    return ended;
  };
  return { url, end, file: (name: string): string => (existsSync(join(machine, name)) ? readFileSync(join(machine, name), "utf8") : "") };
}
const receiptsIn = (text: string) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; asked: { run: string; task: string; delay: number } });

// The provider

test("the provider answers the OpenAI SDK, with a receipt like that of the hand-written agents", { timeout: 60_000 }, async () => {
  const provider = await run("recorder");
  const by = { run: "r", task: "plan", delay: 0 };
  const old = await fetch(provider.url, { method: "POST", body: JSON.stringify(by) });
  const plain = await old.json() as { id: string };
  assert.deepEqual([old.status, old.headers.get("content-type"), plain], [200, "application/json", { id: plain.id, text: "ok" }], "the old path answers as it did");

  const sdk = new OpenAI({ apiKey: "none", baseURL: `${provider.url}/v1`, maxRetries: 0 });
  const answer = await sdk.chat.completions.create({ model: "any", messages: [{ role: "user", content: "plan" }], metadata: { run: "r", task: "plan", delay: "0" } });
  assert.deepEqual([answer.object, answer.model, answer.choices[0]!.message.content, answer.choices[0]!.finish_reason], ["chat.completion", "any", "ok", "stop"]);

  const receipts = receiptsIn(provider.file("receipts.jsonl"));
  assert.deepEqual(receipts.map(({ id }) => id), [plain.id, answer.id]);
  assert.deepEqual(receipts.map(({ asked }) => asked), [by, by]);
  const [first, second] = receipts.map((receipt) => Object.keys(receipt));
  assert.deepEqual(first, second);
  assert.match(answer.id, /^msg_[0-9a-f-]{36}$/);
});

test("the provider takes as long over a chat as its metadata asks, and has its receipt before that", { timeout: 60_000 }, async () => {
  const provider = await run("recorder"), from = performance.now();
  const answering = fetch(`${provider.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "any", messages: [], metadata: { run: "r", task: "review", delay: "700" } }) });
  while (provider.file("receipts.jsonl") === "") await new Promise((resolve) => setTimeout(resolve, 10));
  const kept = performance.now() - from;
  await (await answering).json();
  const took = performance.now() - from;
  assert.ok(took >= 690 && kept < took - 200, `the receipt after ${kept} ms, the answer after ${took} ms`);
});

// The agent

/** One agent on its own, against the real service and a provider that counts connections. */
async function agent(name: "openai" | "openai-forkallie", over: object = {}, { failing = "", env = {} }: { failing?: string; env?: Record<string, string> } = {}) {
  const ledger = new Ledger(":memory:");
  ledger.expect("r", [{ machine: "mch_a", from: null }]);
  const forkallie = await listen(serve(ledger, { whoIs: async () => ({ id: "mch_a" }), isHost: () => false }));
  const asked: string[] = [];
  let connections = 0;
  const server = createServer({ keepAliveTimeout: 60_000 }, async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { model, metadata: { task } } = JSON.parse(body) as { model: string; metadata: { task: string } };
    asked.push(task);
    if (task === failing) return void response.writeHead(500).end("{}");
    response.setHeader("content-type", "application/json").end(JSON.stringify({ id: `msg_${asked.length}`, object: "chat.completion", created: 1, model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "the-answer" } }] }));
  }).on("connection", () => connections++);
  const guest = await run("library", { "config.json": JSON.stringify({ run: "r", agent: name, checkpoint: "between", flush: false, provider: `${await listen(server)}/v1`, forkallie, ...over }) }, env);
  const until = async (wanted: string): Promise<{ phase: string; failure?: string; answers: string[]; marker: string }> => {
    for (;;) {
      const said = await (await fetch(guest.url)).json() as Awaited<ReturnType<typeof until>>;
      if (said.phase === wanted || said.phase === "failed") return said;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const release = (): Promise<unknown> => fetch(guest.url, { method: "POST" }).then((answer) => answer.text());
  const spans = (): OtlpSpan[] => ledger.deliveries(["mch_a"]).flatMap(({ otlp }) => (JSON.parse(otlp) as OtlpTraces).resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans)));
  return { ledger, asked, until, release, spans, end: guest.end, connections: () => connections };
}
const valueOf = (span: OtlpSpan, key: string): unknown => span.attributes?.find((one) => one.key === key)?.value["stringValue"];
const callsIn = (spans: OtlpSpan[]): OtlpSpan[] => spans.filter((span) => valueOf(span, "gen_ai.operation.name") === "chat");

for (const name of ["openai", "openai-forkallie"] as const) {
  test(`the ${name} agent stops between its calls, goes on when released, and the library writes a span for each call`, { timeout: 60_000 }, async () => {
    // The variable asks for prompts and answers in the spans. The agent says no.
    const played = await agent(name, {}, { env: { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "span_only" } });
    const waiting = await played.until("barrier");
    assert.deepEqual([waiting.phase, waiting.answers, played.asked], ["barrier", ["msg_1"], ["plan"]]);
    await played.release();
    const done = await played.until("done");
    assert.deepEqual([done.phase, done.answers, played.asked, done.marker], ["done", ["msg_1", "msg_2"], ["plan", "review"], waiting.marker]);
    assert.equal(played.connections(), 2, "each call has a connection of its own");

    const spans = played.spans(), calls = callsIn(spans);
    assert.deepEqual(spans.map((span) => span.name).sort(), ["chat stand-in", "chat stand-in", "invoke_agent", "plan", "review"]);
    assert.deepEqual(calls.map((span) => [valueOf(span, "gen_ai.response.id"), spans.find(({ spanId }) => spanId === span.parentSpanId)?.name]).sort(), [["msg_1", "plan"], ["msg_2", "review"]]);
    assert.equal(new Set(spans.map(({ traceId }) => traceId)).size, 1);
    assert.ok(!/the-answer|gen_ai\.(input|output)\.messages/.test(JSON.stringify(spans)), "no prompt and no answer");

    const { verdict, count, operations, problems } = played.ledger.report("r");
    if (name === "openai") assert.deepEqual([count, operations], [0, []], "it has nothing of Forkallie in it");
    else assert.deepEqual([verdict, count, operations.map(({ response }) => response), problems], ["VERIFIED", 2, ["msg_1", "msg_2"], []]);
    assert.deepEqual(await played.end(), [0, null], "it ends by itself on SIGTERM");
  });

  test(`the ${name} agent sends a call that fails once, and goes on`, { timeout: 60_000 }, async () => {
    const played = await agent(name, {}, { failing: "plan" });
    await played.until("barrier");
    await played.release();
    assert.deepEqual([(await played.until("done")).answers, played.asked], [["msg_2"], ["plan", "review"]]);
    const failed = callsIn(played.spans()).filter((span) => valueOf(span, "gen_ai.response.id") === undefined);
    assert.equal(failed.length, 1);
    assert.ok(valueOf(failed[0]!, "error.type"));
    if (name === "openai-forkallie") assert.deepEqual(played.ledger.report("r").problems.map(({ kind }) => kind), ["uncertain"]);
  });
}

for (const [checkpoint, before] of [["before", 0], ["inflight", 1], ["open", 2], ["after", 2]] as const) {
  test(`the library agent stops at "${checkpoint}" too`, { timeout: 60_000 }, async () => {
    const played = await agent("openai-forkallie", { checkpoint, flush: checkpoint === "after" });
    const { phase, answers } = await played.until("barrier");
    // This provider answers at once, so a call that is under way at the barrier may have ended by the time it is looked at.
    assert.deepEqual([phase, played.asked.length], ["barrier", checkpoint === "inflight" ? 2 : before]);
    assert.ok(answers.length >= before);
    if (checkpoint === "after") assert.deepEqual(played.spans().map((span) => span.name).sort(), ["chat stand-in", "chat stand-in", "plan", "review"], "what has ended is sent before the barrier");
    await played.release();
    assert.equal((await played.until("done")).answers.length, 2);
    assert.equal(played.ledger.report("r").verdict, "VERIFIED");
  });
}
