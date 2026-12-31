// LI1 and LI4: what `forkex watch` and the measurement do when something fails or is stopped halfway.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { settle } from "./clock.ts";
import { captured, created, fresh, Hand, type Origin } from "./lineage-of.ts";
import { clusterOf } from "../src/lineage/virtax.ts";
import { watch } from "../src/lineage/watch.ts";

type Raw = Record<string, any>;
const within = async (done: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const until = performance.now() + ms; !done() && performance.now() < until;) await new Promise((resolve) => setTimeout(resolve, 10));
  return done();
};

/** Follows a stream that breaks after `events` and is then open and silent, and gives what was logged. */
async function takenUpAgain(events: Raw[]): Promise<{ logs: string[]; asked: Raw[] }> {
  const asked: Raw[] = [], logs: string[] = [], stop = new AbortController();
  const cluster = clusterOf({
    follow: async (_service, _name, request, options) => {
      const nth = asked.push(request);
      return (async function* () {
        if (nth === 1) {
          yield* events;
          throw new Error("the connection was lost");
        }
        await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
      })();
    },
    unary: async (_service, _name, { machine }) => ({ id: machine }),
    stream: async function* () {},
  }, { log: (line) => { logs.push(line); }, over: () => stop.abort() });
  const running = watch(cluster, () => {}, { signal: stop.signal, wait: async () => {} });
  assert.ok(await within(() => asked.length === 2 && logs.some((line) => line.includes("again") && line.startsWith("following"))));
  await settle();
  stop.abort();
  await running;
  return { logs, asked };
}
test("LI4: taken up again without a place to go on from, it says at once that machines may be missing", async () => {
  const { logs, asked } = await takenUpAgain([]);
  assert.ok(asked.every((request) => !("after" in request)), "control: it had no place");
  assert.equal(logs.filter((line) => line.includes("may have been missed")).length, 1, logs.join("\n"));
});
test("LI4 (control): taken up again at a place, it says nothing of missed machines while nothing happens", async () => {
  const { logs, asked } = await takenUpAgain([{ at: 5, what: "machine_phase", machine_phase: { machine: "mch_a" } }]);
  assert.equal(asked[1]!["after"], 4);
  assert.ok(!logs.some((line) => line.includes("missed")), logs.join("\n"));
});

test("LI1: when a machine cannot be told, the watch ends and gives the failure, once", async () => {
  const cluster = new Hand(), full = new Error("no space left"), told: Origin[] = [];
  cluster.hold = true;
  let ended: { error?: unknown } | undefined;
  const running = watch(cluster, (origin) => { told.push(origin); throw full; }, { wait: async () => {} }).then(() => { ended = {}; }, (error: unknown) => { ended = { error }; });
  await settle();
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"), created("3", "mch_c"), created("4", "mch_d"));
  await cluster.reply("mch_b", fresh("mch_b", "pnt_1"));
  assert.ok(await within(() => ended !== undefined, 1_000), "it goes on, though nobody hears it");
  await running;
  assert.equal(ended!.error, full);
  assert.deepEqual(told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }], "nothing more is told to what failed");
  assert.equal(cluster.connected, false);
});

const scratch = mkdtempSync(join(tmpdir(), "forkex-failures-")), onlyFake = new URL("only-fake.ts", import.meta.url).href, ends: (() => void)[] = [];
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));
after(() => { for (const end of ends) end(); rmSync(scratch, { recursive: true, force: true }); });
function run(args: string[], env: Record<string, string>): { child: ChildProcess; said: () => string; ended: Promise<{ code: number | null; signal: string | null }> } {
  const { FORKEX_SERVICE: _, ...rest } = process.env, child = spawn(process.execPath, ["--no-warnings", ...args], { env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  ends.push(() => child.kill("SIGKILL"));
  let all = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { all += part; });
  return { child, said: () => all, ended: new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal }))) };
}
const file = (path: string): string => fileURLToPath(new URL(`../src/${path}`, import.meta.url));

