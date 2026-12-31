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

type Opening = Raw[] | Error | "hangs" | (() => Promise<Raw[]>);
/**
 * Virtax's calls. Each opening of the stream gives the next of `openings` and is then lost. The one after the last stays
 * open. The waits between them are cut to 20 ms, unless `waits` is "real".
 */
function rig(openings: Opening[], { machines = {}, past = async function* () {}, patience = 10_000, waits = "short" }: { machines?: Record<string, Raw>; past?: (machine: string) => AsyncIterable<Raw>; patience?: number; waits?: "short" | "real" } = {}) {
  const asked: Raw[] = [], logs: string[] = [], over: string[] = [], told: Origin[] = [], stop = new AbortController();
  const wire = {
    async follow(_service: string, _name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<AsyncIterable<Raw>> {
      asked.push(request);
      const signal = options!.signal!, next = openings.shift(), one = typeof next === "function" ? await next() : next;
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
  const running = watch(cluster, (origin) => { told.push(origin); }, { signal: stop.signal, ...(waits === "real" ? {} : { wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 20))) }) });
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
  // The watch listens on a signal of its own, made of the one it is given. So that is the one to count on.
  let listeners = 0, most = 0, own = 0;
  const { any } = AbortSignal;
  AbortSignal.any = (signals) => {
    const made = any.call(AbortSignal, signals), add = made.addEventListener.bind(made), remove = made.removeEventListener.bind(made);
    own++;
    made.addEventListener = (...args: Parameters<typeof add>) => { most = Math.max(most, ++listeners); add(...args); };
    made.removeEventListener = (...args: Parameters<typeof remove>) => { listeners--; remove(...args); };
    return made;
  };
  // The hand leaves a listener for each opening of its own, so only those of the watch are counted.
  const events = cluster.events.bind(cluster);
  cluster.events = (after) => events(after, new AbortController().signal);
  const wait = async (): Promise<void> => {
    const passed = {};
    kept.push(new WeakRef(passed));
    return passed as unknown as void;
  };
  const running = watch(cluster, (origin) => { kept.push(new WeakRef(origin)); }, { signal, wait });
  AbortSignal.any = any;
  assert.equal(own, 1, "control: it is the signal that the watch uses");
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
  assert.ok(most > 0, "control: there was one");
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
    const began = performance.now(), set = rig(openings, { patience: 1_000 });
    await set.running;
    assert.deepEqual(set.over, ["unreachable"]);
    assert.ok(performance.now() - began >= 990, "it tried for its time");
    if (what === "is refused") assert.ok(set.asked.length >= 3, `${set.asked.length} tries`);
  });
}

test("LI1: with the real waits, the start ends in time also between two openings", { timeout: 30_000 }, async () => {
  const began = performance.now(), failsLate = async (): Promise<Raw[]> => { await new Promise((resolve) => setTimeout(resolve, 3_500)); throw unreachable(); };
  let late = false;
  // Timers fire in the order of their times, however long the process was held up.
  setTimeout(() => { late = true; }, 10_500).unref();
  const set = rig([...Array.from({ length: 6 }, unreachable), failsLate], { waits: "real" });
  const ended = await Promise.race([set.running.then(() => true), new Promise<false>((resolve) => { setTimeout(resolve, 16_000, false).unref(); })]);
  const ms = Math.round(performance.now() - began), over = late;
  await set.stop();
  assert.ok(ended, "it was still running after 16 s");
  assert.deepEqual([set.asked.length, set.over], [7, ["unreachable"]]);
  assert.ok(ms >= 9_900 && !over, `it took ${ms} ms`);
});

test("LI1: a first stream that stands only after the time is not taken", async () => {
  // It does not listen to its signal, and nothing else can run until the time has passed.
  const blocked = async (): Promise<Raw[]> => { for (const until = performance.now() + 100; performance.now() < until;); return [created(1, "mch_a")]; };
  const set = rig([blocked], { patience: 50 });
  await set.running;
  assert.deepEqual([set.over, set.told, set.logs.filter((line) => line.startsWith("following"))], [["unreachable"], [], []]);
});

test("LI1: stopped during the start, it leaves no timer and gives no reason", async () => {
  const set = rig(Array.from({ length: 1_000 }, unreachable), { patience: 1_000 });
  await within(() => set.asked.length >= 2);
  await set.stop();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.deepEqual(set.over, []);
});

