// One live run: boot the agent, stop it at its barrier, capture one Point, start the children, release every machine,
// and keep the raw evidence. It checks nothing: `src/verify.ts` does, from the files alone.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { connect, type Arrival, type Client, type Disk, type DiskId, type Network, type OciMachine, type OciPoint } from "virtax";
import type { LibraryAgent } from "../guest/library.ts";
import type { Agent, Checkpoint } from "../guest/workload.ts";
import { cleanError, cleanText } from "../lineage/clean-text.ts";
import { source as copy } from "./commit.ts";
import { Run } from "../virtax.ts";
import { clean } from "../../scripts/clean.ts";

export interface RunOptions {
  agent: Agent | LibraryAgent; checkpoint: Checkpoint; children: number; flush: boolean; directory: string;
  /** Also captures the first child, still at the barrier, and starts one machine from that Point. */
  nested?: boolean;
  /** Another bundle for the captured machine to run, such as a probe. */
  program?: string;
  /** Puts the run's name in each line of progress, for when there are several. */
  named?: boolean;
  /** Kills the last fork, or Forkex's service on this worker, so many milliseconds after the release begins. The calls are slow then, so that it can strike one. */
  kill?: Kill;
  /** Goes back to a point, or sleeps and wakes. Only for an agent with Forkex, stopped between its calls. No forks are made, whatever `children` says. */
  rollback?: Rollback;
}
export interface Kill { what: "fork" | "service"; after: number }
/** "killed": the first machine is stopped by force in its second call. "sleep": no rollback, it hibernates and wakes. */
export type Rollback = "once" | "twice" | "killed" | "sleep";
export interface GuestState { phase: string; failure?: string; marker: string; counter: number; /** The answers the agent remembers. */ answers?: string[]; /** The tasks whose call is under way. */ calling?: string[]; [other: string]: unknown }
/** A machine in the manifest. `last` is the last that was read of one that was stopped before it was done, and `woken` its state after a sleep. */
interface Recorded { id: string; from: string | null; replaces: string | null; waiting?: GuestState | undefined; woken?: GuestState; last?: GuestState; done?: GuestState | undefined }

const image = "docker.io/library/node:24-slim@sha256:1e2a191da7ef812346099744c3eabe9206ad21fdde53e9c2f5d2eaa76aeb60e0";
/** One disk per cluster is made from the image, and every machine boots from its own copy: Docker Hub answers few pulls an hour. */
const base = process.env["FORKEX_DISK"] ?? "forkex-node24";
export const service = process.env["FORKEX_URL"] ?? "http://10.64.255.201:4318";
export const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let making: Promise<Disk> | undefined;
export const baseDisk = (client: Client): Promise<Disk> => (making ??= (async () => {
  let known: Disk | undefined;
  for await (const disk of await client.disk.list()) if (disk.name === base) known = disk;
  if (known?.ready) return known;
  try {
    known ??= await client.disk.fromImage(image, { name: base });
    return await client.waitForReady(known, { signal: AbortSignal.timeout(180_000) });
  } catch (error) {
    // Virtax goes on asking a registry that refuses, and only the disk says why nothing happens.
    const { waiting } = known ? await client.disk.get(known) : {};
    throw new Error(`the disk of ${image} is not ready: ${waiting ?? cleanText(error)}`);
  }
})());

const copyDisk = (client: Client, from: Disk | DiskId, labels: Record<string, string>): Promise<Disk> => client.disk.copy(from, { labels }, { wait: true, signal: AbortSignal.timeout(60_000) });
/** Makes a machine that runs /app/main.mjs once all of `files` are in it. */
export async function bootMachine(client: Client, { name, labels, network, files }: { name: string; labels: Record<string, string>; network: Network; files: Record<string, string> }): Promise<OciMachine> {
  const disk = await copyDisk(client, await baseDisk(client), labels);
  const machine = await client.machine.create({
    name, labels, from: await client.image.oci(disk), cpus: 1, memory: 512 * 1024 * 1024,
    command: ["sh", "-c", "mkdir -p /app /data; while [ ! -f /app/ready ]; do sleep 0.05; done; exec node /app/main.mjs"],
    devices: [client.machine.device.net({ name: "eth0", network })],
  });
  await client.machine.until(machine, "running", { signal: AbortSignal.timeout(60_000) });
  for (const [path, content] of Object.entries(files)) await client.machine.fs.write(machine, path, content);
  await client.machine.fs.write(machine, "/app/ready", "");
  return machine;
}

