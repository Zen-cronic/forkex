// LI1 to LI4: what a review of `forkex watch` found, played on the calls below the Virtax package.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { settle } from "./clock.ts";
import { fresh, Hand, type Origin } from "./lineage-of.ts";
import { clusterOf } from "../src/lineage/virtax.ts";
import { watch } from "../src/lineage/watch.ts";

type Raw = Record<string, any>;
const captured = (at: number, point: string, of: string): Raw => ({ at, what: "point_captured", point_captured: { point, of } });
const created = (at: number, machine: string): Raw => ({ at, what: "machine_created", machine_created: { machine } });
const starting = { phase: "PHASE_STOPPED", wanted: "PHASE_RUNNING" };
const unreachable = (): Error => Object.assign(new Error("no control node answers"), { failure: { class: "unavailable", code: "api-unreachable" } });
const aborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve()); });

/** Virtax's calls. Each opening of the stream gives the next of `openings` and is then lost. The one after the last stays open. */
function rig(openings: (Raw[] | Error | "hangs")[], { machines = {}, past = async function* () {}, patience = 10_000 }: { machines?: Record<string, Raw>; past?: (machine: string) => AsyncIterable<Raw>; patience?: number } = {}) {
  const asked: Raw[] = [], logs: string[] = [], over: string[] = [], told: Origin[] = [], stop = new AbortController();
  const wire = {
    async follow(_service: string, _name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<AsyncIterable<Raw>> {
      asked.push(request);
      const signal = options!.signal!, one = openings.shift();
      if (one instanceof Error) throw one;
      if (one === "hangs") return aborted(signal).then(() => { throw signal.reason; });
      return (async function* () {
        yield* one ?? [];
        if (!one) return aborted(signal);
        throw unreachable();
      })();
    },
    unary: async (_service: string, _name: string, { machine }: Raw): Promise<Raw> => ({ id: machine, ...machines[machine] }),
    stream: (_service: string, _name: string, { machine }: Raw): AsyncIterable<Raw> => past(machine),
  };
  const cluster = clusterOf(wire, { log: (line) => { logs.push(line); }, over: (why) => { over.push(why); stop.abort(); } }, patience);
  const running = watch(cluster, (origin) => { told.push(origin); }, { signal: stop.signal, wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))) });
  return { asked, logs, over, told, running, stop: async (): Promise<void> => { stop.abort(); await running; } };
}
const within = async (done: () => boolean): Promise<void> => {
  for (const until = performance.now() + 5_000; !done(); await new Promise((resolve) => setTimeout(resolve, 5))) assert.ok(performance.now() < until, "it did not happen");
};

test("LI2: a fork whose point is known is told at once, whatever else is still looked up", async () => {
  const stalled = rig([[captured(1, "pnt_1", "mch_a"), created(2, "mch_x"), created(3, "mch_b")]], { machines: { mch_x: starting, mch_b: { ...starting, from: "pnt_1" } }, past: async function* () { await new Promise(() => {}); } });
  await within(() => stalled.told.length > 0);
  assert.deepEqual(stalled.told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }]);
  await stalled.stop();
  assert.deepEqual(stalled.told.slice(1).map((origin) => [origin.machine, "unknown" in origin]), [["mch_x", true]]);
});

test("LI1: what is finished is let go while it goes on watching", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const cluster = new Hand(), stop = new AbortController(), { signal } = stop, kept: WeakRef<object>[] = [];
  let listeners = 0;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  // The hand leaves a listener for each opening of its own, so only those of the watch are counted.
  const events = cluster.events.bind(cluster);
  cluster.events = (after) => events(after, new AbortController().signal);
  signal.addEventListener = (...args: Parameters<typeof add>) => { listeners++; add(...args); };
  signal.removeEventListener = (...args: Parameters<typeof remove>) => { listeners--; remove(...args); };
  const wait = async (): Promise<void> => {
    const passed = {};
    kept.push(new WeakRef(passed));
    return passed as unknown as void;
  };
  const running = watch(cluster, (origin) => { kept.push(new WeakRef(origin)); }, { signal, wait });
  await settle();
  for (let nth = 1; nth <= 100; nth++) {
    cluster.answers.set(`mch_${nth}`, fresh(`mch_${nth}`, null));
    await cluster.say({ at: String(nth), created: `mch_${nth}` });
    await cluster.lose();
  }
  await settle();
  gc();
  assert.equal(kept.length, 200, "control: 100 machines and 100 waits");
  assert.ok(kept.filter((one) => one.deref()).length <= 5, `${kept.filter((one) => one.deref()).length} of them are still held`);
  assert.equal(listeners, 0, "listeners left on the signal");
  stop.abort();
  await cluster.lose();
  await running;
});