for (const signal of ["SIGINT", "SIGTERM"] as const) test(`LI1: ${signal} ends it with exit code 0 also while it still connects`, { timeout: 40_000 }, async () => {
  const sockets = new Set<Socket>(), silent = createServer((socket) => { sockets.add(socket.on("error", () => {})); });
  ends.push(() => { for (const socket of sockets) socket.destroy(); silent.close(); });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { child, said, ended } = run(["--import", onlyFake, file("cli.ts"), "watch"], { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "a-test-key", INSTEAD: String((silent.address() as AddressInfo).port), LEFT: join(scratch, "left") });
  assert.ok(await within(() => sockets.size > 0, 30_000), "control: it connects");
  child.kill(signal);
  assert.deepEqual([await ended, said()], [{ code: 0, signal: null }, ""]);
});

// At the third capture, something befalls the watch. By then two sources and two forks are there.
writeFileSync(join(scratch, "plane.mjs"), `
import { readdirSync, renameSync, mkdirSync, writeFileSync } from "node:fs";
import { control } from "virtax/testing";
const [, , befalls, out, report] = process.argv;
const plane = await control();
plane.state.controls[0].at = "control.invalid";
const disk = { id: "dsk_base", name: "forkex-node24", size: 2 ** 30, ready: true, frozen: false, labels: {}, tags: [], made: { seconds: 1, nanos: 0 }, says: { command: [], args: ["node"], env: {}, workdir: "/" } };
plane.state.disks.set(disk.id, disk);
const calls = (name) => plane.server.calls.filter(({ method }) => method === name).length;
const looking = setInterval(() => {
  if (calls("Machine.Capture") < 3) return;
  clearInterval(looking);
  if (befalls === "inexact") for (const tell of plane.state.listeners) tell({ at: 2 ** 53, time: { seconds: 1 }, machine_phase: { machine: "mch_x", phase: "PHASE_RUNNING" } });
  if (befalls === "unwritable") for (const run of readdirSync(out)) {
    // The program may write between the two, and then has a new file there.
    for (;;) try {
      renameSync(out + "/" + run + "/raw.jsonl", out + "/" + run + "/before.jsonl");
      mkdirSync(out + "/" + run + "/raw.jsonl");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}, 1);
process.once("SIGTERM", () => {
  writeFileSync(report, JSON.stringify({ made: calls("Machine.Create"), left: [...plane.state.machines.keys(), ...plane.state.points.keys(), ...plane.state.disks.keys()].filter((id) => id !== "dsk_base") }));
  process.exit();
});
console.log(plane.server.port);
`);
const forks = 40;
for (const [befalls, code, why] of [["nothing", 0, /one after another: 40 made/], ["inexact", 1, /FAILED .*the watch ended: .*inexact/], ["unwritable", 1, /FAILED .*the watch ended: .*EISDIR/]] as const) {
  test(`the measurement ${befalls === "nothing" ? "(control) makes all its machines when all goes well" : `stops, cleans up and fails when the watch ends halfway: ${befalls}`}`, { timeout: 120_000 }, async () => {
    const out = join(scratch, befalls), report = join(scratch, `${befalls}.json`), plane = run([join(scratch, "plane.mjs"), befalls, out, report], {});
    assert.ok(await within(() => /^\d+\n/.test(plane.said()), 30_000), plane.said());
    const { said, ended } = run(["--import", onlyFake, file("live/lineage.ts"), "--forks", String(forks), "--out", out], { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "a-test-key", FORKEX_DISK: "forkex-node24", INSTEAD: plane.said().trim(), LEFT: join(scratch, "left") });
    const over = await ended;
    plane.child.kill("SIGTERM");
    await plane.ended;
    const { made, left } = JSON.parse(readFileSync(report, "utf8")) as { made: number; left: string[] };
    assert.deepEqual(over, { code, signal: null }, said());
    assert.match(said(), why);
    assert.deepEqual(left, [], `it leaves things behind: ${said()}`);
    if (befalls === "nothing") assert.equal(made, 2 + 2 * forks);
    else assert.ok(made < forks, `it went on and made ${made} machines`);
  });
}