export async function ask(client: Client, machine: OciMachine, method = "GET", path = "/"): Promise<GuestState> {
  const script = `fetch("http://127.0.0.1:8080${path}",{method:"${method}"}).then(r=>r.text()).then(t=>process.stdout.write(t))`;
  const ran = await client.machine.exec(machine, ["node", "-e", script], { timeout: 20 });
  if (ran.code !== 0) throw new Error(`asking ${machine.name}: ${text(ran.errors).slice(0, 400)}`);
  return JSON.parse(text(ran.output)) as GuestState;
}

export async function untilPhase(client: Client, machine: OciMachine, wanted: string): Promise<GuestState> {
  let last = "no answer";
  for (const deadline = Date.now() + 45_000; Date.now() < deadline; await sleep(100)) {
    const state = await ask(client, machine).catch((error: unknown) => void (last = cleanText(error)));
    if (!state) continue;
    if (state.phase === wanted) return state;
    if (state.phase === "failed") throw new Error(`the agent failed in ${machine.name}: ${state.failure}`);
    last = state.phase;
  }
  throw new Error(`${machine.name} never reached ${wanted}: ${last}`);
}

/** Virtax starts a host service again when it dies. This waits until ours answers. */
export async function killService(): Promise<void> {
  await promisify(execFile)("sudo", ["pkill", "-KILL", "-f", "^/var/lib/virtax/services/host/forkex/files/forkex/node "]);
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(100)) {
    if (await fetch(`${service}/healthz`, { signal: AbortSignal.timeout(1_000) }).then(({ ok }) => ok, () => false)) return;
  }
  throw new Error("Forkex's service did not come back");
}

export async function evidence(path: string): Promise<unknown> {
  const answer = await fetch(service + path);
  if (!answer.ok) throw new Error(`forkex answered ${answer.status} to ${path}: ${await answer.text()}`);
  return answer.json();
}

const soon = (): { wait: true; signal: AbortSignal } => ({ wait: true, signal: AbortSignal.timeout(60_000) });
export async function arrived(what: string, asked: Promise<Arrival>): Promise<void> {
  const arrival = await asked;
  if (!("arrived" in arrival)) throw new Error(`${what} did not happen: ${"why" in arrival ? arrival.why : "something else was asked of the machine"}`);
}
export const receipts = "/data/receipts.jsonl";
/** Counted inside the provider: what the receipts say is read only after all that Forkex says is on disk. */
export async function receiptCount(client: Client, provider: OciMachine): Promise<number> {
  const ran = await client.machine.exec(provider, ["sh", "-c", `wc -l < ${receipts}`], { timeout: 20 });
  if (ran.code !== 0) throw new Error(`counting the receipts: ${text(ran.errors).slice(0, 400)}`);
  return Number(text(ran.output));
}

/** Plays one case with a machine that is stopped at its barrier. Each machine's state is read before it is stopped. */
async function playRollback({ client, tracked, source, provider, what, name, points, progress }: {
  client: Client; tracked: Run; source: OciMachine; provider: OciMachine; what: Rollback; name: string; points: unknown[]; progress: (step: string) => void;
}): Promise<Recorded[]> {
  const first: Recorded = { id: source.id, from: null, replaces: null, waiting: await ask(client, source) };
  const finish = async (machine: OciMachine): Promise<GuestState> => {
    await ask(client, machine, "POST");
    return untilPhase(client, machine, "done");
  };
  if (what === "sleep") {
    await arrived("the hibernation", client.machine.hibernate(source, soon()));
    progress("asleep");
    await arrived("the wake", client.machine.wake(source, soon()));
    first.woken = await untilPhase(client, source, "barrier");
    progress("awake");
    first.done = await finish(source);
    return [first];
  }

  const saved = await tracked.point(source, { name: `${name}-point` });
  progress("point saved");
  if (what === "killed") {
    await ask(client, source, "POST");
    // The provider keeps its receipt at once and answers seconds later. The machine is stopped in between.
    for (const deadline = Date.now() + 10_000; (await receiptCount(client, provider)) < 2; await sleep(100)) {
      if (Date.now() > deadline) throw new Error("the provider never got the call to stop the machine in");
    }
    first.last = await ask(client, source);
    if (first.last.phase !== "running" || first.last.answers?.length !== 1) throw new Error(`the second call had ended before the machine was stopped: ${JSON.stringify(first.last)}`);
    await arrived("the stop by force", client.machine.stop(source, { force: true, wait: true, signal: AbortSignal.timeout(60_000) }));
    // It may have ended between that look and the stop. The ledger has it as claimed and no more when it did not.
    const { epochs, operations } = await tracked.report();
    const own = epochs.find(({ machine }) => machine === source.id)?.id, its = operations.filter(({ epoch }) => epoch === own).sort((a, b) => a.seq - b.seq);
    if (its.length !== 2 || its[0]!.response !== first.last.answers[0] || its[1]!.outcome !== null) throw new Error(`the second call had ended, or was never claimed, when the machine was stopped: ${JSON.stringify(its)}`);
    progress("stopped by force in its second call");
  } else first.done = await finish(source);

  const machines = [first];
  let current = source;
  for (let back = 1; back <= (what === "twice" ? 2 : 1); back++) {
    const began = performance.now();
    const replacement = await tracked.rollback(current, saved, { name: `${name}-back-${back}` });
    await client.machine.until(replacement, "running", { signal: AbortSignal.timeout(60_000) });
    const point: Record<string, unknown> = { id: saved.point.id, of: saved.point.of, rolledBackMs: Math.round(performance.now() - began) };
    points.push(point);
    if (what !== "killed") {
      const stopping = performance.now();
      await arrived("the stop", client.machine.stop(current, soon()));
      point["stoppedMs"] = Math.round(performance.now() - stopping);
    }
    progress("rolled back");
    const waiting = await untilPhase(client, replacement, "barrier");
    machines.push({ id: replacement.id, from: saved.point.of, replaces: current.id, waiting, done: await finish(replacement) });
    current = replacement;
  }
  return machines;
}