test("LI4: an opening of the stream leaves nothing on the signal it was given", async () => {
  const { signal } = new AbortController();
  let listeners = 0, given: AbortSignal | undefined;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<typeof add>) => { listeners++; add(...args); };
  signal.removeEventListener = (...args: Parameters<typeof remove>) => { listeners--; remove(...args); };
  const none = async function* (): AsyncGenerator<Raw> {};
  const cluster = clusterOf({
    // As the package does it: this listener is never taken off.
    follow: async (_service, _name, _request, options) => { given = options!.signal!; given.addEventListener("abort", () => {}); return none(); },
    unary: async () => ({}), stream: none,
  }, { log: () => {}, over: () => {} });
  for (let nth = 0; nth < 5; nth++) for await (const _ of cluster.events(null, signal)) assert.fail("nothing happened");
  assert.ok(given);
  assert.equal(listeners, 0);
});

for (const [what, openings] of [["is refused", Array.from({ length: 1_000 }, unreachable)], ["hangs", ["hangs"]]] as [string, (Error | "hangs")[]][]) {
  test(`LI1: when the first connection ${what}, it gives up after its time`, async () => {
    const began = performance.now(), set = rig(openings, { patience: 200 });
    await set.running;
    assert.deepEqual(set.over, ["unreachable"]);
    assert.ok(performance.now() - began >= 190, "it tried for its time");
    if (what === "is refused") assert.ok(set.asked.length >= 3, `${set.asked.length} tries`);
  });
}

test("LI4: once the stream has stood, it tries again without end", async () => {
  const set = rig([[created(1, "mch_a")], ...Array.from({ length: 20 }, unreachable)], { patience: 30 });
  await within(() => set.asked.length === 22);
  assert.deepEqual(set.over, []);
  assert.equal(set.logs.filter((line) => line.includes("trying again")).length, 1, "and says so once");
  await set.stop();
});

test("LI4: a position too large for an exact number is asked from further back, and continuity is not promised", async () => {
  const at = 2 ** 53 + 4, machines = { mch_b: { ...starting, from: "pnt_1" }, mch_c: { ...starting, from: "pnt_1" } };
  const set = rig([[captured(at - 100, "pnt_1", "mch_a"), created(at, "mch_b")], [created(at, "mch_b"), created(at, "mch_c")]], { machines });
  await within(() => set.told.length === 2);
  assert.ok(set.asked[1]!["after"] < at, `it asked after ${set.asked[1]!["after"]}`);
  assert.deepEqual(set.told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }, { machine: "mch_c", from: "mch_a", point: "pnt_1" }]);
  assert.ok(set.logs.some((line) => line.includes("too large")), set.logs.join("\n"));
  await set.stop();
});

test("LI4 (control): with positions that are exact, the same says nothing of missed events", async () => {
  const machines = { mch_b: { ...starting, from: "pnt_1" }, mch_c: { ...starting, from: "pnt_1" } };
  const set = rig([[captured(3, "pnt_1", "mch_a"), created(4, "mch_b")], [created(4, "mch_b"), created(4, "mch_c")]], { machines });
  await within(() => set.told.length === 2);
  assert.equal(set.asked[1]!["after"], 3);
  assert.ok(!set.logs.some((line) => /missed/.test(line)), set.logs.join("\n"));
  await set.stop();
});

test("LI1, LI4: asked from further back for a large position, it does not tell of machines made before it began", async () => {
  const at = 2 ** 53 + 200, machines = Object.fromEntries(["mch_old", "mch_same", "mch_b", "mch_c"].map((id) => [id, { ...starting, from: "pnt_1" }]));
  const set = rig([
    [captured(at, "pnt_1", "mch_a"), created(at + 8, "mch_b")],
    // The one before the start could be at the very same inexact number as the start.
    [created(at - 120, "mch_old"), created(at, "mch_same"), captured(at, "pnt_1", "mch_a"), created(at + 8, "mch_b"), created(at + 16, "mch_c")],
  ], { machines });
  await within(() => set.told.some(({ machine }) => machine === "mch_c"));
  await set.stop();
  assert.deepEqual(set.told.map(({ machine }) => machine), ["mch_b", "mch_c"]);
  assert.ok(set.logs.some((line) => line.includes("too large")), "the note about the gap stays");
});

