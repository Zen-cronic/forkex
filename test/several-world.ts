// Three made-up workers for the live runner's `--workers`: Virtax's fake control plane, a real journal and hand-over for each
// worker, and a real collector. The machines' agents are played here, each with a client written by hand that is copied with its machine.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "virtax/testing";
import { Collector } from "../src/core/collector.ts";
import { Station } from "../src/core/station.ts";
import { serveCollector } from "../src/service/collect.ts";
import { handOver } from "../src/service/hand-over.ts";
import { Memory, type Cluster } from "./workers.ts";

/** Nothing that is printed or recorded may have one of these. */
export const names = ["ana-laptop", "ben-desk", "cy-rack"] as const;
export const token = "a-token-of-a-test-with-enough-letters-in-it";
interface Agent { memory: Memory; marker: string; phase: string; answers: string[]; calling: string[]; trace: string; root: string; run: string; provider: string }
interface Kept { id: string; name: string; on: string; labels?: Record<string, string>; shape: { devices: { net?: { address?: string; ip?: string } }[] } }

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const listening = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

export class SeveralWorld {
  readonly scratch = mkdtempSync(join(tmpdir(), "forkex-several-"));
  /** What --cut and --restore were asked, in order. */
  readonly power: string[] = [];
  /** The programs to give to the runner. */
  readonly programs = { entries: join(this.scratch, "print entries"), cut: join(this.scratch, "cut"), restore: join(this.scratch, "restore") };
  readonly database = join(this.scratch, "collector.db");
  readonly collector = new Collector(this.database);
  url = "";
  /** Called before the answer to a call of an agent. A test can break something there. */
  onCall: (machine: Kept, task: string) => void = () => {};
  /** The files of the provider's machine, by run. */
  cluster!: Awaited<ReturnType<typeof control>>;
  readonly #stations = new Map<string, { station: Station; stop: AbortController }>();
  readonly #agents = new Map<string, Agent>();
  readonly #points = new Map<string, Agent>();
  readonly #dark = new Set<string>();
  readonly #servers: Server[] = [];
  readonly #before = { cwd: process.cwd(), env: { ...process.env } };

