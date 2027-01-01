// The pairs of live runs that show what a quiet point is worth. The runner really runs, against Virtax's fake control plane,
// the real service and ledger, and the real agent and client. Only the machines and the provider are made up: a machine that
// comes from a point begins anew, and is given again all that the first one had heard and drawn by then.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "virtax/testing";
import { Forkex, kernelHex } from "../src/client/index.ts";
import type { Report } from "../src/core/ledger.ts";
import { Agent, type State } from "../src/guest/quiet.ts";
import { aheadOf, callsAt, check, checkAll, type Kind, type Manifest } from "../src/live/quiet-check.ts";
import { planOf, taskOf, type Plan } from "../src/live/quiet-plan.ts";
import { seal } from "../src/live/seal.ts";
import { closeAll, host, pause, Place } from "./quiet-of.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-pairs-"));
const servers: Server[] = [];
let closeCluster = async (): Promise<void> => {};
after(async () => {
  await closeCluster();
  closeAll();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(scratch, { recursive: true, force: true });
});

// The plans

test("the plan of a pair comes from the seed and its number alone, and asks for a point in the middle of a call", () => {
  assert.deepEqual(planOf("a seed", 7), planOf("a seed", 7));
  const plans = Array.from({ length: 300 }, (_, nth) => planOf("a seed", nth + 1));
  for (const { number, action, calls, during, at } of plans) {
    assert.equal(action, number % 2 === 1 ? "fork" : "rollback");
    assert.ok(calls.length >= 3 && calls.length <= 5);
    for (const { takes, after } of calls) assert.ok(takes >= 500 && takes <= 5_000 && after >= 0 && after <= 800);
    assert.ok(during < calls.length - 1 && !calls.at(-1)!.beside, "a call comes after the point");
    assert.ok(at >= 50 && at <= calls[during]!.takes - 350);
  }
  assert.ok(plans.some(({ calls }) => calls.some(({ beside }) => beside)), "some calls are beside others");
  assert.equal(new Set(plans.map((plan) => JSON.stringify(plan.calls))).size, 300);
  assert.notDeepEqual(planOf("another seed", 7).calls, planOf("a seed", 7).calls);
});
test("a seed gives the plans that it gave when the recordings were made", () => {
  assert.deepEqual(planOf("quiet", 1), {
    number: 1, action: "fork", during: 0, at: 1547,
    calls: [{ after: 0, takes: 2110 }, { after: 296, takes: 4635 }, { after: 274, takes: 1011 }, { after: 291, takes: 700 }, { after: 211, takes: 3197 }],
  });
});

// The agent

