// What still happens when a watch ends: the measurement makes nothing more, and a failure that comes that late still counts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { settle } from "./clock.ts";
import { created, fresh, Hand, type Origin } from "./lineage-of.ts";
import { watch } from "../src/lineage/watch.ts";

test("once a machine could not be told, what the stream had already brought is not asked about", async () => {
  const cluster = new Hand(), full = new Error("no space left"), told: Origin[] = [], ids = Array.from({ length: 200 }, (_, nth) => `mch_${nth}`);
  for (const id of ids) cluster.answers.set(id, fresh(id, null));
  const running = watch(cluster, (origin) => { told.push(origin); throw full; }, { wait: async () => {} }).then(() => assert.fail("it did not fail"), (error: unknown) => error);
  await settle();
  await cluster.say(...ids.map((id, nth) => created(String(nth), id)));
  assert.equal(await running, full);
  assert.equal(told.length, 1, "nothing more is told to what failed");
  assert.ok(cluster.asked.length < 20, `${cluster.asked.length} machines were asked about`);
});

const scratch = mkdtempSync(join(tmpdir(), "forkex-watch-ends-")), running = new Set<ChildProcess>();
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));
after(() => { for (const child of running) child.kill("SIGKILL"); rmSync(scratch, { recursive: true, force: true }); });
function run(args: string[], env: Record<string, string> = {}): { child: ChildProcess; said: () => string; ended: Promise<number | null> } {
  const child = spawn(process.execPath, ["--no-warnings", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  let all = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { all += part; });
  return { child, said: () => all, ended: new Promise((resolve) => child.once("close", (code) => { running.delete(child); resolve(code); })) };
}
// Either the first copy of a disk takes long, and the watch ends meanwhile. Or somebody else makes a machine about which
// Virtax gives no answer, so that the watch is still asking when it is ended.
writeFileSync(join(scratch, "plane.mjs"), `
import { writeFileSync } from "node:fs";
import { control } from "virtax/testing";
const [, , how, report] = process.argv, never = new Promise(() => {});
const tell = (event) => { for (const listener of plane.state.listeners) listener({ time: { seconds: 1 }, ...event }); };
const plane = await control({ handlers: how === "slow copy" ? {
  "Disk.Ready": async ({ request }) => {
    tell({ at: 2 ** 53, machine_phase: { machine: "mch_x", phase: "PHASE_RUNNING" } });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return plane.state.disks.get(request.disk);
  },
} : {
  "Machine.Get": ({ request }) => (request.machine === "mch_other" ? never : plane.state.machines.get(request.machine)),
} });
plane.state.controls[0].at = "control.invalid";
plane.state.disks.set("dsk_base", { id: "dsk_base", name: "forkex-node24", size: 2 ** 30, ready: true, frozen: false, labels: {}, tags: [], made: { seconds: 1, nanos: 0 }, says: { command: [], args: ["node"], env: {}, workdir: "/" } });
const calls = (name) => plane.server.calls.filter(({ method }) => method === name).length;
if (how === "no answer") {
  const looking = setInterval(() => {
    if (calls("Machine.Create") === 0) return;
    clearInterval(looking);
    tell({ at: plane.state.events.length, machine_created: { machine: "mch_other" } });
  }, 1);
}
process.once("SIGTERM", () => {
  writeFileSync(report, JSON.stringify({ made: calls("Machine.Create"), asked: plane.server.calls.some(({ method, request }) => method === "Machine.Get" && request.machine === "mch_other") }));
  process.exit();
});
console.log(plane.server.port);
`);
// The disk is full from the moment on at which the watch is ended.
writeFileSync(join(scratch, "full.mjs"), `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { appendFileSync } = fs;
fs.appendFileSync = (file, text) => {
  if (String(text).includes("stopped before Virtax answered")) throw new Error("ENOSPC: no space left on device");
  return appendFileSync(file, text);
};
syncBuiltinESMExports();
`);
async function measure(how: string, ahead: string[] = []): Promise<{ code: number | null; said: string; made: number; asked: boolean }> {
  const report = join(scratch, `${how}.json`), plane = run([join(scratch, "plane.mjs"), how, report]);
  await new Promise<void>((resolve) => { plane.child.stdout!.once("data", () => resolve()); void plane.ended.then(() => resolve()); });
  assert.match(plane.said(), /^\d+\n$/, "control: the fake control plane runs");
  const { said, ended } = run(["--import", new URL("only-fake.ts", import.meta.url).href, ...ahead.flatMap((file) => ["--import", join(scratch, file)]), fileURLToPath(new URL("../src/live/lineage.ts", import.meta.url)), "--forks", "1", "--out", join(scratch, how)],
    { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "a-test-key", FORKEX_DISK: "forkex-node24", INSTEAD: plane.said().trim(), LEFT: join(scratch, "left") });
  const code = await ended;
  plane.child.kill("SIGTERM");
  await plane.ended;
  return { code, said: said(), ...JSON.parse(readFileSync(report, "utf8")) as { made: number; asked: boolean } };
}

test("the measurement makes no source machine when the watch ended while its disk was copied", { timeout: 60_000 }, async () => {
  const { code, said, made } = await measure("slow copy");
  assert.match(said, /FAILED .*the watch ended: .*inexact/);
  assert.deepEqual([made, code], [0, 1], said);
});

test("the measurement fails when what the watch says last can't be kept", { timeout: 60_000 }, async () => {
  const good = await measure("no answer");
  assert.deepEqual([good.code, good.asked], [0, true], `control: ${good.said}`);
  const { code, said } = await measure("no answer", ["full.mjs"]);
  assert.match(said, /20 at a time: 1 made, .* 0 wrong/, "control: until then all went well");
  assert.match(said, /FAILED .*the watch ended: .*ENOSPC/);
  assert.equal(code, 1, said);
});