/** What it throws can be printed as it is, also by a program that catches nothing. */
export const runExperiment = (options: RunOptions): Promise<string> => play(options).catch((error: unknown) => { throw cleanError(error); });

async function play(options: RunOptions): Promise<string> {
  const { agent, rollback } = options;
  /** Whether the agent has Forkex, and whether it is the one that a library writes the call spans of. */
  const tallied = agent === "forkex" || agent === "openai-forkex", isLibrary = agent === "openai" || agent === "openai-forkex";
  if (rollback && (!tallied || options.checkpoint !== "between" || options.flush || options.nested || options.kill || options.program)) {
    throw new Error("a rollback takes the forkex agent, or openai-forkex, at the checkpoint between, with no flush, nested fork, kill or other program");
  }
  const client = await connect();
  const run = `${options.agent}-${options.checkpoint}${options.flush ? "-flush" : ""}${options.nested ? "-nested" : ""}${options.kill ? `-kill-${options.kill.what}` : ""}${rollback ? `-rollback-${rollback}` : ""}-${rollback ? 0 : options.children}-${randomUUID().slice(0, 6)}`;
  const directory = join(options.directory, run);
  mkdirSync(directory, { recursive: true });
  const tracked = new Run(client, { run, service }), { labels } = tracked;
  const started = Date.now();
  // On stderr, because stdout is for results.
  const progress = (step: string): void => console.error(`${((Date.now() - started) / 1000).toFixed(1)}s ${options.named ? `${run}: ` : ""}${step}`);
  const manifest: Record<string, unknown> = {
    run, kind: "live", agent: options.agent, checkpoint: options.checkpoint, flush: options.flush, ...(options.kill ? { kill: options.kill } : {}), ...(rollback ? { rollback } : {}), startedAt: new Date().toISOString(),
    commit: copy().commit, virtax: process.env["VIRTAX_VERSION"] ?? "0.1.26", node: process.version,
  };

  const copied = (from: Disk | DiskId): Promise<Disk> => copyDisk(client, from, labels);
  const boot = (name: string, network: Network, files: Record<string, string>): Promise<OciMachine> => bootMachine(client, { name: `${run}-${name}`, labels, network, files });

  try {
    const network = await client.network.create({ name: run, labels });
    const provider = await boot("provider", network, { "/app/main.mjs": readFileSync("dist/recorder.mjs", "utf8") });
    const { ip } = await client.machine.net(provider, "eth0");
    const source = await boot("source", network, {
      "/app/main.mjs": readFileSync(options.program ?? (isLibrary ? "dist/library.mjs" : "dist/guest.mjs"), "utf8"),
      "/app/config.json": JSON.stringify({ run, agent: options.agent, checkpoint: options.checkpoint, flush: options.flush, provider: `http://${ip}:9101/${isLibrary ? "v1" : ""}`, forkex: service, ...(options.kill ? { delay: 2_500 } : rollback === "killed" ? { delay: 5_000 } : {}) }),
    });
    progress("machines booted");
    await untilPhase(client, source, "barrier");
    progress("agent paused, ready for the point");

    if (tallied) await tracked.expect(source);
    const points: unknown[] = [];
    manifest["points"] = points;
    const playForks = async (): Promise<Recorded[]> => {
      const machines = [source];
      const parents = new Map<string, string>();
      /** Nobody tells the service about a stock run, so its forks are made with Virtax alone. */
      const forkStock = async (from: OciMachine, count: number, name: string): Promise<{ point: OciPoint; machines: OciMachine[] }> => {
        const point = await client.machine.capture(from, { name, labels }, { wait: true });
        progress("point saved");
        // Every creation is waited for, even after one fails: a machine made later would miss the cleanup.
        const made = await Promise.allSettled(Array.from({ length: count }, async (_, index) => client.machine.create({
          name: `${name}-${index + 1}`, labels, from: await client.image.point(point, { disk: await copied(point.disks["boot"]!) }), devices: [client.machine.device.net({ name: "eth0", network })],
        })));
        const failed = made.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        return { point, machines: made.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])) };
      };
      const fork = async (from: OciMachine, name: string, count: number): Promise<OciMachine[]> => {
        const began = performance.now();
        const { point, machines } = tallied ? await tracked.fork(from, count, { name: `${run}-${name}` }) : await forkStock(from, count, `${run}-${name}`);
        progress(tallied ? "point saved, copies made" : "copies made");
        for (const { id } of machines) parents.set(id, point.of);
        await Promise.all(machines.map((machine) => client.machine.until(machine, "running", { signal: AbortSignal.timeout(60_000) })));
        points.push({ id: point.id, of: point.of, forkedMs: Math.round(performance.now() - began) });
        progress("copies running");
        return machines;
      };
      if (options.children > 0) machines.push(...await fork(source, "child", options.children));
      if (options.nested) {
        const child = machines[1];
        if (!child) throw new Error("a nested fork needs a child");
        await ask(client, child);
        machines.push(...await fork(child, "grandchild", 1));
      }
      const waiting = await Promise.all(machines.map((machine) => ask(client, machine)));
      const { kill } = options;
      const killed = kill?.what === "fork" ? machines.at(-1) : undefined;
      let struck = false, failed = false;
      const release = async (): Promise<void> => {
        // Children go first, so nothing leans on the source being heard before its forks.
        for (const machine of [...machines].reverse()) await ask(client, machine, "POST").catch((error: unknown) => {
          if (machine === killed && struck) return;
          failed = true;
          throw error;
        });
        progress("released");
      };
      const strike = async (): Promise<void> => {
        if (!kill) return;
        await sleep(kill.after);
        if (failed) return;
        struck = true;
        progress(killed ? "killing one copy" : "killing Forkex");
        await (killed ? client.machine.stop(killed, { force: true, wait: true }) : killService());
        if (!killed) progress("Forkex is back");
      };
      // Both are waited for, even after one fails: a machine still being stopped would get in the way of the cleanup.
      for (const result of await Promise.allSettled([release(), strike()])) if (result.status === "rejected") throw result.reason;
      const done = await Promise.all(machines.map((machine) => (machine === killed ? undefined : untilPhase(client, machine, "done"))));
      return machines.map(({ id }, index) => ({ id, from: parents.get(id) ?? null, replaces: null, waiting: waiting[index], done: done[index] }));
    };
    const machines = rollback ? await playRollback({ client, tracked, source, provider, what: rollback, name: run, points, progress }) : await playForks();
    manifest["machines"] = machines;

    if (!options.program) {
      const write = (file: string, value: unknown): void => writeFileSync(join(directory, file), JSON.stringify(value, null, 1) + "\n");
      if (tallied) {
        // Forkex's answer is on disk before the receipts are read.
        write("ledger.json", await tracked.report());
      }
      if (rollback) {
        const memory: Record<string, unknown> = {};
        for (const { id } of machines) memory[id] = await tracked.memory(id);
        write("undone.json", { undone: await tracked.undone(), memory });
      }
      const of = machines.map(({ id }) => `&machine=${id}`).join("");
      write("deliveries.json", await evidence(`/forkex/deliveries?run=${run}${of}`));
      // Undone calls are marked only in the trace of a whole run. A stock run has no declared machines, so it names them.
      write("traces.json", await evidence(`/forkex/traces?run=${run}${tallied ? "" : of}`));
      writeFileSync(join(directory, "receipts.jsonl"), await client.machine.fs.readText(provider, receipts));
    }
    manifest["outcome"] = "completed";
  } catch (error) {
    manifest["outcome"] = "failed";
    manifest["failure"] = cleanText(error);
    throw error;
  } finally {
    manifest["elapsedMs"] = Date.now() - started;
    // Only what carries this run's own label.
    const left = await clean(client, run).then(({ stays }) => stays, (error: unknown) => [cleanText(error)]);
    if (left.length > 0) manifest["cleanupFailures"] = left;
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n");
    await client.close();
  }
  progress("done");
  return directory;
}