test("LI4: once the stream has stood, it tries again without end", async () => {
  const set = rig([[created(1, "mch_a")], ...Array.from({ length: 20 }, unreachable)], { patience: 200 });
  await within(() => set.asked.length === 22);
  assert.deepEqual(set.over, []);
  assert.equal(set.logs.filter((line) => line.includes("trying again")).length, 1, "and says so once");
  await set.stop();
});

test("LI4: with a position that is no exact number, it tells nothing from there on and gives up", async () => {
  const set = rig([[captured(1, "pnt_1", "mch_a"), created(2, "mch_b"), created(2 ** 53, "mch_c"), created(3, "mch_d")]], { machines: { mch_b: { ...starting, from: "pnt_1" } } });
  await set.running;
  assert.deepEqual(set.over, ["inexact"]);
  assert.deepEqual(set.told.map(({ machine }) => machine), ["mch_b"]);
  assert.equal(set.asked.length, 1, "and does not ask again");
});

test("LI4: an event at the place of the last one seen is still told, and nothing counts as missed", async () => {
  const machines = { mch_b: { ...starting, from: "pnt_1" }, mch_c: { ...starting, from: "pnt_1" } };
  const set = rig([[captured(3, "pnt_1", "mch_a"), created(4, "mch_b")], [created(4, "mch_b"), created(4, "mch_c")]], { machines });
  await within(() => set.told.length === 2);
  assert.equal(set.asked[1]!["after"], 3);
  assert.ok(!set.logs.some((line) => /missed/.test(line)), set.logs.join("\n"));
  await set.stop();
});

test("LI1: a control node that lags behind and repeats what was before the start adds no machine and no point", async () => {
  const machines = { mch_old: starting, mch_b: { ...starting, from: "pnt_1" }, mch_c: { ...starting, from: "pnt_1" }, mch_d: { ...starting, from: "pnt_0" } };
  const set = rig([[captured(10, "pnt_1", "mch_a"), created(11, "mch_b")], [captured(3, "pnt_0", "mch_old"), created(4, "mch_old"), captured(10, "pnt_1", "mch_a"), created(11, "mch_b"), created(11, "mch_c"), created(12, "mch_d")]], { machines });
  await within(() => set.told.length >= 3);
  await set.stop();
  assert.deepEqual(set.told.map(({ machine, ...origin }) => [machine, "unknown" in origin ? "unknown" : origin.from]), [["mch_b", "mch_a"], ["mch_c", "mch_a"], ["mch_d", "unknown"]]);
});

const scratch = mkdtempSync(join(tmpdir(), "forkex-start-")), onlyFake = new URL("only-fake.ts", import.meta.url).href, ends: (() => void)[] = [];
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));
after(() => { for (const end of ends) end(); rmSync(scratch, { recursive: true, force: true }); });
writeFileSync(join(scratch, "plane.mjs"), `
import { control, Failed } from "virtax/testing";
const plane = await control({ handlers: {
  inexact: { "Cluster.Events": (call) => { call.write({ at: 2 ** 53, time: { seconds: 1 }, machine_created: { machine: "mch_a" } }); return new Promise((resolve) => call.on("cancelled", resolve)); } },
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
  while (!over && !until.test(all) && performance.now() - began < 30_000) await new Promise((resolve) => setTimeout(resolve, 20));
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
  test(`LI1: with a cluster that ${what}, it ends within 25 s, exits 2 and says why`, { timeout: 40_000 }, async () => {
    const { code, ms, all } = await start(await open());
    assert.equal(code, 2, all);
    // It gives up after 10 s. The rest is for a busy computer.
    assert.ok(ms > 8_000 && ms < 25_000, `it took ${Math.round(ms)} ms`);
    assert.match(all, /cannot reach Virtax at 127\.0\.0\.1/);
  });
}
test("LI1: a refused key ends it at once", { timeout: 40_000 }, async () => {
  const { code, ms, all } = await start(await plane("refuses"));
  assert.deepEqual([code, /refused the key/.test(all)], [2, true], all);
  assert.ok(ms < 6_000, `it took ${Math.round(ms)} ms`);
});
test("LI4: a position that is no exact number ends it with exit 2 and the reason", { timeout: 40_000 }, async () => {
  const { code, all } = await start(await plane("inexact"));
  assert.equal(code, 2, all);
  assert.match(all, /cannot follow this cluster exactly/);
  assert.doesNotMatch(all, /mch_a/);
});
test("LI1: a name that cannot be looked up at first is looked up again", { timeout: 40_000 }, async () => {
  const { code, all } = await start(await plane("answers"), { api: "cluster.test", ahead: ["names.mjs"], until: /^following/m });
  assert.equal(code, null, all);
  assert.match(all, /^following/m);
});
