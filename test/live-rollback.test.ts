// Rollbacks by the live runner, and the checker on what they record. The four cases are really played by `--rollbacks`,
// against Virtax's fake control plane, a real ledger and the real client. Only the machines are made up.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "virtax/testing";
import { ForkTallie, kernelHex } from "../src/client/index.ts";
import { Ledger, type Operation, type Report } from "../src/core/ledger.ts";
import { memoryOf, undoneAnswers, undoneIn, type Memory, type Undone } from "../src/core/memory.ts";
import { text, type Delivery, type OtlpSpan, type OtlpTraces } from "../src/core/otlp.ts";
import { markUndone, repair, toOtlp } from "../src/core/repair.ts";
import { serve, tell } from "../src/service/server.ts";
import { brief, table, verify, wrong } from "../src/verify.ts";

const root = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "forktallie-rollback-"));
const cases = ["once", "twice", "killed", "sleep"] as const;
type Case = (typeof cases)[number];
const verified = cases.filter((what) => what !== "killed"), withReplacement = cases.filter((what) => what !== "sleep");
const servers: Server[] = [];
let closeCluster = async (): Promise<void> => {};
after(async () => {
  await closeCluster();
  for (const server of servers) server.closeAllConnections(), server.close();
  rmSync(scratch, { recursive: true, force: true });
});
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// The machines

/** A call's span under the agent's root, or the root itself, which is open from the start and ends last. */
const spanOf = (under: { traceId: string; spanId: string }, startedAt: number, id?: string): OtlpSpan => ({
  ...under, ...(id === undefined ? { name: "invoke_agent" } : { name: "chat", spanId: kernelHex(8), parentSpanId: under.spanId, attributes: [text("gen_ai.response.id", id)] }),
  startTimeUnixNano: `${startedAt}000000`, endTimeUnixNano: `${Date.now() + 5}000000`,
});
/** The agent in one machine. One that starts from a point is given again all that the first had heard and drawn by then. */
class Guest {
  phase = "starting";
  readonly answers: string[] = [];
  readonly spans: OtlpSpan[] = [];
  readonly heard: { status: number; text: string }[] = [];
  readonly drawn: string[] = [];
  readonly marker: string;
  readonly root: { traceId: string; spanId: string };
  readonly #startedAt = Date.now();
  readonly #client: ForkTallie;
  readonly #call: (task: string) => Promise<string>;
  readonly #deliver: (spans: OtlpSpan[]) => void;
  readonly ready: Promise<void>;

  constructor({ run, machine, ledger, from, receipt, stuck }: { run: string; machine: string; ledger: Ledger; from: Guest["saved"] | undefined; receipt: (task: string) => string; stuck: boolean }) {
    const heard = [...from?.heard ?? []], drawn = [...from?.drawn ?? []];
    this.marker = from?.marker ?? kernelHex(8);
    this.root = from?.root ?? { traceId: kernelHex(16), spanId: kernelHex(8) };
    this.#client = new ForkTallie({ url: "", run, onProblem: (error) => assert.fail(String(error)) }, {
      send: async (path, body) => {
        const answer = heard.shift() ?? { status: 200, text: JSON.stringify(tell(ledger, machine, path, body)) };
        this.heard.push(answer);
        return answer;
      },
      random: (bytes) => (this.drawn.push(drawn.shift() ?? kernelHex(bytes)), this.drawn.at(-1)!),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
    });
    this.#call = async (task) => {
      const id = receipt(task);
      if (task === "review" && stuck) await new Promise(() => {});
      return id;
    };
    this.#deliver = (spans) => ledger.deliver(machine, JSON.stringify({ resourceSpans: [{ resource: { attributes: [text("agent.run", run)] }, scopeSpans: [{ scope: { name: "coding-agent" }, spans }] }] }));
    this.ready = this.#chat("plan", from).then(() => void (this.phase = "barrier"));
  }
  /** What a point keeps of it. */
  get saved() {
    return { heard: [...this.heard], drawn: [...this.drawn], marker: this.marker, root: this.root, answers: [...this.answers], spans: [...this.spans] };
  }
  async #chat(task: string, again?: Guest["saved"]): Promise<void> {
    const id = await this.#client.operation("chat", async () => again?.answers[0] ?? this.#call(task), { input: task, responseId: (answer) => answer });
    this.answers.push(id);
    this.spans.push(again?.spans[0] ?? spanOf(this.root, Date.now(), id));
  }
  async release(): Promise<void> {
    this.phase = "running";
    await this.#chat("review");
    this.#deliver([...this.spans, { ...spanOf(this.root, this.#startedAt), endTimeUnixNano: `${process.hrtime.bigint()}` }]);
    await this.#client.close();
    this.phase = "done";
  }
}

/** Every call the control plane got while the four cases were played, with the machine it was about. */
const calls: { method: string; machine: string }[] = [];
/** How often the receipts had been read when each report was asked for, by run. */
const readBefore: { run: string; reads: number }[] = [];
/** What came of killed runs whose second call ended after all: seen by the runner, or only by the ledger. */
const ended: Record<string, unknown> = {};
let printed = "", exit: unknown, counter = 0;
const recorded = join(scratch, "runs");
const folder = (what: Case): string => join(recorded, readdirSync(recorded).find((name) => name.includes(`-rollback-${what}-`)) ?? `no run of ${what}`);

