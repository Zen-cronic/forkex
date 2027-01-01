// What the tests of `forkex watch --check` share: a control plane of Virtax whose events the test holds in its hand, the
// real host service, and the command as a process between them.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { control, Failed, type Control, type Handlers } from "virtax/testing";
import { Ledger, type Report } from "../src/core/ledger.ts";
import { serve, tell } from "../src/service/server.ts";

export const key = "vx_key_of_the_test_0123456789", gapLine = "Virtax's events have a gap, so a copy may be missing here.";
export const openLine = "A fork isn't declared yet, or the report is shortened, so a machine may be missing here.";
export const nap = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
export const within = async (done: () => boolean, ms = 20_000): Promise<boolean> => {
  for (const until = performance.now() + ms; !done() && performance.now() < until;) await nap(20);
  return done();
};
const ends: (() => unknown)[] = [], scratch = mkdtempSync(join(tmpdir(), "forkex-check-"));
/** For the end of a file: nothing that its tests began goes on. */
export async function endAll(): Promise<void> {
  for (const end of ends) await end();
  rmSync(scratch, { recursive: true, force: true });
}

type Raw = Record<string, any>;
export const made = (machine: string): Raw => ({ machine_created: { machine } });
export const took = (point: string, of: string): Raw => ({ point_captured: { point, of } });
export const other = (): Raw => ({ changed: {} });
export const leader = (): Raw => ({ leader_elected: { node: "control-2" } });

/** A control node's log, in its memory, and the streams that follow it. Several events can be at one place. */
export class Plane {
  #log: Raw[] = [];
  readonly #following = new Set<Raw>();
  #control!: Control;
  /** The point each machine started from, or null for one made anew. What is not here Virtax doesn't know. */
  readonly from = new Map<string, string | null>();
  /** Machines that ran already when they were asked for: Virtax has forgotten what they started from. */
  readonly forgotten = new Set<string>();
  /** Which machine a point was taken of, for who asks. */
  readonly points = new Map<string, string>();
  /** What an answer has to wait for: a machine's, or that of the events asked for once more. */
  readonly held = new Map<string, Promise<void>>();
  /** Whether it refuses to give the events once more, and repeats the key as it does. */
  refuses = false;
  /** What this control node says the time is. */
  time = 1;
  /** When each thing was asked for. */
  readonly asked: { what: string; at: number; request: Raw }[] = [];