test("the agent's program plays its calls beside each other, holds new ones back behind a closed gate, and notes each step", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(scratch, "guest-")), place = await Place.of(), calls = [{ after: 0, takes: 900 }, { after: 100, takes: 500, beside: true }, { after: 50, takes: 60 }];
  await runner.build(directory);
  assert.ok(existsSync(join(directory, "recorder.mjs")));
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += String(part);
    const { task, delay, run } = JSON.parse(body) as { task: string; delay: number; run: string };
    setTimeout(() => response.end(JSON.stringify({ id: `msg-${run}-${task}` })), delay);
  });
  servers.push(provider);
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const config = { run: "r", provider: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/`, forkex: await place.relay("mch_a"), calls };
  // Its configuration and its port are those of a machine of its own, so both are put elsewhere.
  writeFileSync(join(directory, "elsewhere.mjs"), `import fs from "node:fs"; import { Server } from "node:net"; import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync, listen = Server.prototype.listen;
    fs.readFileSync = (path, ...rest) => path === "/app/config.json" ? ${JSON.stringify(JSON.stringify(config))} : read(path, ...rest);
    Server.prototype.listen = function () { return listen.call(this, 0, "127.0.0.1", () => console.log(this.address().port)); };
    syncBuiltinESMExports();`);
  place.declare(["mch_a"]);
  const guest = spawn(process.execPath, ["--import", join(directory, "elsewhere.mjs"), join(directory, "quiet.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const url = `http://127.0.0.1:${await new Promise<string>((resolve) => guest.stdout.once("data", (line) => resolve(String(line).trim())))}/`;
    const state = async (is: (one: State) => boolean): Promise<State> => {
      for (;;) {
        const one = await (await fetch(url)).json() as State;
        if (is(one) || one.phase === "failed") return one;
        await pause(20);
      }
    };
    assert.deepEqual(await state(() => true), { phase: "ready", answers: [], steps: [], problems: [] });
    await fetch(url, { method: "POST" });
    await state(({ steps }) => steps.filter(({ step }) => step === "sent").length === 2);
    assert.equal((await place.close("mch_a")).json.open, 2);
    const waiting = await state(({ steps }) => steps.some(({ step, call }) => step === "asks" && call === "call-3"));
    await pause(300);
    assert.ok(!(await state(() => true)).steps.some(({ step, call }) => step === "sent" && call === "call-3"), "the gate holds it back");
    assert.deepEqual(waiting.steps.map(({ step, call }) => `${step} ${call.slice(-1)}`), ["asks 1", "sent 1", "asks 2", "sent 2", "answered 2", "over 2", "answered 1", "over 1", "asks 3"]);
    assert.equal((await place.open()).json.held, true);
    const done = await state(({ phase }) => phase === "done");
    assert.deepEqual([done.phase, done.answers, done.problems], ["done", ["msg-r-call-2", "msg-r-call-1", "msg-r-call-3"], []]);
    assert.equal(new Set(done.steps.map(({ mark }) => mark)).size, 12);
    assert.deepEqual(place.read(), ["VERIFIED", 3, []]);
  } finally {
    guest.kill();
  }
});

// The runner

interface Snapshot { heard: Map<string, string>; drawn: string[]; state: State; answers: Map<string, string> }
/** The agent in one made-up machine. */
class Guest {
  readonly heard: Map<string, string>;
  readonly drawn: string[] = [];
  readonly answers: Map<string, string>;
  readonly agent: Agent;
  constructor({ run, url, plan, from, provider }: { run: string; url: string; plan: Plan; from: Snapshot | undefined; provider: (task: string, takes: number) => Promise<string> }) {
    this.heard = new Map(from?.heard);
    this.answers = new Map(from?.answers);
    const drawn = [...from?.drawn ?? []], steps = from?.state.steps ?? [], isPast = (): boolean => this.agent.state.steps.length < steps.length;
    const sent = new Set(steps.flatMap(({ step, call }) => (step === "sent" ? [call] : [])));
    const forkex = new Forkex({ url: "", run, waits: true, onProblem: (error) => { this.agent.state.problems.push(String(error)); } }, {
      send: async (path, body, headers) => {
        const key = `${path} ${JSON.parse(body).nonce}`, before = this.heard.get(key);
        if (before !== undefined) return { status: 200, text: before };
        const answer = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json", connection: "close", ...headers }, body }), text = await answer.text();
        if (answer.status === 200 && !("wait" in JSON.parse(text))) this.heard.set(key, text);
        return { status: answer.status, text };
      },
      random: (bytes) => { const one = drawn.shift() ?? kernelHex(bytes); this.drawn.push(one); return one; },
      wait: (ms, idle) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); if (idle) timer.unref(); }),
    });
    this.agent = new Agent({
      calls: plan.calls, forkex, mark: () => steps[this.agent.state.steps.length]?.mark ?? kernelHex(4), wait: (ms) => (isPast() ? Promise.resolve() : pause(ms)),
      send: async (task, takes) => {
        const known = this.answers.get(task);
        if (known !== undefined) return { id: known };
        // It was under way at the point, and a copy has no connection to the provider.
        if (sent.has(task)) { await pause(50); throw new Error("the connection is gone"); }
        const id = await provider(task, takes);
        this.answers.set(task, id);
        return { id };
      },
    });
    if (from) this.agent.begin();
  }
  get saved(): Snapshot { return structuredClone({ heard: this.heard, drawn: this.drawn, state: this.agent.state, answers: this.answers }); }
}
/** A seed whose first two pairs are short and have no calls beside each other, for these would not be played again in the same order. */
const seed = Array.from({ length: 3_000 }, (_, nth) => `test-${nth}`).map((one) => {
  const plans = [planOf(one, 1), planOf(one, 2)];
  return { one, ms: plans.some(({ calls }) => calls.some(({ beside }) => beside)) ? Infinity : Math.max(...plans.map(({ calls }) => calls.reduce((sum, call) => sum + call.after + call.takes, 0))) };
}).reduce((best, next) => (next.ms < best.ms ? next : best)).one;
const out = join(scratch, "pairs");
let place: Place, runner: typeof import("../src/live/quiet.ts"), isOff = false, hasLeft: string[] = [], said = "";
/** Runs whose receipts were read before a report was asked for. */
const readBefore: string[] = [];