before(async () => {
  const ledger = new Ledger(":memory:"), report = ledger.report.bind(ledger);
  ledger.report = (run) => {
    const id = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find(({ name }) => name === `${run}-provider`)?.id;
    readBefore.push({ run, reads: (cluster.server.calls as unknown as { method: string; request: Record<string, unknown> }[]).filter(({ method, request }) => method === "Fs.Read" && request["machine"] === id).length });
    const said = report(run);
    if (late === "other") for (const operation of said.operations) operation.response &&= "msg_other";
    const open = late === "swapped" && said.operations.find(({ outcome }) => outcome === null);
    if (open) for (const operation of said.operations) if (operation.epoch === open.epoch) operation.seq = 3 - operation.seq;
    return said;
  };
  /** Whether the killed machine's second call ends, and whether its state shows it. */
  let late: "seen" | "unseen" | "swapped" | "other" | undefined;
  process.env["FORKTALLIE_URL"] = await listen(serve(ledger, { whoIs: async () => undefined, isHost: () => true }));
  const guests = new Map<string, Guest>(), points = new Map<string, Guest["saved"]>();
  const cluster = await control({ exec: async ({ machine, command }) => {
    const machines = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()];
    const [, run, what] = /^((?:.*)-rollback-(\w+)-0-\w+)-/.exec(machines.find(({ id }) => id === machine)!.name)!;
    const provider = machines.find(({ name }) => name === `${run}-provider`)!.id;
    // How many receipts there are is all that it says.
    if (machine === provider) return { output: `${Buffer.from(cluster.files(provider).get("/data/receipts.jsonl")?.bytes ?? []).toString().split("\n").length - 1}\n` };
    let guest = guests.get(machine);
    if (!guest) {
      const from = points.get(run!);
      guest = new Guest({ run: run!, machine, ledger, from, stuck: what === "killed" && !from && (!late || late === "swapped" || late === "other"), receipt: (task) => {
        const files = cluster.files(provider), path = "/data/receipts.jsonl", id = `msg_${kernelHex(8)}`;
        files.set(path, { type: "ENTRY_TYPE_FILE", bytes: Buffer.concat([files.get(path)?.bytes ?? Buffer.alloc(0), Buffer.from(`${JSON.stringify({ id, asked: { run, task } })}\n`)]) });
        return id;
      } });
      guests.set(machine, guest);
      await guest.ready;
      points.set(run!, from ?? guest.saved);
    }
    if (/method:\s*"POST"/.test(command.join(" "))) {
      const over = guest.release();
      if (late === "seen" || late === "unseen") await over;
      if (late === "unseen" && machines.find(({ name }) => name === `${run}-source`)!.id === machine) Object.assign(guest, { phase: "running" }), guest.answers.pop();
    }
    const { phase, marker, answers } = guest;
    return { output: JSON.stringify({ phase, pid: 1, wall: Date.now(), marker, startedAt: 1, counter: ++counter, answers }) };
  } });
  closeCluster = () => cluster.close();
  process.env["VIRTAX_API"] = `127.0.0.1:${cluster.server.port}`;
  process.env["VIRTAX_API_KEY"] = "a-test-key";

  // The machines run no bundle, so nothing is built: the runner finds an `npm` that does nothing.
  mkdirSync(join(scratch, "bin"));
  mkdirSync(join(scratch, "dist"));
  writeFileSync(join(scratch, "bin/npm"), "#!/bin/sh\n", { mode: 0o755 });
  for (const bundle of ["guest", "recorder"]) writeFileSync(join(scratch, `dist/${bundle}.mjs`), "// nothing\n");
  const { PATH } = process.env, { argv } = process, { log, error } = console, cwd = process.cwd();
  process.env["PATH"] = `${join(scratch, "bin")}:${PATH}`;
  process.argv = [argv[0]!, "main.ts", "--rollbacks", "--out", recorded];
  process.chdir(scratch);
  console.log = (line: string) => void (printed += `${line}\n`);
  let said = "";
  console.error = (line: string) => void (said += `${line}\n`);
  try {
    await import("../src/live/main.ts");
    exit = process.exitCode;
    const { runExperiment } = await import("../src/live/experiment.ts");
    for (late of ["seen", "unseen", "swapped", "other"] as const) {
      ended[late] = await runExperiment({ agent: "forktallie", checkpoint: "between", children: 0, flush: false, rollback: "killed", directory: join(scratch, "late") }).then(() => "it went on", String);
    }
  } finally {
    Object.assign(console, { log, error });
    process.env["PATH"] = PATH;
    process.argv = argv;
    process.chdir(cwd);
    process.exitCode = 0;
  }
  assert.equal(exit, 0, said);
  for (const { method, request } of cluster.server.calls as unknown as { method: string; request: Record<string, unknown> }[]) calls.push({ method, machine: String(request?.["machine"]) });
});

// A recorded run in memory