  #ask(what: string, request: Raw): void { this.asked.push({ what, at: performance.now(), request }); }
  /** What Virtax answers who asks for events. */
  async events(call: any): Promise<void> {
    const request = call.request as Raw, { machine } = request, after = request["after"] === undefined ? undefined : Number(request["after"]);
    const about = (event: Raw): boolean => !machine || Object.values(event).some((one) => one?.machine === machine);
    if (request["follow"] === false || machine) {
      this.#ask(machine ? "past" : "again", request);
      if (!machine && this.refuses) throw new Failed("forbidden", `refused ${call.metadata.get("authorization")[0]}`);
      if (!machine) await this.held.get("again");
      for (const event of this.#log) if (about(event) && (!after || event["at"] > after)) call.write(event);
      return;
    }
    this.#ask("follow", request);
    for (const event of this.#log) if (after !== undefined && event["at"] > after) call.write(event);
    this.#following.add(call);
    await new Promise<void>((resolve) => { call.once("cancelled", resolve); call.once("let go", resolve); });
    this.#following.delete(call);
  }
  static async start(handlers: Handlers = {}): Promise<Plane> {
    const plane = new Plane();
    const own: Handlers = {
      "Cluster.Events": (call: any) => plane.events(call),
      "Machine.Get": async ({ request: { machine } }: any) => {
        plane.#ask("machine", { machine });
        await plane.held.get(machine);
        const from = plane.from.get(machine);
        if (from === undefined) throw new Failed("missing", "no such machine", { machine });
        return plane.forgotten.has(machine) ? { id: machine, phase: "PHASE_RUNNING", wanted: "PHASE_RUNNING" } : { id: machine, phase: "PHASE_STOPPED", wanted: "PHASE_RUNNING", ...(from === null ? {} : { from }) };
      },
      "Point.Get": ({ request: { point } }: any) => {
        plane.#ask("point", { point });
        const of = plane.points.get(point);
        if (of === undefined) throw new Failed("missing", "no such point", { point });
        return { id: point, of, ready: true };
      },
    };
    plane.#control = await control({ handlers: { ...own, ...handlers } });
    plane.#control.state["controls"][0].at = "control.invalid";
    ends.push(() => { plane.letGo(); return plane.#control.close(); });
    return plane;
  }
  get port(): number { return this.#control.server.port; }
  get calls(): Control["server"]["calls"] { return this.#control.server.calls; }
  get followed(): number { return this.#following.size; }
  /** These happen, all at this place. */
  say(at: number, ...events: Raw[]): void {
    this.note(at, ...events);
    this.tell(at, ...events);
  }
  /** Every stream tells them, and they are not in the log. */
  tell(at: number, ...events: Raw[]): void {
    for (const call of this.#following) for (const event of events) call["write"]({ at, time: { seconds: this.time }, ...event });
  }
  /** They are in the log, and no stream tells them. */
  note(at: number, ...events: Raw[]): void {
    this.#log.push(...events.map((event) => ({ at, time: { seconds: this.time }, ...event })));
    this.#log.sort((a, b) => a["at"] - b["at"]);
  }
  /** Every stream breaks off. */
  letGo(): void { for (const call of this.#following) call["emit"]("let go"); }
  /** The control node starts again, with this in its log. */
  again(...log: [at: number, event: Raw][]): void {
    this.#log = [];
    for (const [at, event] of log) this.note(at, event);
    this.letGo();
  }
}

/** The real host service, with the time at which each report was asked for. */
export class Service {
  readonly ledger: Ledger;
  readonly reports: number[] = [];
  /** All that it was sent, and the headers. */
  readonly heard: string[] = [];
  url = "";
  /** What a report has to wait for. */
  slow: Promise<void> | undefined;
  #server!: Server;
  private constructor(limits: { problems?: number }) { this.ledger = new (Ledger as unknown as new (path: string, now: undefined, limits: object) => Ledger)(":memory:", undefined, limits); }
  static async start(limits: { problems?: number } = {}): Promise<Service> {
    const service = new Service(limits), real = serve(service.ledger, { whoIs: async () => undefined, isHost: () => true });
    service.#server = createServer(async (asked: IncomingMessage, answer) => {
      service.heard.push(`${asked.method} ${asked.url} ${asked.rawHeaders.join(" ")}`);
      if (asked.url?.startsWith("/forkex/report")) {
        service.reports.push(performance.now());
        await service.slow;
      }
      real.emit("request", asked, answer);
    });
    await new Promise<void>((resolve) => service.#server.listen(0, "127.0.0.1", resolve));
    service.url = `http://127.0.0.1:${(service.#server.address() as AddressInfo).port}`;
    ends.push(() => service.gone());
    return service;
  }
  declare(...machines: [machine: string, from: string | null][]): void {
    for (const [machine, from] of machines) this.ledger.expect("r", [from === null ? { machine, from } : { machine, from, at: Date.now() }]);
  }
  /** The machine makes one call, and closes. */
  work(machine: string): void {
    const say = (path: string, body: object): any => tell(this.ledger, machine, path, JSON.stringify({ run: "r", missed: 0, open: [], nonce: `${machine}-${path}`, ...body }));
    const { granted } = say("/forkex/claim", { epoch: null, last: 0, name: "chat", input: "h" });
    say("/forkex/settle", { ...granted, current: granted.epoch, last: 1, outcome: "ok", response: `msg-of-${machine}` });
    say("/forkex/present", { epoch: granted.epoch, last: 1, came: null });
  }
  /** A machine says two different things of one call, and then of another: two problems. */
  contradict(machine: string): void {
    const say = (path: string, body: object): any => tell(this.ledger, machine, path, JSON.stringify({ run: "r", missed: 0, open: [], ...body }));
    let epoch: string | null = null;
    for (const last of [0, 1]) {
      const { granted } = say("/forkex/claim", { epoch, last, nonce: `claim-${last}`, name: "chat", input: "h" });
      epoch = granted.epoch;
      for (const answer of ["one", "other"]) say("/forkex/settle", { ...granted, current: epoch, last: last + 1, nonce: `${answer}-${last}`, outcome: "ok", response: `msg-${answer}-${last}` });
    }
  }
  report(): Report { return this.ledger.report("r"); }
  async gone(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => { this.#server.close(() => resolve()); });
  }
}

/** The command's own process, which gets the signals and gives the exit code. Through npx neither would arrive. */
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url)), onlyFake = new URL("only-fake.ts", import.meta.url).href;
export class Command {
  out = "";
  err = "";
  /** What it had printed when it was first told to stop, and when that was. */
  before = "";
  stopped = 0;
  ended = 0;
  readonly child: ChildProcess;
  constructor(args: string[], env: Record<string, string | undefined>) {
    const { VIRTAX_API: _, VIRTAX_API_KEY: __, FORKEX_SERVICE: ___, FORKEX_COLLECT_TOKEN: ____, ...rest } = process.env;
    this.child = spawn(process.execPath, ["--no-warnings", "--import", onlyFake, cli, ...args], { env: { ...rest, VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: key, LEFT: join(scratch, "left.txt"), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    ends.push(() => this.child.kill("SIGKILL"));
    this.child.stdout!.setEncoding("utf8").on("data", (part: string) => { this.out += part; });
    this.child.stderr!.setEncoding("utf8").on("data", (part: string) => { this.err += part; });
    this.child.once("close", () => { this.ended = performance.now(); });
  }
  get all(): string { return this.out + this.err; }
  signal(name: "SIGINT" | "SIGTERM" = "SIGINT"): void {
    if (!this.stopped) [this.before, this.stopped] = [this.out, performance.now()];
    this.child.kill(name);
  }
  /** Its exit code. It has to end by itself, and soon enough. */
  async code(ms = 32_000): Promise<number | null> {
    assert.ok(await within(() => this.ended > 0, ms), `it was still running ${ms} ms later: ${brief(this)}`);
    return this.child.exitCode;
  }
  /** The lines it printed after it was told to stop. */
  get answer(): string[] { return this.out.slice(this.before.length).split("\n").filter((line) => line.trim() !== ""); }
  /** What it says of each machine in its answer. */
  get kinds(): Record<string, string> {
    return Object.fromEntries(this.answer.flatMap((line) => { const [, machine, kind] = /^(\S+)\s+(same|differs|undeclared|unknown)\b/.exec(line) ?? []; return machine ? [[machine, kind!]] : []; }));
  }
  detail(machine: string): string { return this.answer.find((line) => line.split(/\s/)[0] === machine && /^\S+\s+(same|differs|undeclared|unknown)\b/.test(line)) ?? ""; }
}
export const brief = ({ all }: Command): string => all.replaceAll(key, "KEY").slice(-600);

export interface Scene { plane: Plane; service: Service; command: Command }
/** The command follows the cluster, and nothing has happened yet. */
export async function following(args = ["watch", "--check", "r"], { env = {}, handlers, limits }: { env?: Record<string, string | undefined>; handlers?: Handlers; limits?: { problems?: number } } = {}): Promise<Scene> {
  const plane = await Plane.start(handlers), service = await Service.start(limits);
  const command = new Command(args, { INSTEAD: String(plane.port), FORKEX_SERVICE: service.url, ...env });
  assert.ok(await within(() => plane.followed > 0 || command.child.exitCode !== null) && plane.followed > 0, `it never followed the cluster, and exited with ${command.child.exitCode}: ${command.err.replaceAll(key, "KEY").slice(0, 120)}`);
  return { plane, service, command };
}
/** A machine is made, from a point or anew, and the command has printed its line. */
export async function make({ plane, command }: Scene, at: number, machine: string, from: string | null): Promise<void> {
  plane.from.set(machine, from);
  plane.say(at, made(machine));
  assert.ok(await within(() => command.out.split("\n").slice(0, -1).some((line) => line.startsWith(`${machine} `))), `nothing was said of ${machine}: ${brief(command)}`);
}
/** S is made anew and declared, and a point is taken of it. */
export async function first(scene: Scene): Promise<void> {
  scene.service.declare(["S", null]);
  await make(scene, 10, "S", null);
  scene.plane.say(20, took("p", "S"));
}
/** The same, and C is made from that point and declared. */
export async function honest(scene: Scene): Promise<void> {
  await first(scene);
  await make(scene, 30, "C", "p");
  scene.service.declare(["C", "S"]);
}
export const well = (n: number): string => n === 1
  ? "The 1 declared machine is as Virtax saw it being made, and it saw no other copy of it."
  : `All ${n} declared machines are as Virtax saw them being made, and it saw no other copy of them.`;
export const bad = (n: number, of: number): string => (n === 1 ? `1 of ${of} machines doesn't agree or is not known, see above.` : `${n} of ${of} machines don't agree or are not known, see above.`);
/** What it answered. `missed` says why an exit 0 would be wrong. */
export async function answered({ command }: Scene, kinds: Record<string, string>, summary: readonly string[], missed?: string): Promise<void> {
  const code = await command.code();
  if (missed !== undefined) assert.notEqual(code, 0, `it exits 0, and ${missed}: ${brief(command)}`);
  assert.deepEqual(command.kinds, kinds, brief(command));
  for (const line of summary) assert.ok(command.answer.includes(line), `it doesn't say: ${line}\n${brief(command)}`);
  if (missed !== undefined) assert.doesNotMatch(command.out, /as Virtax saw/, "it says that all is well");
  for (const line of [gapLine, openLine]) assert.ok(summary.includes(line) || !command.all.includes(line), `it says, and should not: ${line}`);
  assert.equal(code, missed === undefined ? 0 : 1, brief(command));
}