before(async () => {
  place = await Place.of();
  place.instead = ({ from, path, method }) => (isOff && from === host && path === "/forkex/gate" && method === "POST" ? { status: 409, body: { error: "points that wait for calls are switched off here with FORKEX_QUIET=0" } } : undefined);
  const guests = new Map<string, Promise<Guest>>(), points = new Map<string, Snapshot>(), urls = new Map<string, Promise<string>>();
  const cluster = await control({ exec: async ({ machine, command }) => {
    const machines = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()], { name } = machines.find(({ id }) => id === machine)!;
    const [, run, kind, number, what] = /^(quiet-(\w+)-(\d+)-\w+)-(.*)$/.exec(name)!, script = command.join(" ");
    const files = cluster.files(machines.find((one) => one.name === `${run}-provider`)!.id), path = "/data/receipts.jsonl", served = (): string => Buffer.from(files.get(path)?.bytes ?? []).toString();
    if (what === "provider") {
      if (script.includes("date")) return { output: `${Date.now()}\n` };
      const task = /"task":"call-\d+"/.exec(script)![0];
      for (;;) {
        const line = served().split("\n").find((one) => one.includes(task));
        if (line !== undefined) return { output: `${line}\n` };
        await pause(5);
      }
    }
    const made = guests.get(machine) ?? (async () => new Guest({
      run: run!, plan: planOf(seed, Number(number)), from: what === "source" ? undefined : points.get(run!), url: await (urls.get(machine) ?? urls.set(machine, place.relay(machine)).get(machine)!),
      provider: async (task, takes) => {
        const id = `msg_${kernelHex(8)}`;
        files.set(path, { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(`${served()}${JSON.stringify({ id, at: new Date().toISOString(), asked: { run, task, delay: takes } })}\n`) });
        await pause(takes);
        return id;
      },
    }))();
    guests.set(machine, made);
    const { agent } = await made;
    if (script.includes("POST")) agent.begin();
    assert.ok(kind);
    return { output: JSON.stringify(agent.state) };
  } });
  closeCluster = () => cluster.close();
  const all = cluster.state["points"] as Map<string, { of: string; labels: Record<string, string> }>, set = all.set.bind(all), running = new Map<string, Guest>();
  all.set = (id, point) => {
    const run = point.labels["forkex.run"]!;
    if (!points.has(run)) points.set(run, running.get(point.of)!.saved);
    return set(id, point);
  };
  const keep = guests.set.bind(guests);
  guests.set = (id, guest) => { void guest.then((one) => running.set(id, one)); return keep(id, guest); };
  const report = place.ledger.report.bind(place.ledger);
  place.ledger.report = (run) => {
    const provider = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find(({ name }) => name === `${run}-provider`)?.id;
    if ((cluster.server.calls as unknown as { method: string; request: Record<string, unknown> }[]).some(({ method, request }) => method === "Fs.Read" && request["machine"] === provider)) readBefore.push(run);
    return report(run);
  };
  Object.assign(process.env, { FORKEX_URL: await place.relay(host), VIRTAX_API: `127.0.0.1:${cluster.server.port}`, VIRTAX_API_KEY: "a-test-key" });
  const dist = join(scratch, "dist");
  mkdirSync(dist);
  for (const program of ["quiet", "recorder"]) writeFileSync(join(dist, `${program}.mjs`), "// nothing\n");
  runner = await import("../src/live/quiet.ts");
  const { error } = console;
  console.error = (line: string) => { said += `${line}\n`; };
  try {
    await runner.playPairs({ pairs: 2, seed, out, dist, together: 4 });
    isOff = true;
    await runner.playRefused({ seed, out, dist });
  } finally {
    console.error = error;
  }
  hasLeft = ["machines", "points", "networks"].flatMap((what) => [...(cluster.state[what] as Map<string, unknown>).keys()]);
});