interface Awake { marker?: unknown; startedAt?: unknown; counter?: unknown; answers?: string[] }
interface Machine { waiting: Awake; woken?: Awake; id: string; from: string | null; replaces?: string | null; done?: { phase?: string; answers?: unknown }; last?: { phase: string; answers: string[] } }
interface Recording {
  manifest: { run: string; rollback?: unknown; agent: string; checkpoint: string; kill?: unknown; points: { rolledBackMs: number; stoppedMs?: number }[]; machines: Machine[] };
  ledger: Report; deliveries: Delivery[]; receipts: { id: string }[]; undone: { undone: Undone; memory: Record<string, Memory> } | null; traces: OtlpTraces;
}
const load = (what: Case): Recording => {
  const file = (name: string): string => readFileSync(join(folder(what), name), "utf8"), json = (name: string) => JSON.parse(file(name));
  return {
    manifest: json("manifest.json"), ledger: json("ledger.json"), deliveries: json("deliveries.json"), undone: json("undone.json"), traces: json("traces.json"),
    receipts: file("receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line) as { id: string }),
  };
};
let made = 0;
const save = (run: Recording): string => {
  const directory = join(scratch, `copy-${++made}`);
  mkdirSync(directory);
  for (const name of ["manifest", "ledger", "deliveries", "undone", "traces"] as const) if (run[name] !== null) writeFileSync(join(directory, `${name}.json`), JSON.stringify(run[name]));
  writeFileSync(join(directory, "receipts.jsonl"), run.receipts.map((receipt) => `${JSON.stringify(receipt)}\n`).join(""));
  return directory;
};
/** Makes all that ForkTallie says agree with its report again, so that only the other evidence can show a change. */
const agree = (run: Recording): void => {
  const lineage = new Map(run.manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])));
  run.traces = toOtlp(markUndone(repair(run.deliveries, lineage), undoneAnswers(run.ledger)));
  run.undone = { undone: undoneIn(run.ledger), memory: Object.fromEntries(run.manifest.machines.map(({ id }) => [id, memoryOf(run.ledger, id)])) };
};
const judge = (what: Case, change: (run: Recording) => void): string | undefined => {
  const run = load(what), before = JSON.stringify(run);
  change(run);
  assert.notEqual(JSON.stringify(run), before, `control: the change did nothing to ${what}`);
  try {
    return wrong(verify(save(run)));
  } catch (error) {
    return `unreadable: ${String(error)}`;
  }
};
const noticed = (name: string, change: (run: Recording) => void, which: readonly Case[] = cases): void => {
  for (const what of which) test(`${name} is noticed: ${what}`, () => assert.notEqual(judge(what, change), undefined));
};
const spans = (traces: OtlpTraces): OtlpSpan[] => traces.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans));
const isMark = ({ key }: { key: string }): boolean => key === "forktallie.undone";
const marked = (traces: OtlpTraces): OtlpSpan[] => spans(traces).filter(({ attributes }) => attributes?.some(isMark));
const answerOf = (span: OtlpSpan): unknown => span.attributes?.find(({ key }) => key === "gen_ai.response.id")?.value["stringValue"];
const mark = (span: OtlpSpan): void => void span.attributes!.push({ key: "forktallie.undone", value: { boolValue: true } });
const last = <Item>(list: readonly Item[]): Item => list.at(-1)!;
const own = (machine: Machine): string[] => machine.done!.answers as string[];
const listed = ({ undone }: Recording): Operation[] => {
  assert.ok(undone?.undone.sure, "control: there is a list");
  return undone.undone.undone;
};

// M1