  static async start(): Promise<SeveralWorld> {
    const world = new SeveralWorld();
    const service = serveCollector(world.collector, { token }), power = createServer((request, response) => {
      const [, what, worker] = request.url!.split("/") as [string, "cut" | "restore", string];
      world.power.push(`${what} ${decodeURIComponent(worker)}`);
      if (what === "cut") world.#cut(decodeURIComponent(worker));
      else setTimeout(() => world.#restore(decodeURIComponent(worker)), 300);
      response.end();
    });
    world.#servers.push(service, power);
    world.url = `http://127.0.0.1:${await listening(service)}`;
    const port = await listening(power);
    const script = (path: string, text: string): void => writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    for (const what of ["cut", "restore"] as const) script(world.programs[what], `exec "${process.execPath}" -e 'fetch("http://127.0.0.1:${port}/${what}/"+encodeURIComponent(process.argv[1]))' "$1"`);
    script(world.programs.entries, `exec "${process.execPath}" --no-warnings "${new URL("../src/live/entries.ts", import.meta.url).pathname}" "${world.database}" "$1"`);
    for (const name of names) world.#light(name);

    world.cluster = await control({ exec: ({ machine, command }) => world.#exec(machine, command.join(" ")) });
    const { state } = world.cluster, [worker] = state["members"] as Record<string, unknown>[];
    state["members"] = names.map((name, index) => ({ ...worker, node: { worker: { name, at: `10.0.0.${index + 11}` } } }));
    const points = state["points"] as Map<string, { of: string }>, set = points.set.bind(points);
    points.set = (id, point) => {
      const its = world.#agent(point.of);
      if (!world.#points.has(id)) world.#points.set(id, { ...its, memory: its.memory.copy(), answers: [...its.answers], calling: [...its.calling] });
      set(id, point);
      return points;
    };
    mkdirSync(join(world.scratch, "dist"));
    for (const bundle of ["guest", "recorder"]) writeFileSync(join(world.scratch, `dist/${bundle}.mjs`), `// ${bundle}\n`);
    process.chdir(world.scratch);
    Object.assign(process.env, { VIRTAX_API: `127.0.0.1:${world.cluster.server.port}`, VIRTAX_API_KEY: "a-test-key", FORKEX_SERVICE: world.url, FORKEX_COLLECT_TOKEN: token, GITHUB_SHA: "0".repeat(40) });
    return world;
  }
  async close(): Promise<void> {
    process.chdir(this.#before.cwd);
    for (const name of ["VIRTAX_API", "VIRTAX_API_KEY", "FORKEX_SERVICE", "FORKEX_COLLECT_TOKEN", "GITHUB_SHA"]) {
      if (this.#before.env[name] === undefined) delete process.env[name];
      else process.env[name] = this.#before.env[name];
    }
    for (const { stop } of this.#stations.values()) stop.abort();
    await this.cluster.close();
    for (const server of this.#servers) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(this.scratch, { recursive: true, force: true });
  }
  get machines(): Kept[] {
    return [...(this.cluster.state["machines"] as Map<string, Kept>).values()];
  }
  /** What a run left behind, by kind. */
  left(): Record<string, string[]> {
    const labelled = (kind: string): string[] => [...(this.cluster.state[kind] as Map<string, { id: string; labels?: Record<string, string> }>).values()].filter(({ labels }) => labels?.["forkex.run"]).map(({ id }) => id);
    return Object.fromEntries(["machines", "points", "disks", "networks"].map((kind) => [kind, labelled(kind)]));
  }

  #light(name: string): void {
    const station = this.#stations.get(name)?.station ?? new Station(":memory:", { worker: name }), stop = new AbortController();
    this.#stations.set(name, { station, stop });
    void handOver(station, { url: this.url, token, signal: stop.signal });
  }
  #cut(name: string): void {
    this.#dark.add(name);
    this.#stations.get(name)!.stop.abort();
  }
  /** Its machines come back with the same ids and disks, and their programs begin anew. */
  #restore(name: string): void {
    if (!this.#dark.delete(name)) return;
    for (const { id, on } of this.machines) if (on === name) this.#agents.delete(id);
    this.#light(name);
  }
  #tell(on: string, machine: string, path: string, body: string): object | undefined {
    if (this.#dark.has(on)) throw new Error("the worker has no power");
    return this.#stations.get(on)!.station.tell(machine, path, body);
  }
  #agent(id: string): Agent {
    const known = this.#agents.get(id);
    if (known) return known;
    const { name } = this.machines.find((one) => one.id === id)!, from = this.#pointOf(id);
    let agent: Agent;
    if (from) agent = { ...from, memory: from.memory.copy(id), answers: [...from.answers], calling: [...from.calling] };
    else {
      // A copy has the files of its source, and so the same configuration.
      const run = this.machines.find((one) => one.id === id)!.labels!["forkex.run"]!;
      const workers = { tell: (worker: string, machine: string, path: string, body: string) => this.#tell(worker, machine, path, body) } as unknown as Cluster;
      agent = { memory: new Memory(workers, id, run), marker: randomUUID(), phase: "running", answers: [], calling: [], trace: hex(16), root: hex(8), run, provider: this.machines.find((one) => one.name === `${run}-provider`)!.id };
    }
    if (name.endsWith("-provider")) throw new Error("the provider has no agent");
    this.#agents.set(id, agent);
    return agent;
  }
  /** The memory in the point that a machine was made from, unless its worker has lost its power since. */
  #pointOf(id: string): Agent | undefined {
    const made = this.#made.get(id);
    this.#made.delete(id);
    return made === undefined ? undefined : this.#points.get(made);
  }
  readonly #made = new Map<string, string>();
  /** Which point each new machine is of, from what the control plane was asked. */
  #learn(): void {
    const calls = this.cluster.server.calls as { method: string; request?: Record<string, any> }[];
    for (const { id, name } of this.machines) {
      if (this.#agents.has(id) || this.#known.has(id)) continue;
      const point = calls.find(({ method, request }) => method === "Machine.Create" && (request?.["described"]?.["name"] ?? request?.["name"]) === name)?.request?.["start"]?.["point"]?.["point"] as string | undefined;
      this.#known.add(id);
      if (point) this.#made.set(id, point);
    }
  }
  readonly #known = new Set<string>();

  #exec(id: string, command: string): { output: string } {
    this.#learn();
    const its = this.machines.find((one) => one.id === id)!;
    if (this.#dark.has(its.on)) throw new Error(`the worker ${its.on} does not answer`);
    if (command.includes("wc -l")) return { output: `${this.#receipts(id).length}\n` };
    const agent = this.#agent(id), { pathname, searchParams } = new URL(/fetch\("([^"]+)"/.exec(command)![1]!);
    if (/method:\s*"POST"/.test(command)) {
      if (pathname === "/call") this.#call(id, agent, searchParams.get("task")!, Number(searchParams.get("delay")));
      if (pathname === "/close") this.#finish(id, agent);
    }
    const { phase, marker, answers, calling } = agent;
    return { output: JSON.stringify({ phase, marker, answers, calling, counter: 1, startedAt: 1, pid: 1, wall: Date.now() }) };
  }
  #receipts(provider: string): string[] {
    return Buffer.from(this.cluster.files(provider).get("/data/receipts.jsonl")?.bytes ?? "").toString().split("\n").filter(Boolean);
  }
  #on(id: string): string {
    return this.machines.find((one) => one.id === id)!.on;
  }
  #call(id: string, agent: Agent, task: string, delay: number): void {
    const { memory } = agent, claimed = memory.claim(this.#on(id)), answer = `msg_${randomUUID()}`;
    agent.calling.push(task);
    const net = this.machines.find((one) => one.id === id)!.shape.devices.find((device) => device.net)!.net!;
    const lines = [...this.#receipts(agent.provider), JSON.stringify({ id: answer, at: new Date().toISOString(), from: `::ffff:${net.ip ?? net.address}`, cents: 10, asked: { run: agent.run, task, delay } })];
    this.cluster.files(agent.provider).set("/data/receipts.jsonl", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(`${lines.join("\n")}\n`) });
    this.onCall(this.machines.find((one) => one.id === id)!, task);
    const end = (): void => {
      // A machine whose worker lost its power has another agent since, or none.
      if (this.#agents.get(id) !== agent || this.#dark.has(this.#on(id))) return;
      memory.settle(this.#on(id), claimed, answer);
      agent.calling.splice(agent.calling.indexOf(task), 1);
      agent.answers.push(answer);
      this.#span(id, agent, { name: "chat", spanId: hex(8), parentSpanId: agent.root, attributes: [{ key: "gen_ai.response.id", value: { stringValue: answer } }] });
    };
    if (delay === 0) end();
    // A quarter of the time is enough for a move here. The longest calls are never answered.
    else setTimeout(end, delay / 4).unref();
  }
  #finish(id: string, agent: Agent): void {
    this.#span(id, agent, { name: "invoke_agent", spanId: agent.root });
    agent.memory.close(this.#on(id));
    agent.phase = "done";
  }
  #span(id: string, { trace }: Agent, span: object): void {
    const at = `${BigInt(Date.now()) * 1_000_000n}`;
    this.#tell(this.#on(id), id, "/v1/traces", JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "coding-agent" }, spans: [{ traceId: trace, kind: 3, startTimeUnixNano: at, endTimeUnixNano: at, ...span }] }] }] }));
  }
}