const kinds = ["without", "quiet"] as const satisfies Kind[], folders = [1, 2].flatMap((number) => kinds.map((kind) => ({ number, kind, folder: join(out, `${number}-${kind}`) })));
const read = (folder: string): Manifest => JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8")) as Manifest;

test("without a quiet point each run ends UNVERIFIED for `uncertain`, with one it ends VERIFIED, and both are right", () => {
  for (const { number, kind, folder } of folders) {
    const one = check(folder, { seed, number, kind });
    assert.deepEqual([one.wrong, one.void, one.noPoint], [undefined, undefined, undefined], `${number}-${kind}`);
    assert.deepEqual([one.verdict, one.duringCall, one.kinds], kind === "quiet" ? ["VERIFIED", false, []] : ["UNVERIFIED", true, ["uncertain"]], `${number}-${kind}`);
    assert.equal(one.receipts, one.count);
  }
  assert.deepEqual(readBefore, [], "the receipts are read after the last report");
});

test("it says how long each quiet point waited, and how long the calls under way still took", () => {
  for (const { number, kind, folder } of folders) {
    const { waitedMs, leftMs } = check(folder, { seed, number, kind }), { calls, during, at } = planOf(seed, number), { point } = read(folder);
    assert.ok(leftMs! < calls[during]!.takes - at + 50 && leftMs! > calls[during]!.takes - at - 500, `${leftMs} ms were left`);
    if (kind === "without") { assert.deepEqual([waitedMs, point!.heldMs], [undefined, undefined]); continue; }
    assert.ok(waitedMs! > leftMs! - 30 && waitedMs! < leftMs! + 1_500, `it waited ${waitedMs} ms, and ${leftMs} ms were left`);
    assert.ok(point!.heldMs! > leftMs! - 200 && point!.heldMs! < point!.answeredMs + 1);
  }
});

test("each pair has one plan, and a copy by its side or a replacement for it", () => {
  for (const { number, kind, folder } of folders) {
    const { plan, machines, outcome, point } = read(folder), [source, other] = machines;
    assert.deepEqual([plan, outcome, machines.length], [planOf(seed, number), "completed", 2], `${number}-${kind}`);
    assert.deepEqual([source!.from, other!.from, other!.replaces, point!.of], [null, source!.id, number === 1 ? null : source!.id, source!.id]);
    assert.deepEqual(readdirSync(folder).sort(), ["ledger.json", "manifest.json", "receipts.jsonl"]);
  }
});

test("with the switch off a quiet point and a quiet fork are refused, nothing is made, and the run is VERIFIED", () => {
  const folder = join(out, "refused"), { refused, machines } = read(folder);
  assert.equal(check(folder, { seed, number: 1, kind: "refused" }).wrong, undefined);
  assert.deepEqual([refused!.points, refused!.copies, machines.length], [0, 0, 1]);
  for (const sentence of [refused!.point, refused!.fork]) assert.match(sentence, /switched off here with FORKEX_QUIET=0/);
  assert.equal((JSON.parse(readFileSync(join(folder, "ledger.json"), "utf8")) as Report).verdict, "VERIFIED");
});

test("nothing is left in the cluster, and each run says in a line how it went", () => {
  assert.deepEqual(hasLeft, []);
  assert.equal(said.trim().split("\n").length, 5, said);
  assert.match(said, /2-quiet: VERIFIED, waited \d+ ms, /);
});