test("LI1: a control node that lags behind and repeats what was before the start adds no machine either", async () => {
  const machines = { mch_old: starting, mch_b: { ...starting, from: "pnt_1" }, mch_c: { ...starting, from: "pnt_1" } };
  const set = rig([[captured(10, "pnt_1", "mch_a"), created(11, "mch_b")], [created(4, "mch_old"), captured(10, "pnt_1", "mch_a"), created(11, "mch_b"), created(11, "mch_c")]], { machines });
  await within(() => set.told.length >= 2);
  await set.stop();
  assert.deepEqual(set.told.map(({ machine }) => machine), ["mch_b", "mch_c"]);
});

const scratch = mkdtempSync(join(tmpdir(), "forkex-start-")), onlyFake = new URL("only-fake.ts", import.meta.url).href, ends: (() => void)[] = [];
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));
after(() => { for (const end of ends) end(); rmSync(scratch, { recursive: true, force: true }); });
writeFileSync(join(scratch, "plane.mjs"), `
import { control, Failed } from "virtax/testing";
const plane = await control({ handlers: {
  silent: { "Cluster.Nodes": () => new Promise(() => {}) },
  refuses: { "Cluster.Events": () => { throw new Failed("forbidden", "the call does not prove who is calling"); } },
  answers: {},
}[process.argv[2]] });
plane.state.controls[0].at = "control.invalid";
console.log(plane.server.port);
`);
writeFileSync(join(scratch, "names.mjs"), `
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
let asked = 0;
dns.lookup = async (name) => {
  if (++asked <= 2) throw Object.assign(new Error("getaddrinfo EAI_AGAIN " + name), { code: "EAI_AGAIN", syscall: "getaddrinfo" });
  return [{ address: "127.0.0.1", family: 4 }];
};
syncBuiltinESMExports();
`);
const plane = (how: string): Promise<string> => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--no-warnings", join(scratch, "plane.mjs"), how], { stdio: ["ignore", "pipe", "inherit"] });
  ends.push(() => child.kill("SIGKILL"));
  child.stdout.setEncoding("utf8").once("data", (port: string) => resolve(port.trim()));
});
/** Runs the command until it ends or says `until`, and gives how long that took. */
async function start(port: string, { api = "127.0.0.1", ahead = [], until = /(?!)/ }: { api?: string; ahead?: string[]; until?: RegExp } = {}): Promise<{ code: number | null; ms: number; all: string }> {
  const began = performance.now(), { FORKEX_SERVICE: _, ...rest } = process.env;
  const child = spawn(process.execPath, ["--no-warnings", "--import", onlyFake, ...ahead.flatMap((file) => ["--import", join(scratch, file)]), fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "watch"],
    { env: { ...rest, VIRTAX_API: api, VIRTAX_API_KEY: "a-test-key", INSTEAD: port, LEFT: join(scratch, "left") }, stdio: ["ignore", "pipe", "pipe"] });
  ends.push(() => child.kill("SIGKILL"));
  let all = "", over = false;
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { all += part; });
  child.once("close", () => { over = true; });
  while (!over && !until.test(all) && performance.now() - began < 25_000) await new Promise((resolve) => setTimeout(resolve, 20));
  const { exitCode: code } = child, ms = performance.now() - began;
  child.kill("SIGKILL");
  return { code, ms, all };
}
const silence = (): Promise<string> => new Promise((resolve) => {
  const sockets = new Set<Socket>(), server = createServer((socket) => { sockets.add(socket.on("error", () => {})); });
  ends.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  server.listen(0, "127.0.0.1", () => resolve(String((server.address() as AddressInfo).port)));
});
for (const [what, open] of [["takes the connection and says nothing", silence], ["never answers the first request", () => plane("silent")]] as const) {
  test(`LI1: with a cluster that ${what}, it ends within 15 s, exits 2 and says why`, { timeout: 40_000 }, async () => {
    const { code, ms, all } = await start(await open());
    assert.equal(code, 2, all);
    assert.ok(ms > 8_000 && ms < 15_000, `it took ${Math.round(ms)} ms`);
    assert.match(all, /cannot reach Virtax at 127\.0\.0\.1/);
  });
}
test("LI1: a refused key ends it at once", { timeout: 40_000 }, async () => {
  const { code, ms, all } = await start(await plane("refuses"));
  assert.deepEqual([code, /refused the key/.test(all)], [2, true], all);
  assert.ok(ms < 6_000, `it took ${Math.round(ms)} ms`);
});
test("LI1: a name that cannot be looked up at first is looked up again", { timeout: 40_000 }, async () => {
  const { code, all } = await start(await plane("answers"), { api: "cluster.test", ahead: ["names.mjs"], until: /^following/m });
  assert.equal(code, null, all);
  assert.match(all, /^following/m);
});