for (const agent of ["stock", "forktallie"] as const) {
  test(`M1: the ${agent} agent tells the answers that it has in its own memory, in order`, { timeout: 60_000 }, async () => {
    const directory = mkdtempSync(join(scratch, "guest-")), bundle = join(directory, "guest.mjs"), served: string[] = [];
    execFileSync(join(root, "node_modules/.bin/esbuild"), ["src/guest/workload.ts", "--bundle", "--platform=node", "--target=node24", "--format=esm", "--log-level=error", `--outfile=${bundle}`,
      "--banner:js=import{createRequire}from'node:module';const require=createRequire(import.meta.url);"], { cwd: root });
    const ledger = new Ledger(":memory:");
    ledger.expect("r", [{ machine: "mch_a", from: null }]);
    const forktallie = await listen(serve(ledger, { whoIs: async () => ({ id: "mch_a" }), isHost: () => false }));
    const provider = await listen(createServer((_, response) => void response.end(JSON.stringify({ id: served[served.push(`msg_${served.length + 1}`) - 1] }))));
    // Its configuration and its port are those of a machine of its own, so both are put elsewhere.
    writeFileSync(join(directory, "elsewhere.mjs"), `import fs from "node:fs"; import { Server } from "node:net"; import { syncBuiltinESMExports } from "node:module";
      const read = fs.readFileSync, listen = Server.prototype.listen;
      fs.readFileSync = (path, ...rest) => path === "/app/config.json" ? ${JSON.stringify(JSON.stringify({ run: "r", agent, checkpoint: "between", flush: false, provider, forktallie }))} : read(path, ...rest);
      Server.prototype.listen = function () { return listen.call(this, 0, "127.0.0.1", () => console.log(this.address().port)); };
      syncBuiltinESMExports();`);
    const guest = spawn(process.execPath, ["--import", join(directory, "elsewhere.mjs"), bundle], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise<string>((resolve) => guest.stdout.once("data", (line) => resolve(String(line).trim())));
      const state = async (wanted: string): Promise<{ phase: string; answers: string[] }> => {
        for (;;) {
          const said = await (await fetch(`http://127.0.0.1:${port}/`)).json() as { phase: string; answers: string[] };
          if (said.phase === wanted || said.phase === "failed") return said;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      assert.deepEqual((await state("barrier")).answers, ["msg_1"]);
      await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
      const done = await state("done");
      assert.deepEqual([done.phase, done.answers, served], ["done", ["msg_1", "msg_2"], ["msg_1", "msg_2"]]);
      // By its own handler: a process that the signal ends has no exit code, and a machine's first process is not ended by it.
      const ended = new Promise((resolve) => guest.once("exit", (code, signal) => resolve([code, signal])));
      guest.kill("SIGTERM");
      assert.deepEqual(await ended, [0, null]);
    } finally {
      guest.kill();
    }
  });
}

test("the recorder ends by itself on SIGTERM too", { timeout: 60_000 }, async () => {
  const anyPort = `data:text/javascript,import{Server}from"node:net";const listen=Server.prototype.listen;Server.prototype.listen=function(){return listen.call(this,0,"127.0.0.1",()=>console.log("up"))}`;
  const recorder = spawn(process.execPath, ["--import", anyPort, join(root, "src/live/recorder.ts")], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => recorder.stdout.once("data", resolve));
  const ended = new Promise((resolve) => recorder.once("exit", (code, signal) => resolve([code, signal])));
  recorder.kill("SIGTERM");
  assert.deepEqual(await ended, [0, null]);
});

// M2 to M4: what the runner did and recorded

const shown = { once: "rolled back once", twice: "rolled back twice", killed: "killed, rolled back", sleep: "slept and woken" };
const wanted = { once: [2, 3, "VERIFIED", 1], twice: [3, 4, "VERIFIED", 2], killed: [2, 3, "UNVERIFIED", null], sleep: [1, 2, "VERIFIED", 0] } as const;
for (const what of cases) {
  test(`M2, M5: the runner's own record of ${what} is right, with the machines, receipts, verdict and undone calls that are due`, () => {
    const row = verify(folder(what));
    assert.equal(wrong(row), undefined);
    assert.deepEqual([row.machines, row.receipts, row.ledgerVerdict, row.undone], wanted[what]);
    assert.equal(row.remembered, 2);
  });
  test(`M3: the record of ${what} has its case, who replaced whom, each machine's own memory and undone.json`, () => {
    const run = load(what), { machines } = run.manifest;
    assert.equal(run.manifest.rollback, what);
    assert.deepEqual(machines.map(({ from, replaces }) => [from, replaces]), machines.map((_, index) => (index === 0 ? [null, null] : [machines[0]!.id, machines[index - 1]!.id])));
    assert.deepEqual(machines.map(({ done, last }) => ((done ?? last)!.answers as string[]).length), what === "killed" ? [1, 2] : machines.map(() => 2));
    assert.deepEqual(Object.keys(run.undone!.memory), machines.map(({ id }) => id));
    assert.equal(marked(run.traces).length, wanted[what][3] ?? 0);
  });
  test(`M2: ${what} stops each machine when it should, and cleans up`, () => {
    const { machines } = load(what).manifest, ids = machines.map(({ id }) => id);
    const its = calls.filter(({ machine }) => ids.includes(machine)).map(({ method, machine }) => `${method.replace("Machine.", "")} ${ids.indexOf(machine)}`).filter((call) => /^(Capture|Stop|Hibernate|Wake|Remove) /.test(call));
    const played = its.slice(0, its.findIndex((call) => call.startsWith("Remove")));
    // The last machine is stopped by the cleanup only.
    const expected = { once: ["Capture 0", "Stop 0", "Stop 1"], twice: ["Capture 0", "Stop 0", "Stop 1", "Stop 2"], killed: ["Capture 0", "Stop 0", "Stop 1"], sleep: ["Hibernate 0", "Wake 0", "Stop 0"] };
    assert.deepEqual(played, expected[what]);
    assert.equal(its.filter((call) => call.startsWith("Remove")).length, ids.length);
  });
}

test("M3: each rollback says how long it took, and how long the stop without force did", () => {
  const timed = (what: Case) => load(what).manifest.points.map(({ rolledBackMs, stoppedMs }) => [typeof rolledBackMs, typeof stoppedMs]);
  assert.deepEqual(cases.map(timed), [[["number", "number"]], [["number", "number"], ["number", "number"]], [["number", "undefined"]], []]);
});

test("M4: the runner's table is the checker's, with a line for each case", () => {
  assert.ok(printed.includes(table(cases.map((what) => verify(folder(what))))));
});

test("M5: both tables show each case and the undone calls, and leave them empty where there is no list", () => {
  const rows = cases.map((what) => verify(folder(what)));
  const full = table(rows).split("\n").map((line) => line.split("|").map((cell) => cell.trim()));
  assert.equal(full[0]!.at(-2), "Undone");
  assert.deepEqual(full.slice(2).map((line) => [line[2], line.at(-2)]), cases.map((what) => [`between, ${shown[what]}`, String(wanted[what][3] ?? "")]));
  const lines = brief(rows).split("\n");
  assert.match(lines[0]!, /Undone$/);
  cases.forEach((what, index) => assert.match(lines[index + 1]!, new RegExp(`between, ${shown[what]} .*VERIFIED${what === "killed" ? "" : ` +${wanted[what][3]}`}$`)));
  // Beside the longest capture there is, too.
  const killed = { ...rows[0]!, rollback: null, kill: "service killed at 4000 ms", delivered: 10_000, ids: 10_000 };
  assert.deepEqual(brief([...rows, killed]).split("\n").filter((line) => line.length > 100), []);
});

test("M2: a rollback goes with nothing else, and nothing is made then", async () => {
  const { runExperiment } = await import("../src/live/experiment.ts");
  const plain = { agent: "forktallie", checkpoint: "between", children: 0, flush: false, directory: join(scratch, "none"), rollback: "once" } as const;
  for (const other of [{ agent: "stock" }, { checkpoint: "open" }, { flush: true }, { nested: true }, { kill: { what: "fork", after: 0 } }, { program: "x" }] as const) {
    await assert.rejects(runExperiment({ ...plain, ...other }), /a rollback takes the forktallie agent/);
  }
  assert.ok(!existsSync(plain.directory));
});

// M5: each break

test("control: a run is still right once it is copied, and once its lists are made again", () => {
  for (const what of cases) {
    const run = load(what);
    assert.equal(wrong(verify(save(run))), undefined);
    const before = structuredClone(run);
    agree(run);
    assert.deepEqual(JSON.parse(JSON.stringify(run)), before);
  }
});

noticed("a receipt too few", ({ receipts }) => void receipts.pop());
noticed("a receipt too many", ({ receipts }) => void receipts.push({ ...receipts[0]!, id: "msg_more" }));
noticed("UNVERIFIED in place of VERIFIED", (run) => {
  Object.assign(run.ledger, { verdict: "UNVERIFIED", problems: [{ kind: "unclosed", detail: `${run.ledger.epochs[0]!.id} has not said it is done` }] });
  agree(run);
}, verified);
noticed("VERIFIED in place of UNVERIFIED", (run) => {
  Object.assign(run.ledger, { verdict: "VERIFIED", problems: [] });
  agree(run);
}, ["killed"]);

noticed("an answer that a machine does not have, in its memory", ({ manifest }) => void own(last(manifest.machines)).push("msg_more"));
noticed("an answer missing from a machine's memory", ({ manifest }) => void own(last(manifest.machines)).pop());
noticed("an answer twice in a machine's memory", ({ manifest }) => void (own(last(manifest.machines))[1] = own(last(manifest.machines))[0]!));
noticed("another machine's answer in place of its own", ({ manifest }) => void (own(last(manifest.machines))[1] = own(manifest.machines[0]!)[1]!), ["once", "twice"]);
noticed("another answer in the memory of a machine that was replaced", ({ manifest }) => void own(manifest.machines[0]!).pop(), ["once", "twice"]);
noticed("a machine that does not say what it remembers", ({ manifest }) => void delete last(manifest.machines).done!.answers);
noticed("a memory that is no list", ({ manifest }) => void (last(manifest.machines).done!.answers = "msg"));

// Everything ForkTallie says agrees here. Only the machines' own word shows that the ledger is wrong.
noticed("a ledger that gives the replacement what the first machine did after the point", (run) => {
  last(run.ledger.epochs).at = 2;
  agree(run);
}, ["once", "twice"]);
noticed("a ledger that forgets what the replacement had from before the point", (run) => {
  last(run.ledger.epochs).at = 0;
  agree(run);
}, ["once", "twice"]);
noticed("a ledger that does not know of the replacement", (run) => {
  for (const machine of run.ledger.machines) machine.replaces = null;
  agree(run);
}, withReplacement);

noticed("no undone.json", (run) => void (run.undone = null));
noticed("a call taken out of undone.json", (run) => void listed(run).pop(), ["once", "twice"]);
noticed("a call too many in undone.json", (run) => void listed(run).push(run.ledger.operations[0]!), verified);
noticed("another memory in undone.json", ({ undone }) => {
  const memory = Object.values(undone!.memory)[0]!;
  assert.ok(memory.sure);
  memory.remembered.pop();
}, verified);
noticed("a machine missing from undone.json", ({ undone, manifest }) => void delete undone!.memory[manifest.machines[0]!.id]);
noticed("a list where nobody can know", ({ undone }) => void (undone!.undone = { sure: true, undone: [] }), ["killed"]);

noticed("a mark removed", ({ traces }) => {
  const span = marked(traces)[0]!;
  span.attributes = span.attributes!.filter((attribute) => !isMark(attribute));
}, ["once", "twice"]);
noticed("a mark on a call that a standing machine remembers", ({ traces }) => mark(spans(traces).find((span) => !marked(traces).includes(span))!));
noticed("a mark on another call in place of the right one", ({ traces }) => {
  const [right] = marked(traces), other = spans(traces).find((span) => !span.attributes!.some(isMark))!;
  right!.attributes!.pop();
  mark(other);
}, ["once", "twice"]);

noticed("a rollback that is not one", ({ manifest }) => void (manifest.rollback = "thrice"));
noticed("a rollback that is null", ({ manifest }) => void (manifest.rollback = null));
noticed("a rollback without its case", ({ manifest }) => void delete manifest.rollback, withReplacement);
for (const other of cases) noticed(`the case ${other} in place of its own`, ({ manifest }) => void (manifest.rollback = other), cases.filter((what) => what !== other));
noticed("a machine that says it replaced none", ({ manifest }) => void (last(manifest.machines).replaces = null), withReplacement);
noticed("a machine that says it replaced another one", ({ manifest }) => void (last(manifest.machines).replaces = manifest.machines[0]!.id), ["twice"]);
noticed("a replacement that was made from the one before it", ({ manifest }) => void (last(manifest.machines).from = manifest.machines[1]!.id), ["twice"]);
noticed("a kill beside the rollback", ({ manifest }) => void (manifest.kill = { what: "service", after: 0 }));
noticed("a rollback at another checkpoint", ({ manifest }) => void (manifest.checkpoint = "open"));

noticed("a sleep without the state after it", ({ manifest }) => void delete manifest.machines[0]!.woken, ["sleep"]);
for (const key of ["marker", "startedAt", "counter"] as const) {
  noticed(`a machine that woke without its ${key}`, ({ manifest }) => void delete manifest.machines[0]!.woken![key], ["sleep"]);
  noticed(`a ${key} that is missing before the sleep and after it`, ({ manifest: { machines: [one] } }) => void (delete one!.waiting[key], delete one!.woken![key]), ["sleep"]);
}
noticed("a machine that woke with another marker", ({ manifest }) => void (manifest.machines[0]!.woken!.marker = "another"), ["sleep"]);
noticed("a machine that started again in its sleep", ({ manifest }) => void (manifest.machines[0]!.woken!.startedAt = 2), ["sleep"]);
noticed("a counter that went back in the sleep", ({ manifest: { machines: [one] } }) => void (one!.woken!.counter = (one!.waiting.counter as number) - 1), ["sleep"]);
test("M5: a counter that stood still in the sleep is right", () =>
  assert.equal(judge("sleep", ({ manifest: { machines: [one] } }) => void (one!.woken!.counter = one!.waiting.counter)), undefined));

noticed("a killed machine that was done", ({ manifest }) => void (manifest.machines[0]!.done = { phase: "done", answers: manifest.machines[0]!.last!.answers }), ["killed"]);
noticed("no problem that says why", ({ ledger }) => void (ledger.problems = []), ["killed"]);
noticed("only a problem with another machine", (run) => {
  run.ledger.problems = [{ kind: "unclosed", detail: `${last(run.ledger.epochs).id} has not said it is done` }];
  agree(run);
}, ["killed"]);
noticed("a missing span of a machine that was not killed", (run) => {
  const gone = own(last(run.manifest.machines))[1];
  for (const { otlp } of run.deliveries) for (const { scopeSpans } of otlp.resourceSpans) for (const scope of scopeSpans) scope.spans = scope.spans.filter((span) => answerOf(span) !== gone);
  agree(run);
}, cases);
noticed("a call of the replacement missing from the ledger", (run) => {
  const gone = own(last(run.manifest.machines))[1];
  run.ledger.operations = run.ledger.operations.filter(({ response }) => response !== gone);
  run.ledger.count--;
  agree(run);
}, ["killed"]);

noticed("an answer in the ledger that no receipt has", ({ ledger }) => void (ledger.operations.find(({ response }) => response === null)!.response = "msg_more"), ["killed"]);
noticed("a count that is not that of the operations", ({ ledger }) => void ledger.count--, ["killed"]);
noticed("an operation counted twice", ({ ledger }) => void (ledger.count = ledger.operations.push(structuredClone(ledger.operations[0]!))), ["killed"]);
noticed("a repaired call without its answer", (run) => {
  const { spans: its } = run.deliveries[0]!.otlp.resourceSpans[0]!.scopeSpans[0]!;
  its.push({ ...structuredClone(its[0]!), spanId: "00000000000000aa", attributes: [] });
  agree(run);
}, ["killed"]);

test("M5: a killed machine's last call may lack its span", () => {
  const run = load("killed"), answered = new Set(spans(run.traces).map(answerOf));
  assert.equal(run.receipts.filter(({ id }) => !answered.has(id)).length, 1, "control: one span is missing");
  assert.equal(wrong(verify(folder("killed"))), undefined);
});

test("M5: a plain run that tells what its machines remember is checked too, and needs no undone.json", () => {
  const plain = (change: (run: Recording) => void = () => {}): string | undefined => judge("once", (run) => {
    unnamed(run);
    for (const machine of [...run.manifest.machines, ...run.ledger.machines]) machine.replaces = null;
    agree(run);
    run.undone = null;
    change(run);
  });
  assert.equal(plain(), undefined);
  assert.notEqual(plain(({ manifest }) => void own(manifest.machines[1]!).pop()), undefined);
  assert.equal(plain(({ manifest }) => manifest.machines.forEach((machine) => { delete machine.replaces; delete machine.done!.answers; })), undefined, "as it was recorded before");
});

// Spec O: what a review found that the checker took on trust

/** Without its case, and without the case in its name. */
const unnamed = ({ manifest }: Recording): void => {
  delete manifest.rollback;
  manifest.run = manifest.run.replace(/-rollback-\w+/, "");
};
const spansFrom = ({ deliveries }: Recording, id: string): OtlpSpan[] => deliveries.filter(({ machine }) => machine === id).flatMap(({ otlp }) => spans(otlp));
const without = (run: Recording, id: string, unwanted: (span: OtlpSpan) => boolean): void => {
  for (const { machine, otlp } of run.deliveries) if (machine === id) for (const { scopeSpans } of otlp.resourceSpans) for (const scope of scopeSpans) scope.spans = scope.spans.filter((span) => !unwanted(span));
};
const isRoot = ({ parentSpanId }: OtlpSpan): boolean => !parentSpanId;

test("O1: no receipt is read before the ledger, the memories and the undone calls are written", () => {
  for (const what of cases) {
    const reads = readBefore.filter(({ run }) => run.includes(`-rollback-${what}-`)).map((one) => one.reads);
    assert.ok(reads.length > 0, "control: the report was asked for");
    assert.deepEqual([...new Set(reads)], [0], what);
  }
});

test("O2: the runner fails a killed run whose second call had ended, by the machine's state or by the ledger", () => {
  assert.match(String(ended["seen"]), /had ended before the machine was stopped/);
  // As the ledger would have it if the first call were never settled and the second one were.
  assert.match(String(ended["swapped"]), /had ended, or was never claimed, when the machine was stopped/);
  assert.match(String(ended["other"]), /had ended, or was never claimed, when the machine was stopped/);
  assert.match(String(ended["unseen"]), /had ended, or was never claimed, when the machine was stopped/);
});

const settleFirst = (run: Recording): void => {
  const operation = run.ledger.operations.find(({ outcome }) => outcome === null)!, known = new Set(run.ledger.operations.map(({ response }) => response));
  Object.assign(operation, { outcome: "ok", response: run.receipts.find(({ id }) => !known.has(id))!.id });
  run.ledger.problems = run.ledger.problems.filter(({ kind }) => kind === "unclosed");
  agree(run);
};
noticed("O2: a kill after the second call had ended", (run) => {
  settleFirst(run);
  run.manifest.machines[0]!.last!.answers.push(run.receipts[1]!.id);
}, ["killed"]);
noticed("O2: a second call that ended by the ledger only", settleFirst, ["killed"]);
noticed("O2: a second call that ended by the machine only", (run) => void run.manifest.machines[0]!.last!.answers.push(run.receipts[1]!.id), ["killed"]);
noticed("O2: a killed machine without its last state", ({ manifest }) => void delete manifest.machines[0]!.last, ["killed"]);
for (const phase of ["barrier", "done", "failed"]) noticed(`O2: a killed machine that was last seen in the phase ${phase}`, ({ manifest }) => void (manifest.machines[0]!.last!.phase = phase), ["killed"]);
noticed("O2: a killed machine that remembers nothing", ({ manifest }) => void (manifest.machines[0]!.last!.answers = []), ["killed"]);
noticed("O2: a killed machine that remembers another call only", ({ manifest, receipts }) => void (manifest.machines[0]!.last!.answers = [receipts[1]!.id]), ["killed"]);
noticed("O2: a second call that was never claimed", (run) => {
  run.ledger.operations = run.ledger.operations.filter(({ outcome }) => outcome !== null);
  run.ledger.count--;
  agree(run);
}, ["killed"]);
noticed("O2: a second call that failed", (run) => {
  run.ledger.operations.find(({ outcome }) => outcome === null)!.outcome = "error";
  agree(run);
}, ["killed"]);

noticed("O3: the replacement's last delivery given to the machine it replaced", (run) => {
  const one = last(run.manifest.machines);
  run.deliveries.findLast(({ machine }) => machine === one.id)!.machine = one.replaces!;
  agree(run);
}, withReplacement);
noticed("O3: a machine without its root span", (run) => {
  without(run, last(run.manifest.machines).id, isRoot);
  agree(run);
});
noticed("O3: a machine that was replaced, without its root span", (run) => {
  without(run, run.manifest.machines[0]!.id, isRoot);
  agree(run);
}, ["once", "twice"]);
noticed("O3: a machine's own call that only another machine delivered", (run) => {
  const [first, one] = [run.manifest.machines[0]!.id, last(run.manifest.machines)], id = own(one)[1];
  const span = spansFrom(run, one.id).find((each) => answerOf(each) === id)!;
  without(run, one.id, (each) => each === span);
  run.deliveries.push({ ...structuredClone(run.deliveries[0]!), machine: first, otlp: { resourceSpans: [{ ...run.deliveries[0]!.otlp.resourceSpans[0]!, scopeSpans: [{ spans: [span] }] }] } });
  agree(run);
}, withReplacement);
test("O3: a span that was over before the point may come from one machine only", () => {
  for (const what of ["once", "twice"] as const) assert.equal(judge(what, (run) => {
    const id = own(run.manifest.machines[0]!)[0];
    without(run, last(run.manifest.machines).id, (span) => answerOf(span) === id);
    agree(run);
  }), undefined);
});

/** Marks as some delivery would bring them, in the traces as well, whether or not repair lets them through. */
const deliver = (run: Recording, attributes: NonNullable<OtlpSpan["attributes"]>, value = true): void => {
  attributes.push({ key: "a mark", value: { boolValue: value } });
  agree(run);
  for (const file of ["deliveries", "traces"] as const) run[file] = JSON.parse(JSON.stringify(run[file]).replaceAll('"a mark"', '"forktallie.undone"'));
};
noticed("O4: a mark that was delivered on a call that a standing machine remembers", (run) => {
  const one = last(run.manifest.machines);
  deliver(run, spansFrom(run, one.id).find((span) => answerOf(span) === own(one)[1])!.attributes!);
});
noticed("O4: a mark that was delivered on an undone call, beside the right one", (run) => {
  const { response, machine } = listed(run)[0]!;
  deliver(run, spansFrom(run, machine).find((span) => answerOf(span) === response)!.attributes!);
}, ["once", "twice"]);
noticed("O4: a mark that was delivered on a root span", (run) => {
  const root = spansFrom(run, last(run.manifest.machines).id).find(isRoot)!;
  deliver(run, root.attributes = [], false);
});
noticed("O4: a mark that was delivered on the resource", (run) => {
  deliver(run, last(run.deliveries).otlp.resourceSpans[0]!.resource!.attributes!);
});

/** Each leaves one thing that tells of a rollback or a sleep, in a run that is otherwise a plain one. */
const clues: Record<string, { keep: (from: Recording, to: Recording) => void; which: readonly Case[] }> = {
  "undone.json": { keep: (from, to) => void (to.undone = { undone: undoneIn(to.ledger), memory: Object.fromEntries(from.manifest.machines.map(({ id }) => [id, memoryOf(to.ledger, id)])) }), which: verified },
  "a machine with replaces": { keep: (from, to) => to.manifest.machines.forEach((machine, index) => { machine.replaces = from.manifest.machines[index]!.replaces!; }), which: ["once", "twice"] },
  "a woken state": { keep: (from, to) => void (to.manifest.machines[0]!.woken = from.manifest.machines[0]!.woken!), which: ["sleep"] },
  "a last state": { keep: (_, to) => void (to.manifest.machines[0]!.last = { phase: "running", answers: [] }), which: verified },
  "its name": { keep: (from, to) => void (to.manifest.run = from.manifest.run), which: verified },
};
const plainly = (run: Recording): void => {
  unnamed(run);
  for (const machine of run.manifest.machines) delete machine.woken, delete machine.last, machine.replaces = null;
  for (const machine of run.ledger.machines) machine.replaces = null;
  agree(run);
  run.undone = null;
};
test("O5: control: a run with no trace of a rollback is a plain one", () => {
  for (const what of verified) assert.equal(judge(what, plainly), undefined, what);
});
for (const [clue, { keep, which }] of Object.entries(clues)) noticed(`O5: ${clue} in a run without its case`, (run) => {
  const from = structuredClone(run);
  plainly(run);
  keep(from, run);
}, which);
noticed("O5: a rollback without its case, and a sleep without its state after it", ({ manifest }) => {
  delete manifest.rollback;
  for (const machine of manifest.machines) delete machine.woken;
});

const unsettled = ({ ledger }: Recording): Operation => ledger.operations.find(({ outcome }) => outcome === null)!;
noticed("O8: a first operation that is the one left open", (run) => {
  const open = unsettled(run), other = run.ledger.operations.find(({ epoch, seq }) => epoch === open.epoch && seq === 1)!;
  [open.seq, other.seq] = [other.seq, open.seq];
  agree(run);
}, ["killed"]);
noticed("O8: an open operation in the replacement's epoch", (run) => {
  unsettled(run).epoch = last(run.ledger.epochs).id;
  agree(run);
}, ["killed"]);
noticed("O8: an open operation that the replacement made", (run) => {
  unsettled(run).machine = last(run.manifest.machines).id;
  agree(run);
}, ["killed"]);
noticed("O8: an open operation that is the third of its epoch", (run) => {
  unsettled(run).seq = 3;
  agree(run);
}, ["killed"]);
noticed("O8: a first operation with the answer of another call", (run) => {
  const open = unsettled(run), first = run.ledger.operations.find(({ epoch, seq }) => epoch === open.epoch && seq === 1)!, theirs = run.ledger.operations.find(({ epoch }) => epoch !== open.epoch)!;
  [first.response, theirs.response] = [theirs.response, first.response];
  agree(run);
}, ["killed"]);

noticed("O9: another span without a parent in place of the root", (run) => {
  const { id } = last(run.manifest.machines);
  without(run, id, isRoot);
  delete spansFrom(run, id).find((span) => answerOf(span) === own(last(run.manifest.machines))[1])!.parentSpanId;
  agree(run);
});
noticed("O9: a root that has a parent", (run) => {
  spansFrom(run, last(run.manifest.machines).id).find(isRoot)!.parentSpanId = "00000000000000aa";
  agree(run);
});
noticed("O9: a root of another trace than the machine's calls", (run) => {
  spansFrom(run, last(run.manifest.machines).id).find(isRoot)!.traceId = "000000000000000000000000000000aa";
  agree(run);
});

for (const what of cases) test(`O10: the mark's name in a value is no mark: ${what}`, () => assert.equal(judge(what, (run) => {
  spansFrom(run, last(run.manifest.machines).id).find(isRoot)!.attributes = [text("description", "forktallie.undone")];
  agree(run);
}), undefined));

for (const [state, which] of [["waiting", cases], ["woken", ["sleep"]], ["last", ["killed"]]] as const) {
  noticed(`O11: answers in another order in a machine's ${state} state`, ({ manifest, receipts }) => {
    manifest.machines[0]![state]!.answers = [receipts[1]!.id, receipts[0]!.id];
  }, which);
}
noticed("O11: a replacement that waited with answers in another order", ({ manifest, receipts }) => void (last(manifest.machines).waiting.answers = [receipts[1]!.id, receipts[0]!.id]), withReplacement);
test("O11: a state without answers is accepted, as it was recorded before", () => {
  for (const what of verified) assert.equal(judge(what, ({ manifest }) => { for (const { waiting } of manifest.machines) delete waiting.answers; }), undefined, what);
});

noticed("O6: answers in another order than the receipts", ({ manifest }) => void own(last(manifest.machines)).reverse());
noticed("O6: the answers of a machine that was replaced in another order", ({ manifest }) => void own(manifest.machines[0]!).reverse(), ["once", "twice"]);
test("O6: a plain run is held to the order too", () => assert.notEqual(judge("once", (run) => {
  plainly(run);
  own(run.manifest.machines[1]!).reverse();
}), undefined));

// M6

const more = ["the last delivery of the replacement given to the machine it replaced", "the killed machine's last state removed", "the case removed from the manifest"];
const three = ["an undone mark removed", "a call taken out of the list of undone ones", "an answer added to a machine's own memory"];
const tamper = (directory: string) => spawnSync(process.execPath, [join(root, "scripts/tamper.ts"), directory], { encoding: "utf8" });

test("M6: the control breaks a recorded rollback in six more ways, and each is noticed", () => {
  const { status, stdout } = tamper(recorded);
  assert.equal(status, 0, stdout);
  for (const what of [...three, ...more]) assert.match(stdout, new RegExp(`- noticed: ${what} \\(\\d run`));
});

test("M6: with no rollback in the folder the control says nothing of them", () => {
  const { status, stdout } = tamper(join(root, "evidence/2026-12-29-local"));
  assert.equal(status, 0);
  for (const what of [...three, ...more]) assert.ok(!stdout.includes(what));
});

// M7

test("M7: the workflow plays the rollbacks after the matrix in a folder of their own, checks it and keeps it", () => {
  const steps = readFileSync(join(root, ".github/workflows/prove.yml"), "utf8");
  const at = ["--matrix", "--rollbacks --together 1 --out runs/rollbacks", "src/verify.ts runs/rollbacks", "runs/rollbacks/*/*.json", "runs/rollbacks/*/receipts.jsonl"].map((part) => steps.indexOf(part));
  assert.ok(at.every((where, index) => where > (at[index - 1] ?? 0)), String(at));
});