test("the same command again plays only what is missing, and another seed or number is refused", async () => {
  const folder = mkdtempSync(join(scratch, "again-"));
  cpSync(out, folder, { recursive: true });
  const before = readFileSync(join(folder, "1-quiet/manifest.json"), "utf8");
  await runner.playPairs({ pairs: 2, seed, out: folder });
  assert.equal(readFileSync(join(folder, "1-quiet/manifest.json"), "utf8"), before);
  await assert.rejects(runner.playPairs({ pairs: 2, seed: "another", out: folder }), /2 pairs of the seed/);
  await assert.rejects(runner.playPairs({ pairs: 3, seed, out: folder }), /2 pairs of the seed/);
  await assert.rejects(runner.play({ seed, number: 1, kind: "quiet", folder: join(folder, "1-quiet") }), /EEXIST/);
});

test("when the programs for the machines are missing, a run is void and says why, and five in a row end the command", async () => {
  const folder = join(scratch, "failing"), { error } = console;
  console.error = () => {};
  try {
    await assert.rejects(runner.playPairs({ pairs: 9, seed, out: folder, together: 1, dist: join(scratch, "nowhere") }), /5 runs failed one after the other/);
  } finally {
    console.error = error;
  }
  const { text, wrong, checked } = checkAll(folder);
  assert.deepEqual([checked.length, checked.filter(({ void: reason }) => reason?.includes("recorder.mjs")).length], [5, 5]);
  assert.ok(wrong > 0, "the others were not played");
  assert.match(text, /\| void \|/);
});

// The checker

test("the checker says the same again from the files alone, as a command, with the numbers in words", () => {
  const { status, stdout } = spawnSync(process.execPath, ["--no-warnings", join(root, "src/live/quiet-check.ts"), out], { encoding: "utf8", env: { PATH: "" } });
  assert.equal(stdout.trim(), checkAll(out).text);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /Without `quiet`: 2 runs played, 0 void, 0 that got no point\n {2}VERIFIED 0, UNVERIFIED 2, and 2 of those for `uncertain`\n {2}the count was right in 2, the point was saved during a call in 2/);
  assert.match(stdout, /With `quiet`: 2 runs played, 0 void, 0 that got no point\n {2}VERIFIED 2, UNVERIFIED 0, and 0 of those for `uncertain`/);
  assert.match(stdout, /A quiet point waited \d\.\d\d s in the median and \d\.\d\d s at the longest/);
  assert.match(stdout, /With FORKEX_QUIET=0: every quiet point was refused, nothing was saved or made, and the run ended VERIFIED with the count 3, right/);
  assert.match(stdout, /5 recordings checked, 0 wrong$/m);
});

