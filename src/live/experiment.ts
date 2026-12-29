// One live run: boot the workload, stop it at its barrier, capture one Point, fork N children,
// release every machine once, and keep the raw evidence. Asserts nothing about the counts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { connect, type Client, type Network, type OciMachine } from "virtax";
import type { Checkpoint } from "../guest/workload.ts";

export interface RunOptions {
  checkpoint: Checkpoint;
  children: number;
  exporting: "hold" | "flush";
  directory: string;
  /** The bundle the captured machine runs. */
  program?: string;
}
interface GuestState { phase: string; failure?: string; machine: string; held: number; pid: number; marker: string; startedAt: number; counter: number }

const image = "docker.io/library/node:24-slim";
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function ask(client: Client, machine: OciMachine, path = "/", method = "GET"): Promise<GuestState> {
  const script = `fetch("http://127.0.0.1:8080${path}",{method:"${method}"}).then(r=>r.text()).then(t=>process.stdout.write(t))`;
  const ran = await client.machine.exec(machine, ["node", "-e", script], { timeout: 20 });
  if (ran.code !== 0) throw new Error(`asking ${machine.name}: ${text(ran.errors).slice(0, 400)}`);
  return JSON.parse(text(ran.output)) as GuestState;
}

async function untilPhase(client: Client, machine: OciMachine, wanted: string): Promise<GuestState> {
  const deadline = Date.now() + 45_000;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const state = await ask(client, machine);
      if (state.phase === wanted) return state;
      if (state.phase === "failed") throw new Error(`workload failed: ${state.failure}`);
      last = state.phase;
    } catch (error) {
      last = String(error);
      if (last.includes("workload failed")) throw error;
    }
    await sleep(100);
  }
  throw new Error(`${machine.name} never reached ${wanted}: ${last}`);
}

export async function runExperiment(options: RunOptions): Promise<string> {
  const client = await connect();
  const runId = `run-${options.checkpoint}-${options.exporting}-${options.children}-${randomUUID().slice(0, 8)}`;
  const directory = join(options.directory, runId);
  mkdirSync(directory, { recursive: true });
  const cleanup: (() => Promise<unknown>)[] = [];
  const labels = { "forkline.run": runId };
  const started = Date.now();
  const manifest: Record<string, unknown> = { runId, kind: "live", options: { ...options, directory: undefined }, startedAt: new Date().toISOString() };

  const machineWith = async (name: string, network: Network, program: string, files: Record<string, string>): Promise<OciMachine> => {
    const machine = await client.machine.create({
      name: `${runId}-${name}`, labels, from: await client.image.oci(image), cpus: 1, memory: 512 * 1024 * 1024,
      command: ["sh", "-c", `mkdir -p /app /data; while [ ! -f /app/ready ]; do sleep 0.05; done; exec node ${program}`],
      devices: [client.machine.device.net({ name: "eth0", network })],
    });
    cleanup.push(async () => {
      await client.machine.stop(machine, { force: true, wait: true });
      await client.machine.remove(machine, { disks: "all" });
    });
    await client.machine.until(machine, "running");
    for (const [path, content] of Object.entries(files)) await client.machine.fs.write(machine, path, content);
    await client.machine.fs.write(machine, "/app/ready", "");
    return machine;
  };

  try {
    const network = await client.network.create({ name: runId, labels });
    cleanup.push(() => client.network.remove(network));
    const recorder = await machineWith("recorder", network, "/app/main.mjs", { "/app/main.mjs": readFileSync("dist/recorder.mjs", "utf8") });
    const at = (await client.machine.net(recorder, "eth0")).ip;
    const config = { runId, checkpoint: options.checkpoint, exporting: options.exporting, providerUrl: `http://${at}:9101/`, receiverUrl: `http://${at}:9102/v1/traces` };
    const source = await machineWith("source", network, "/app/main.mjs", {
      "/app/main.mjs": readFileSync(options.program ?? "dist/guest.mjs", "utf8"), "/app/config.json": JSON.stringify(config),
    });

    const atBarrier = await untilPhase(client, source, "barrier");
    const machines = [source];
    let captureMs: number | undefined;
    if (options.children > 0) {
      const before = performance.now();
      const point = await client.machine.capture(source, { name: runId, labels }, { wait: true });
      captureMs = performance.now() - before;
      cleanup.push(() => client.point.remove(point));
      manifest["point"] = { id: point.id, of: point.of };
      for (let n = 1; n <= options.children; n++) {
        const child = await client.machine.create({
          name: `${runId}-child-${n}`, labels, from: await client.image.point(point),
          devices: [client.machine.device.net({ name: "eth0", network })],
        });
        cleanup.push(async () => {
          await client.machine.stop(child, { force: true, wait: true });
          await client.machine.remove(child, { disks: "all" });
        });
        await client.machine.until(child, "running");
        machines.push(child);
      }
    }
    // All machines sit at the same copied barrier; nothing has been released yet.
    const waiting = await Promise.all(machines.map((machine) => ask(client, machine)));
    await sleep(500);
    const later = await Promise.all(machines.map((machine) => ask(client, machine)));
    for (const machine of machines) await ask(client, machine, `/release?machine=${machine.id}`, "POST");
    const done = await Promise.all(machines.map((machine) => untilPhase(client, machine, "done")));

    manifest["captureMs"] = captureMs;
    manifest["atBarrier"] = atBarrier;
    manifest["machines"] = await Promise.all(machines.map(async (machine, index) => ({
      id: machine.id, role: index === 0 ? "source" : "child", ip: (await client.machine.net(machine, "eth0")).ip,
      waiting: waiting[index], later: later[index], done: done[index],
    })));
    for (const file of ["receipts.jsonl", "deliveries.jsonl"]) {
      const content = await client.machine.fs.readText(recorder, `/data/${file}`).catch(() => "");
      writeFileSync(join(directory, file), content);
    }
    manifest["outcome"] = "completed";
  } catch (error) {
    manifest["outcome"] = "failed";
    manifest["failure"] = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw error;
  } finally {
    manifest["elapsedMs"] = Date.now() - started;
    const left: string[] = [];
    // Only what this run made, newest first.
    for (const undo of cleanup.reverse()) await undo().catch((error: unknown) => left.push(String(error)));
    if (left.length > 0) manifest["cleanupFailures"] = left;
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    await client.close();
  }
  return directory;
}