interface Files { manifest: Manifest; ledger: Report; receipts: { id: string }[] }
let made = 0;
/** What the checker says of a recording that was changed. Its files fit its manifest again, unless `sealed` is false. */
function changed(name: string, change: (files: Files) => void, sealed = true): ReturnType<typeof check> {
  const from = join(out, name), folder = join(scratch, `changed-${++made}`), [number = "1", kind = "refused"] = name === "refused" ? [] : name.split("-");
  cpSync(from, folder, { recursive: true });
  const files: Files = { manifest: read(folder), ledger: JSON.parse(readFileSync(join(folder, "ledger.json"), "utf8")) as Report, receipts: readFileSync(join(folder, "receipts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { id: string }) }, before = JSON.stringify(files);
  change(files);
  assert.notEqual(JSON.stringify(files), before, "control: it changed nothing");
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(files.manifest));
  writeFileSync(join(folder, "ledger.json"), JSON.stringify(files.ledger));
  writeFileSync(join(folder, "receipts.jsonl"), files.receipts.map((one) => `${JSON.stringify(one)}\n`).join(""));
  if (sealed) seal(folder);
  return check(folder, { seed, number: Number(number), kind: kind as Kind });
}
const wrongs: Record<string, [names: string[], change: (files: Files) => void, said: RegExp]> = {
  "a receipt that the count doesn't have": [["1-quiet", "2-quiet", "refused"], ({ receipts }) => void receipts.push({ ...receipts[0]!, id: "msg_more" }), /receipts/],
  "a receipt that is gone": [["1-quiet", "2-quiet", "refused"], ({ receipts }) => void receipts.pop(), /receipts/],
  "a VERIFIED where there was none": [["1-without", "2-without"], ({ ledger }) => { ledger.verdict = "VERIFIED"; }, /lists a problem/],
  "an UNVERIFIED that says no problem": [["1-without", "2-without"], ({ ledger }) => { ledger.problems = []; }, /no problem/],
  "another answer in the ledger": [["1-quiet", "2-quiet"], ({ ledger }) => { ledger.operations[0]!.response = "msg_other"; }, /answers/],
  "a machine that closed without being done": [["1-quiet", "2-quiet"], ({ manifest }) => { manifest.machines[1]!.done!.phase = "running"; }, /not done/],
  "a machine that the report doesn't have": [["1-quiet", "2-quiet"], ({ manifest }) => { manifest.machines[1]!.id = "mch_other"; }, /machines/],
  "a machine that remembers a call less": [["1-quiet", "2-quiet"], ({ manifest }) => { manifest.machines[1]!.done!.answers.pop(); }, /undone/],
  "a quiet point during a call": [["1-quiet", "2-quiet"], ({ manifest: { machines: [source, other] } }) => { other!.done!.steps = structuredClone(source!.done!.steps).slice(0, source!.done!.steps.findLastIndex(({ step }) => step === "sent") + 1); }, /the provider had a call/],
  "a quiet run that is uncertain": [["1-quiet", "2-quiet"], ({ ledger }) => { ledger.verdict = "UNVERIFIED"; ledger.problems = [{ kind: "uncertain", detail: "one" }]; }, /`uncertain`/],
  "a quiet point that no second machine came from": [["1-quiet"], ({ manifest, ledger }) => { manifest.machines.pop(); ledger.verdict = "UNVERIFIED"; ledger.problems = [{ kind: "silent", detail: "one" }]; }, /nothing shows/],
  "another plan": [["1-quiet", "2-without", "refused"], ({ manifest }) => { manifest.plan.at++; }, /its seed/],
  "the other kind": [["1-without"], ({ manifest }) => { manifest.kind = "quiet"; }, /its seed/],
  "no time of the point": [["1-quiet"], ({ manifest }) => { delete manifest.point; }, /when the point/],
  "a point that was not refused": [["refused"], ({ manifest }) => { manifest.refused!.point = "the service was busy"; }, /not refused/],
  "a copy that was made all the same": [["refused"], ({ manifest }) => { manifest.refused!.copies = 1; }, /something was made/],
};
for (const [what, [names, change, expected]] of Object.entries(wrongs)) {
  test(`the checker finds ${what}`, () => { for (const name of names) assert.match(changed(name, change).wrong ?? "nothing", expected, name); });
}
test("the checker finds a file that was changed after the run, and one that can't be read", () => {
  assert.match(changed("1-quiet", ({ receipts }) => void receipts.pop(), false).wrong!, /is not as it was recorded/);
  assert.match(changed("1-quiet", ({ ledger }) => { Object.assign(ledger, { problems: null }); }).wrong!, /can't be checked/);
});
test("a run that gave no point, one that failed and one that was cut off are counted as what they are", () => {
  const none = changed("1-quiet", ({ manifest }) => { manifest.noPoint = "it did not get quiet"; }), failed = changed("1-quiet", ({ manifest }) => { manifest.outcome = "failed"; manifest.failure = "no room"; });
  assert.deepEqual([none.noPoint, none.wrong, failed.void, failed.verdict], ["it did not get quiet", undefined, "no room", undefined]);
  const folder = mkdtempSync(join(scratch, "cut-"));
  cpSync(out, folder, { recursive: true });
  rmSync(join(folder, "2-without/manifest.json"));
  rmSync(join(folder, "1-quiet"), { recursive: true });
  const { text, wrong } = checkAll(folder);
  assert.equal(wrong, 1);
  assert.match(text, /void 2-without: it was cut off/);
  assert.match(text, /WRONG pair 1, quiet: it was not played/);
});
test("of the quiet runs 1 in 20 may get no point or fail, and that one is named, counted apart and compared with nothing", () => {
  const folder = mkdtempSync(join(scratch, "twenty-")), refuse = (number: number): void => {
    const its = join(folder, `${number}-quiet`), manifest = read(its);
    manifest.noPoint = "it did not get quiet";
    writeFileSync(join(its, "manifest.json"), JSON.stringify(manifest));
    seal(its);
  };
  writeFileSync(join(folder, "plan.json"), JSON.stringify({ seed, pairs: 20 }));
  for (let number = 1; number <= 20; number++) for (const kind of kinds) {
    const its = join(folder, `${number}-${kind}`);
    cpSync(join(out, `1-${kind}`), its, { recursive: true });
    writeFileSync(join(its, "manifest.json"), JSON.stringify({ ...read(its), number, plan: planOf(seed, number) }));
    seal(its);
  }
  refuse(3);
  const one = checkAll(folder);
  assert.equal(one.wrong, 0, one.text);
  assert.match(one.text, /With `quiet`: 19 runs played, 0 void, 1 that got no point\n {2}VERIFIED 19, UNVERIFIED 0/);
  assert.match(one.text, /no point 3-quiet: it did not get quiet/);
  refuse(4);
  const two = checkAll(folder);
  assert.equal(two.wrong, 1);
  assert.match(two.text, /WRONG 2 of 20 quiet runs got no point/);
  // One that failed has none either.
  const its = join(folder, "4-quiet"), { noPoint: _, ...manifest } = read(its);
  writeFileSync(join(its, "manifest.json"), JSON.stringify({ ...manifest, outcome: "failed", failure: "no room" }));
  const failed = checkAll(folder);
  assert.equal(failed.wrong, 1);
  assert.match(failed.text, /With `quiet`: 18 runs played, 1 void, 1 that got no point/);
  assert.match(failed.text, /WRONG 2 of 20 quiet runs got no point/);
});
test("where the provider was at the point comes only from the steps that both machines have", () => {
  const step = (mark: string, step: "asks" | "sent" | "answered" | "over", call = "call-1") => ({ mark, step, call, at: 0 });
  const one = [step("a", "asks"), step("b", "sent"), step("c", "asks", "call-2"), step("d", "sent", "call-2"), step("e", "answered"), step("f", "over")];
  assert.deepEqual(callsAt(one, one.slice(0, 4)), ["call-1", "call-2"]);
  assert.deepEqual(callsAt(one, [...one.slice(0, 5), step("x", "over")]), ["call-2"]);
  assert.deepEqual(callsAt(one, [step("a", "asks"), step("x", "sent")]), []);
  assert.equal(taskOf(0), "call-1");
});
test("the provider's clock is taken for the runner's unless they are apart", () => {
  assert.deepEqual([aheadOf({ before: 10, provider: 15, after: 20 }), aheadOf({ before: 10, provider: 115, after: 20 }), aheadOf({ before: 10, provider: 5, after: 20 })], [0, 100, -10]);
});
test("the runner turns down what it can't play before it makes anything", () => {
  const main = join(root, "src/live/quiet.ts"), nowhere = join(scratch, "nothing-made");
  for (const [args, expected] of [
    [["--pairs", "0", "--seed", "s", "--out", nowhere], /--pairs takes a whole number/], [["--pairs", "x", "--seed", "s", "--out", nowhere], /--pairs takes/], [["--pairs", "2", "--together", "0", "--seed", "s", "--out", nowhere], /--together takes/],
    [["--pairs", "2", "--out", nowhere], /--seed/], [["--pairs", "2", "--seed", "s"], /--out/], [["--seed", "s", "--out", nowhere], /--pairs or --refused/], [["--pairs", "2", "--refused", "--seed", "s", "--out", nowhere], /--pairs or --refused/],
    [["--refused", "--seed", "s", "--out", out], /is there already/],
  ] as const) {
    const { status, stderr } = spawnSync(process.execPath, ["--no-warnings", main, ...args], { encoding: "utf8", env: { PATH: "" } });
    assert.equal(status, 1);
    assert.match(stderr, expected, args.join(" "));
  }
  assert.ok(!existsSync(nowhere));
});
