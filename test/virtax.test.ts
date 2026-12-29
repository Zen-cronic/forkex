// D1 to D8, E2, E6, E9, E10, F1, F2, F10 to F12, F16 to F19, G9, H2, H3, J1 to J5 and K2: the orchestrator helper, against a Virtax cluster and a service kept in memory, and against the real service.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client, CreateMachine, Described, DeviceState, DiskId, OciMachine, OciPoint, Waiting } from "virtax";
import { connect } from "virtax";
import { control } from "virtax/testing";
import { Ledger, type ClaimAnswer, type Expected, type Report } from "../src/core/ledger.ts";
import type { OtlpTraces } from "../src/core/otlp.ts";
import { serve } from "../src/service/server.ts";
import { Run } from "../src/virtax.ts";
import { loadMemoryOf, loadUndoneIn, neverCopied, type Memory as Remembrance, type UndoneInRun } from "./memory-of.ts";

type Orchestrated = Pick<Client, "machine" | "image" | "point" | "disk">;
/** What happened, in order, in the cluster and at the service. */
type Event =
  | { what: "capture"; of: string; described: Described }
  | { what: "ready"; point: string }
  | { what: "copy"; of: string; disk: string; described: Described }
  | { what: "create"; options: CreateMachine }
  | { what: "stop"; machine: string; force: boolean }
  | { what: "list"; of: "machines" | "disks"; labels: Labels }
  | { what: "remove machine"; machine: string; disks: string | undefined }
  | { what: "remove disk"; disk: string }
  | { what: "remove point"; point: string }
  | { what: "healthz"; now: number }
  | { what: "forking"; run: string | null; announcement: Announcement }
  | { what: "expect"; run: string | null; machines: Expected[] };
interface Announcement { id: string; source: string; count: number }
type Of<What extends Event["what"]> = Extract<Event, { what: What }>;
type Named = string | { id: string };
type Labels = Readonly<Record<string, string>>;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const idOf = (thing: Named): string => (typeof thing === "string" ? thing : thing.id);
const net = (name: string, network: string, ip: string): DeviceState =>
  ({ kind: "net", name, network: network as `net_${string}`, ip, mac: "02:00:00:00:00:01", egress: true, names: [] });

/**
 * A cluster in memory. As in Virtax, a Point is not ready when a capture answers unless it is waited for, a machine is
 * not stopped when a stop answers unless it is waited for, only a stopped machine can be removed, a disk belongs to one
 * machine, and a disk in use cannot be removed.
 */
class Cluster {
  readonly events: Event[] = [];
  readonly machines = new Map<string, OciMachine>();
  readonly points = new Map<string, OciPoint>();
  readonly disks = new Set<string>();
  /** Each decides whether the nth call of its kind fails, counted from 1. */
  failCreate: (nth: number) => Error | undefined = () => undefined;
  failCopy: (nth: number) => Error | undefined = () => undefined;
  failStop: (nth: number) => Error | undefined = () => undefined;
  failRemoveMachine: (nth: number) => Error | undefined = () => undefined;
  failRemoveDisk: (nth: number) => Error | undefined = () => undefined;
  failRemovePoint: (nth: number) => Error | undefined = () => undefined;
  /** As the ones above, but the thing is made, and only the reply is lost. */
  loseCreate: (nth: number) => Error | undefined = () => undefined;
  loseCopy: (nth: number) => Error | undefined = () => undefined;
  failList: (of: "machines" | "disks") => Error | undefined = () => undefined;
  /** Whether a listing that fails throws at once, in place of a promise that is rejected. */
  throwsAtOnce = false;
  /** What a machine is like as soon as it is made. */
  madeAs: Partial<OciMachine> = {};
  /** The labels of the disks that were given some. */
  readonly labelled = new Map<string, Labels>();
  createTakes: (nth: number) => number = () => 1;
  failCapture: Error | undefined;
  onCapture: (machine: string, point: string) => void = () => {};
  /** The Point each machine was made from, also once the machine is gone. */
  readonly madeFrom = new Map<string, string>();
  /** Disks the cluster itself gives each machine made from a Point, beside its boot disk. */
  extraDisks = 0;
  #ids = 0;
  readonly #calls = new Map<string, number>();

  of<What extends Event["what"]>(what: What): Of<What>[] {
    return this.events.filter((event): event is Of<What> => event.what === what);
  }

  add(over: Partial<OciMachine> = {}): OciMachine {
    const id = `mch_${++this.#ids}` as const;
    const machine: OciMachine = {
      id, kind: "oci", command: ["node"], args: [], env: {}, services: [], cpus: 1, memory: 2 ** 30, on: "worker-1", phase: "running", wanted: "running",
      needs: { architecture: "x86-64" }, shape: { kind: "oci", cpus: 1, memory: 2 ** 30, devices: [] },
      devices: [{ kind: "block", name: "boot", disk: `dsk_of_${id}`, boot: true }, net("net0", "net_a", `10.64.0.${this.#ids}`)], ...over,
    };
    this.machines.set(id, machine);
    for (const disk of disksOf(machine)) this.disks.add(disk);
    return machine;
  }

  #count(call: string): number {
    const nth = (this.#calls.get(call) ?? 0) + 1;
    this.#calls.set(call, nth);
    return nth;
  }
  #found(ref: Named): OciMachine {
    const machine = this.machines.get(idOf(ref));
    if (!machine) throw new Error(`no-such-machine ${idOf(ref)}`);
    return machine;
  }
  /** As Virtax lists: the things that have every label asked for. */
  #matching<Thing extends { labels?: Labels | undefined }>(of: "machines" | "disks", all: Thing[], { labels = {}, ...more }: { labels?: Labels } = {}): Thing[] {
    this.events.push({ what: "list", of, labels });
    assert.deepEqual(more, {}, "this fake lists by labels only");
    const failure = this.failList(of);
    if (failure) throw failure;
    return all.filter((thing) => Object.entries(labels).every(([key, value]) => thing.labels?.[key] === value));
  }
  #listed<Thing>(list: () => Thing[]): Promise<Thing[]> {
    return this.throwsAtOnce ? Promise.resolve(list()) : (async () => list())();
  }
  async #ready(id: string): Promise<OciPoint> {
    while (this.points.get(id)?.ready === false) await pause(1);
    const point = this.points.get(id);
    if (!point) throw new Error(`no-such-point ${id}`);
    return point;
  }
  #inUse(disk: string): boolean {
    return [...this.machines.values()].some((machine) => disksOf(machine).includes(disk as DiskId));
  }

  readonly client = {
    machine: {
      get: async (ref: Named) => this.#found(ref),
      list: (options?: { labels?: Labels }) => this.#listed(() => this.#matching("machines", [...this.machines.values()], options)),
      until: async (ref: Named, phase: string) => {
        while (this.#found(ref).phase !== phase) await pause(1);
        return this.#found(ref);
      },
      capture: async (ref: Named, described: Described = {}, waiting?: Waiting) => {
        const machine = this.#found(ref);
        this.events.push({ what: "capture", of: machine.id, described });
        if (this.failCapture) throw this.failCapture;
        const id = `pnt_${++this.#ids}` as const;
        this.onCapture(machine.id, id);
        // As Virtax gives them: the shape has every device, and the Point a copy of each disk, by the device's name.
        const devices = machine.devices.map((device) => (device.kind === "block" ? { kind: device.kind, name: device.name, disk: device.disk }
          : { kind: device.kind, name: device.name, network: device.network, ip: device.ip, egress: device.egress, names: device.names }));
        const disks = Object.fromEntries(machine.devices.flatMap((device) => (device.kind === "block" ? [[device.boot ? "boot" : device.name, `dsk_of_${id}${device.boot ? "" : `_${device.name}`}` as const]] : [])));
        const point: OciPoint = { ...described, id, kind: "oci", of: machine.id, shape: { ...machine.shape, devices }, disks, ready: false, needs: machine.needs };
        for (const disk of Object.values(disks)) this.disks.add(disk);
        // As in Virtax, a Point's disk keeps the labels of the disk it is a copy of.
        for (const device of machine.devices) if (device.kind === "block" && this.labelled.has(device.disk)) this.labelled.set(disks[device.boot ? "boot" : device.name]!, this.labelled.get(device.disk)!);
        this.points.set(id, point);
        setTimeout(() => {
          if (!this.points.has(id)) return;
          this.points.set(id, { ...point, ready: true });
          this.events.push({ what: "ready", point: id });
        }, 10);
        return waiting?.wait ? this.#ready(id) : point;
      },
      create: async (options: CreateMachine, waiting?: Waiting) => {
        const nth = this.#count("create");
        this.events.push({ what: "create", options });
        await pause(this.createTakes(nth));
        const failure = this.failCreate(nth);
        if (failure) throw failure;
        const { disk } = options.from;
        if (!this.disks.has(disk)) throw new Error(`no-such-disk ${disk}`);
        if (this.#inUse(disk)) throw new Error(`disk-in-use ${disk}`);
        const devices: DeviceState[] = [{ kind: "block", name: "boot", disk, boot: true }];
        for (const device of options.devices ?? []) devices.push(device.kind === "block" ? { ...device, boot: false } : net(device.name, device.network, `10.64.1.${nth}`));
        for (let n = 0; n < this.extraDisks; n++) devices.push({ kind: "block", name: `data${n}`, disk: `dsk_extra_${nth}_${n}`, boot: false });
        const machine = this.add({ devices, on: options.on ?? "worker-9", name: options.name, labels: options.labels, tags: options.tags, ...this.madeAs });
        if ("point" in options.from) this.madeFrom.set(machine.id, options.from.point);
        const lost = this.loseCreate(nth);
        if (lost) throw lost;
        return waiting?.wait ? { arrived: machine } : machine;
      },
      stop: async (ref: Named, options: { force?: boolean; wait?: true } = {}) => {
        const { id } = this.#found(ref);
        this.events.push({ what: "stop", machine: id, force: options.force === true });
        const failure = this.failStop(this.#count("stop"));
        if (failure) throw failure;
        const stopped = pause(5).then(() => {
          const machine: OciMachine = { ...this.#found(id), phase: "stopped", wanted: "stopped" };
          this.machines.set(id, machine);
          return machine;
        });
        return options.wait ? { arrived: await stopped } : { machine: id, wanted: "stopped" };
      },
      remove: async (ref: Named, options?: { disks?: "boot" | "all" }) => {
        const machine = this.#found(ref);
        this.events.push({ what: "remove machine", machine: machine.id, disks: options?.disks });
        const failure = this.failRemoveMachine(this.#count("remove machine"));
        if (failure) throw failure;
        if (machine.phase !== "stopped") throw new Error(`wrong-phase ${machine.id} is ${machine.phase}`);
        this.machines.delete(machine.id);
        const all = disksOf(machine);
        const removed = options?.disks === "all" ? all : options?.disks === "boot" ? all.slice(0, 1) : [];
        for (const disk of removed) this.disks.delete(disk);
        return { removed: machine.id, disks: removed, left: all.filter((disk) => !removed.includes(disk)) };
      },
    },
    image: {
      point: async (ref: OciPoint, options: { disk?: Named } = {}) => {
        const point = await this.#ready(ref.id);
        if (options.disk !== undefined) return { kind: "oci", disk: idOf(options.disk), point: point.id };
        // Virtax then makes a copy of its own, which carries no label and which nobody is told of.
        const disk = `dsk_unlabelled_${++this.#ids}`;
        this.disks.add(disk);
        return { kind: "oci", disk, point: point.id };
      },
    },
    point: {
      get: async (ref: Named) => {
        const point = this.points.get(idOf(ref));
        if (!point) throw new Error(`no-such-point ${idOf(ref)}`);
        return point;
      },
      remove: async (ref: Named) => {
        this.events.push({ what: "remove point", point: idOf(ref) });
        const point = this.points.get(idOf(ref));
        if (!point) throw new Error(`no-such-point ${idOf(ref)}`);
        const failure = this.failRemovePoint(this.#count("remove point"));
        if (failure) throw failure;
        this.points.delete(point.id);
        for (const disk of Object.values(point.disks)) this.disks.delete(disk);
      },
    },
    disk: {
      list: (options?: { labels?: Labels }) => this.#listed(() => this.#matching("disks", [...this.disks].map((id) => ({ id, size: 1, ready: true, frozen: false, labels: this.labelled.get(id) ?? {} })), options)),
      copy: async (ref: Named, described: Described = {}, waiting?: Waiting) => {
        const of = idOf(ref);
        if (!this.disks.has(of)) throw new Error(`no-such-disk ${of}`);
        const nth = this.#count("copy");
        const failure = this.failCopy(nth);
        if (failure) throw failure;
        const id = `dsk_copy_${++this.#ids}`;
        this.disks.add(id);
        if (described.labels) this.labelled.set(id, described.labels);
        this.events.push({ what: "copy", of, disk: id, described });
        const lost = this.loseCopy(nth);
        if (lost) throw lost;
        if (waiting?.wait) await pause(2);
        return { ...described, id, size: 1, ready: waiting?.wait === true, frozen: false };
      },
      remove: async (ref: Named) => {
        const id = idOf(ref);
        this.events.push({ what: "remove disk", disk: id });
        const failure = this.failRemoveDisk(this.#count("remove disk"));
        if (failure) throw failure;
        if (this.#inUse(id)) throw new Error(`disk-in-use ${id}`);
        if (!this.disks.delete(id)) throw new Error(`no-such-disk ${id}`);
      },
    },
  } as unknown as Orchestrated;
}
const disksOf = ({ devices }: OciMachine): DiskId[] => devices.flatMap((device) => (device.kind === "block" ? [device.disk] : []));

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const service = "http://forktallie.invalid:4318";
/** What the service answers to a declaration it has kept. */
const expected = (machines: readonly { machine: string }[]): Response => json({ expected: machines.map(({ machine }) => machine) });
const emptyReport = (run: string): Report => (({ run, verdict: "UNVERIFIED", count: 0, operations: [], epochs: [], problems: [], machines: [] }) as Report);
const traces: OtlpTraces = {
  resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }],
};

/** A cluster and a recorded service. `answer` may answer a request in the service's place, given how often its route was asked. */
function setting(run = "nightly", answer: (request: Request, nth: number) => Response | Promise<Response> | undefined = () => undefined) {
  const cluster = new Cluster();
  const requests: Request[] = [];
  // Far from the real clock, and never the same twice, so an `at` shows which reading it is.
  let now = 5_000_000;
  const fetched: typeof fetch = async (input, init) => {
    const asked = new Request(input, init);
    requests.push(asked.clone());
    const url = new URL(asked.url);
    const own = answer(asked.clone(), requests.filter((one) => new URL(one.url).pathname === url.pathname).length);
    if (own) return own;
    switch (`${asked.method} ${url.pathname}`) {
      case "GET /healthz":
        now += 1000;
        cluster.events.push({ what: "healthz", now });
        return json({ ok: true, version: null, now });
      case "POST /forktallie/forking": {
        const announcement = JSON.parse(await asked.text()) as Announcement;
        cluster.events.push({ what: "forking", run: url.searchParams.get("run"), announcement });
        return json({ forking: announcement.id });
      }
      case "POST /forktallie/expect": {
        const machines = JSON.parse(await asked.text()) as Expected[];
        cluster.events.push({ what: "expect", run: url.searchParams.get("run"), machines });
        return expected(machines);
      }
      case "GET /forktallie/report":
        return json(emptyReport(url.searchParams.get("run") ?? ""));
      case "GET /forktallie/traces":
        return json(traces);
      default:
        return json({ error: "no such route" }, 404);
    }
  };
  const declared = () => cluster.of("expect").map(({ machines }) => machines);
  return { cluster, requests, declared, fetched, run: new Run(cluster.client, { run, service, fetch: fetched }) };
}
const caught = async (work: () => Promise<unknown>): Promise<Error> => {
  try {
    await work();
  } catch (error) {
    assert.ok(error instanceof Error, "what is thrown is an Error");
    return error;
  }
  assert.fail("nothing was thrown");
};
const pathOf = ({ url }: Request): string => new URL(url).pathname;

// D1

test("D1: expect declares a first machine", async () => {
  const { cluster, run, requests } = setting();
  const machine = cluster.add();
  await run.expect(machine);
  assert.deepEqual(cluster.of("expect"), [{ what: "expect", run: "nightly", machines: [{ machine: machine.id, from: null }] }]);
  assert.equal(requests.at(-1)!.url, `${service}/forktallie/expect?run=nightly`);
  assert.deepEqual(run.labels, { "forktallie.run": "nightly" });
});

test("D1: a run's name is URL-encoded on every route", async () => {
  const awkward = "nightly/review 1&machine=x#ü?+%";
  const { cluster, run, requests } = setting(awkward);
  await run.expect(cluster.add());
  await run.report();
  await run.traces();
  const named = requests.map(({ url }) => new URL(url)).filter(({ pathname }) => pathname.startsWith("/forktallie/"));
  assert.deepEqual(named.map(({ pathname }) => pathname), ["/forktallie/expect", "/forktallie/report", "/forktallie/traces"]);
  for (const { pathname, searchParams, hash } of named) {
    assert.deepEqual([searchParams.get("run"), [...searchParams.keys()], hash], [awkward, ["run"], ""], pathname);
  }
});

test("D1: without a service given, the worker's own address is used", async () => {
  const { cluster, fetched, requests } = setting();
  await new Run(cluster.client, { run: "nightly", fetch: fetched }).expect(cluster.add());
  assert.equal(requests.at(-1)!.url, "http://10.64.255.201:4318/forktallie/expect?run=nightly");
});

// D2

test("D2: fork captures, waits, reads the service's clock, creates, then declares, in that order", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  await run.expect(source);
  const { point, machines }: { point: OciPoint; machines: OciMachine[] } = await run.fork(source, 3);
  assert.equal(new Set(machines.map(({ id }) => id)).size, 3);
  for (const { id } of machines) assert.ok(cluster.machines.has(id), "each answered machine is there");
  assert.equal(cluster.of("capture").length, 1);
  assert.equal(point.id, cluster.of("ready")[0]!.point);

  const { events } = cluster;
  const position = (what: Event["what"]): number => events.findIndex((event) => event.what === what);
  const firstCreate = position("create");
  const clock = events.findLast((event, index): event is Of<"healthz"> => event.what === "healthz" && index < firstCreate);
  assert.ok(clock && events.indexOf(clock) > position("ready"), "the clock is read once the Point is ready, before any creation");
  assert.deepEqual(declared(), [
    [{ machine: source.id, from: null }],
    machines.map(({ id }) => ({ machine: id, from: point.of, at: clock.now })),
  ], "the forks are declared in one request, at that time");
  assert.equal(events.at(-1)!.what, "expect", "nothing is declared before it is made");
  for (const { options } of cluster.of("create")) assert.equal("point" in options.from && options.from.point, point.id);
});

// D3

test("D3: a fork goes to the worker its source is on after the capture", async () => {
  const { cluster, run } = setting();
  const source = cluster.add({ on: "worker-1" });
  // The caller's own copy of the machine still says worker-1.
  cluster.onCapture = (id) => cluster.machines.set(id, { ...cluster.machines.get(id)!, on: "worker-2" });
  await run.fork(source, 2);
  assert.deepEqual(cluster.of("create").map(({ options }) => options.on), ["worker-2", "worker-2"]);
});

test("D3: a fork gets its source's network devices, and none of its addresses", async () => {
  const { cluster, run } = setting();
  const source = cluster.add({
    devices: [{ kind: "block", name: "boot", disk: "dsk_1", boot: true }, net("front", "net_a", "10.64.0.7"), { kind: "block", name: "data", disk: "dsk_2", boot: false }, net("back", "net_b", "10.64.9.7")],
  });
  await run.fork(source, 2);
  assert.equal(cluster.of("create").length, 2);
  for (const { options } of cluster.of("create")) {
    const nets = (options.devices ?? []).filter((device) => device.kind === "net");
    assert.deepEqual(nets.map(({ name, network }) => [name, network]), [["front", "net_a"], ["back", "net_b"]]);
    for (const device of nets) assert.deepEqual([device.ip, (device as { mac?: string }).mac], [undefined, undefined]);
  }
});

/** The id under which the nth fork or rollback was announced. */
const announced = (cluster: Cluster, nth = 1): string => cluster.of("forking")[nth - 1]!.announcement.id;

test("D3, J2: the forks, their disks and the Point carry the run's label and the caller's, and the run's wins", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 2, { labels: { team: "review", "forktallie.run": "another" } });
  const labels = { team: "review", "forktallie.run": "nightly" };
  const made = { ...labels, "forktallie.fork": announced(cluster) };
  assert.deepEqual(cluster.of("create").map(({ options }) => options.labels), [made, made]);
  assert.deepEqual(cluster.of("copy").map(({ described }) => described.labels), [made, made]);
  assert.deepEqual(cluster.of("capture").map(({ described }) => described.labels), [labels]);
  assert.deepEqual(run.labels, { "forktallie.run": "nightly" }, "the run's own labels stay as they are");
});

test("D3, J2: with no labels given, the run's label is on all of them, and the fork's on what is made after the announcement", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 1);
  const labels = { "forktallie.run": "nightly" };
  assert.deepEqual([cluster.of("create")[0]!.options.labels, cluster.of("copy")[0]!.described.labels, cluster.of("capture")[0]!.described.labels], [{ ...labels, "forktallie.fork": announced(cluster) }, { ...labels, "forktallie.fork": announced(cluster) }, labels]);
});

test("D3: each fork starts from a copy of the Point's boot disk that the helper made for it", async () => {
  const { cluster, run } = setting();
  const { point } = await run.fork(cluster.add(), 3);
  const copies = cluster.of("copy");
  assert.deepEqual(copies.map(({ of }) => of), Array(3).fill(point.disks.boot));
  assert.deepEqual(cluster.of("create").map(({ options }) => options.from.disk).sort(), copies.map(({ disk }) => disk).sort());
  assert.deepEqual([...cluster.disks].filter((disk) => disk.startsWith("dsk_unlabelled")), [], "Virtax was not left to make a copy without a label");
});

test("D3 (assumed): the given name is in each fork's name", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 2, { name: "reviewer" });
  assert.equal(cluster.of("create").length, 2);
  for (const { options } of cluster.of("create")) assert.match(options.name ?? "", /reviewer/);
});

test("E9: a fork keeps its source's egress and names on each network device", async () => {
  const { cluster, run } = setting();
  const closed = { ...net("front", "net_a", "10.64.0.7"), egress: false, names: ["db.internal", "cache.internal"] } as DeviceState;
  const opened = { ...net("back", "net_b", "10.64.9.7"), egress: true, names: ["provider.internal"] } as DeviceState;
  await run.fork(cluster.add({ devices: [{ kind: "block", name: "boot", disk: "dsk_1", boot: true }, closed, opened] }), 2);
  assert.equal(cluster.of("create").length, 2);
  for (const { options } of cluster.of("create")) {
    const nets = (options.devices ?? []).flatMap((device) => (device.kind === "net" ? [[device.name, device.egress, device.names]] : []));
    assert.deepEqual(nets, [["front", false, ["db.internal", "cache.internal"]], ["back", true, ["provider.internal"]]]);
  }
});

// D4

test("D4: a source nobody declared is declared first, as a first machine", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  const { point, machines } = await run.fork(source, 1);
  const [before, forks, ...more] = declared();
  assert.deepEqual(before, [{ machine: source.id, from: null }]);
  assert.deepEqual(forks!.map(({ machine, from }) => [machine, from]), [[machines[0]!.id, point.of]]);
  assert.equal(more.length, 0);
});

test("D4: a machine is declared once, however often it is forked, and a fork keeps its own source", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  const { machines: [child] } = await run.fork(source, 1);
  const { machines: grandchildren }: { machines: OciMachine[] } = await run.fork(child!, 2);
  const { machines: [sibling] } = await run.fork(source, 1);
  const all = declared().flat();
  assert.deepEqual(all.map(({ machine, from }) => [machine, from]), [
    [source.id, null], [child!.id, source.id], ...grandchildren.map(({ id }) => [id, child!.id]), [sibling!.id, source.id],
  ]);
  const times = all.map((one) => ("at" in one ? one.at : 0));
  assert.ok(times[1]! < times[2]! && times[3]! < times[4]!, "each fork has the time of its own Point");
});

// D5

type Setting = ReturnType<typeof setting>;
/** After a failure, nothing the helper made is left, nothing else was removed, and no fork is declared. */
async function assertCleanedUp({ cluster, declared }: Setting, source: OciMachine): Promise<void> {
  // Long enough for a creation nobody waited for to show.
  await pause(60);
  assert.deepEqual([...cluster.machines.keys()], [source.id], "every machine that was made is removed");
  assert.ok(cluster.of("stop").every(({ force }) => force), "stopped by force");
  assert.ok(cluster.of("remove machine").every(({ disks }) => disks === undefined), "without asking for their disks");
  const copied = cluster.of("copy").map(({ disk }) => disk);
  assert.deepEqual(cluster.of("remove disk").map(({ disk }) => disk).sort(), copied.sort(), "each disk it copied is removed, and no other");
  assert.deepEqual([...cluster.disks].filter((disk) => /copy|unlabelled/.test(disk)), []);
  for (const disk of disksOf(source)) assert.ok(cluster.disks.has(disk), "the source's disks stay");
  assert.equal(cluster.points.size, 0, "the Point is removed");
  assert.deepEqual(declared().flat(), [{ machine: source.id, from: null }], "no fork is declared");
}

for (const failing of [1, 2, 3]) {
  test(`D5: when creation ${failing} of 3 fails, the others are waited for, and all that was made is removed`, async () => {
    const set = setting();
    const source = set.cluster.add();
    set.cluster.failCreate = (nth) => (nth === failing ? new Error("no-room") : undefined);
    // The one that fails is the quickest.
    set.cluster.createTakes = (nth) => (nth === failing ? 0 : 20);
    assert.match((await caught(() => set.run.fork(source, 3))).message, /no-room/);
    await assertCleanedUp(set, source);
  });
}

test("D5: machines are removed first, then the copied disks, then the Point", async () => {
  const { cluster, run } = setting();
  cluster.failCreate = (nth) => (nth === 3 ? new Error("no-room") : undefined);
  await caught(() => run.fork(cluster.add(), 3));
  const order = cluster.events.map(({ what }) => what).filter((what) => what.startsWith("remove"));
  assert.deepEqual(order, ["remove machine", "remove machine", "remove disk", "remove disk", "remove disk", "remove point"]);
});

test("D5: a disk the helper did not copy is never removed, even on a machine it made", async () => {
  const set = setting();
  const source = set.cluster.add();
  set.cluster.extraDisks = 1;
  set.cluster.failCreate = (nth) => (nth === 2 ? new Error("no-room") : undefined);
  await caught(() => set.run.fork(source, 2));
  await assertCleanedUp(set, source);
  assert.ok(set.cluster.disks.has("dsk_extra_1_0"), "the cluster's own disk is still there");
});

test("D5 (derived): when a disk cannot be copied, the other forks' machines and disks are removed", async () => {
  const set = setting();
  const source = set.cluster.add();
  set.cluster.failCopy = (nth) => (nth === 2 ? new Error("no-room-to-copy") : undefined);
  assert.match((await caught(() => set.run.fork(source, 3))).message, /no-room-to-copy/);
  await assertCleanedUp(set, source);
});

test("D5: of two failures, the first is thrown", async () => {
  const { cluster, run } = setting();
  cluster.failCreate = (nth) => (nth === 1 ? new Error("the first failure") : nth === 3 ? new Error("a later failure") : undefined);
  cluster.createTakes = (nth) => nth * 5;
  assert.match((await caught(() => run.fork(cluster.add(), 3))).message, /the first failure/);
});

for (const [what, failure] of [["machine's removal", "failRemoveMachine"], ["disk's removal", "failRemoveDisk"], ["stop", "failStop"]] as const) {
  test(`D5: when a ${what} fails too, the creation's failure is still what is thrown, and the rest is removed`, async () => {
    const { cluster, run, declared } = setting();
    const source = cluster.add();
    cluster.failCreate = (nth) => (nth === 3 ? new Error("no-room") : undefined);
    cluster[failure] = (nth) => (nth === 1 ? new Error("the clean-up failed") : undefined);
    assert.match((await caught(() => run.fork(source, 3))).message, /no-room/);
    const left = [...cluster.disks].filter((disk) => disk.startsWith("dsk_copy"));
    assert.ok(cluster.machines.size <= 2 && left.length <= 1, "at most the one that could not be removed is left");
    assert.equal(cluster.of("remove point").length, 1, "the Point's removal is still asked for");
    assert.deepEqual(declared().flat(), [{ machine: source.id, from: null }]);
  });
}

test("D5, D7: when the forks cannot be declared, they are removed, and the error names the route and status", async () => {
  const set = setting("nightly", (asked, nth) => (pathOf(asked) === "/forktallie/expect" && nth >= 2 ? json({ error: "disk full" }, 500) : undefined));
  const source = set.cluster.add();
  const { message } = await caught(() => set.run.fork(source, 2));
  assert.match(message, /\/forktallie\/expect/);
  assert.match(message, /500/);
  assert.equal(set.cluster.of("create").length, 2);
  await assertCleanedUp(set, source);
});

test("D5 (derived): after a fork that failed, the same source can be forked again", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  cluster.failCreate = (nth) => (nth === 1 ? new Error("no-room") : undefined);
  await caught(() => run.fork(source, 1));
  const { machines } = await run.fork(source, 1);
  assert.deepEqual(declared().flat().map(({ machine }) => machine), [source.id, machines[0]!.id]);
});

test("D5 (derived): a capture that fails is thrown, and nothing is made or declared for it", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  cluster.failCapture = new Error("point-failed");
  assert.match((await caught(() => run.fork(source, 2))).message, /point-failed/);
  assert.deepEqual([cluster.of("create").length, cluster.of("copy").length], [0, 0]);
  assert.deepEqual(declared().flat().filter(({ from }) => from !== null), []);
});

// D6

for (const count of [0, -1, 1.5, NaN, Infinity, "2", undefined]) {
  test(`D6: a count of ${typeof count === "string" ? `"${count}"` : count} is refused before the capture`, async () => {
    const { cluster, run } = setting();
    const source = cluster.add();
    await caught(async () => run.fork(source, count as number));
    assert.deepEqual([cluster.of("capture").length, cluster.of("create").length], [0, 0]);
  });
}

// D7

const unreachable = (): never => { throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }); };

for (const [what, answer, said] of [
  ["cannot be reached", unreachable, /fetch failed|ECONNREFUSED/],
  ["answers an error", () => json({ error: "down" }, 503), /503/],
] as const) {
  test(`D7: a service that ${what} costs no Point`, async () => {
    const { cluster, run } = setting("nightly", (asked) => (pathOf(asked) === "/healthz" ? answer() : undefined));
    const { message } = await caught(() => run.fork(cluster.add(), 2));
    assert.match(message, /\/healthz/);
    assert.match(message, said);
    assert.equal(cluster.of("capture").length, 0);
  });

  for (const [name, route, ask] of [
    ["expect", "/forktallie/expect", (run: Run, machine: OciMachine) => run.expect(machine)],
    ["report", "/forktallie/report", (run: Run) => run.report()],
    ["traces", "/forktallie/traces", (run: Run) => run.traces()],
  ] as const) {
    test(`D7: ${name} names the route when the service ${what}`, async () => {
      const { cluster, run } = setting("nightly", answer);
      const { message } = await caught(() => ask(run, cluster.add()));
      assert.ok(message.includes(route), `the message names ${route}`);
      assert.match(message, said);
    });
  }
}

test("D7: the service is asked before the capture and again after it", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 1);
  const order = cluster.events.map(({ what }) => what).filter((what) => what === "healthz" || what === "capture");
  assert.deepEqual(order, ["healthz", "capture", "healthz"]);
});

for (const [what, answer] of [
  ["lost during the capture", (asked: Request, nth: number) => (pathOf(asked) === "/healthz" && nth > 1 ? unreachable() : undefined)],
  ["that does not say its time", (asked: Request) => (pathOf(asked) === "/healthz" ? json({ ok: true, version: null }) : undefined)],
] as const) {
  test(`D7 (derived): a service ${what} leaves no Point, disk or fork behind`, async () => {
    const { cluster, run, declared } = setting("nightly", answer);
    await caught(() => run.fork(cluster.add(), 2));
    await pause(30);
    assert.deepEqual([cluster.machines.size, cluster.points.size], [1, 0]);
    assert.deepEqual([...cluster.disks].filter((disk) => /copy|unlabelled/.test(disk)), []);
    assert.deepEqual(declared().flat().filter(({ from }) => from !== null), []);
  });
}

// E2

const isExpect = (asked: Request): boolean => pathOf(asked) === "/forktallie/expect";
const bodiesOf = (requests: Request[]): Promise<string[]> => Promise.all(requests.filter(isExpect).map((asked) => asked.clone().text()));
/** Each declaration that can go wrong, how it is made, and how many are made before it. */
const declarations = [
  ["a first machine's declaration", 0, (run: Run, machine: OciMachine) => run.expect(machine)],
  ["a source's declaration in a fork", 0, (run: Run, machine: OciMachine) => run.fork(machine, 2)],
  ["the forks' declaration", 1, (run: Run, machine: OciMachine) => run.fork(machine, 2)],
] as const;
const failures = [["gets no answer", unreachable], ["is answered 500", () => json({ error: "busy" }, 500)], ["is answered 503", () => json({ error: "down" }, 503)]] as const;

for (const [what, before, declare] of declarations) {
  for (const [fails, failure] of failures) {
    for (const often of [1, 2]) {
      test(`E2: ${what} that ${fails} ${often === 1 ? "once" : "twice"} is sent again, the same`, { timeout: 10_000 }, async () => {
        const { cluster, run, requests } = setting("nightly", (asked, nth) => (isExpect(asked) && nth > before && nth <= before + often ? failure() : undefined));
        const source = cluster.add();
        await declare(run, source);
        const sent = (await bodiesOf(requests)).slice(before, before + often + 1);
        assert.equal(sent.length, often + 1);
        assert.equal(new Set(sent).size, 1, "the body is the same each time");
        assert.equal(cluster.of("remove machine").length, 0, "no machine is removed");
      });
    }

    test(`E2: ${what} that ${fails} three times is given up, and nothing made is left`, { timeout: 10_000 }, async () => {
      const set = setting("nightly", (asked, nth) => (isExpect(asked) && nth > before ? failure() : undefined));
      const source = set.cluster.add();
      const { message } = await caught(() => declare(set.run, source));
      assert.match(message, /\/forktallie\/expect/);
      assert.equal((await bodiesOf(set.requests)).length, before + 3, "three attempts in all");
      await pause(30);
      assert.deepEqual([...set.cluster.machines.keys()], [source.id]);
      assert.deepEqual([[...set.cluster.disks].filter((disk) => /copy|unlabelled/.test(disk)), set.cluster.points.size], [[], 0]);
    });
  }

  test(`E2: ${what} that is refused with a 400 is not sent again`, async () => {
    const { cluster, run, requests } = setting("nightly", (asked, nth) => (isExpect(asked) && nth > before ? json({ error: "refused" }, 400) : undefined));
    assert.match((await caught(() => declare(run, cluster.add()))).message, /400/);
    assert.equal((await bodiesOf(requests)).length, before + 1);
  });
}

test("E2: when the ledger has the forks but its reply is lost, the forks are kept and the run is VERIFIED", { timeout: 10_000 }, async () => {
  const ledger = new Ledger(":memory:");
  const { cluster, run } = setting("nightly", (asked, nth) => (isExpect(asked) ? asked.json().then((machines) => {
    ledger.expect("nightly", machines as Expected[]);
    return nth === 2 ? unreachable() : expected(machines as Expected[]);
  }) : undefined));
  interface Memory { epoch: string | null; last: number }
  let drawn = 0;
  const nonce = (): string => `nonce-of-this-test-${++drawn}`;
  const work = (machine: string, memory: Memory): void => {
    for (;;) {
      const answer = ledger.claim(machine, { run: "nightly", ...memory, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [] });
      if ("forked" in answer) {
        Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
        continue;
      }
      const { epoch, seq } = answer.granted;
      Object.assign(memory, { epoch, last: seq });
      ledger.settle(machine, { run: "nightly", epoch, seq, current: epoch, last: seq, nonce: nonce(), outcome: "ok", response: `msg-${drawn}` });
      return;
    }
  };
  const source = cluster.add();
  const memory: Memory = { epoch: null, last: 0 };
  work(source.id, memory);
  const { machines } = await run.fork(source, 2);
  assert.equal(machines.length, 2);
  for (const { id } of machines) assert.ok(cluster.machines.has(id), "each fork is still there");
  assert.deepEqual([cluster.of("stop").length, cluster.of("remove machine").length], [0, 0]);

  const memories = new Map([[source.id as string, memory], ...machines.map(({ id }) => [id as string, { ...memory }] as const)]);
  for (const [id, own] of memories) work(id, own);
  for (const [id, own] of memories) ledger.present(id, { run: "nightly", ...own, nonce: nonce(), ...neverCopied, missed: 0, open: [] });
  const { verdict, count, problems } = ledger.report("nightly");
  assert.deepEqual([problems, verdict, count], [[], "VERIFIED", 4]);
});

// D8

test("D8: report and traces answer what the service says", async () => {
  const { run, requests } = setting();
  assert.deepEqual(await run.report(), emptyReport("nightly"));
  assert.deepEqual(await run.traces(), traces);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [`GET ${service}/forktallie/report?run=nightly`, `GET ${service}/forktallie/traces?run=nightly`]);
});

const toCollector = ({ url }: Request): boolean => new URL(url).hostname === "collector.invalid";
for (const [given, used] of [
  ["http://collector.invalid:4318", "http://collector.invalid:4318/v1/traces"],
  ["http://collector.invalid:4318/", "http://collector.invalid:4318/v1/traces"],
  ["http://collector.invalid/otlp/", "http://collector.invalid/otlp/v1/traces"],
  ["http://collector.invalid:4318/v1/traces", "http://collector.invalid:4318/v1/traces"],
] as const) {
  test(`D8: forward to ${given} posts to ${used}`, async () => {
    const { run, requests } = setting("nightly", (asked) => (toCollector(asked) ? json({}) : undefined));
    await run.forward(given, { "x-tenant": "review" });
    const sent = requests.filter(toCollector);
    assert.deepEqual(sent.map(({ method, url }) => [method, url]), [["POST", used]]);
    assert.match(sent[0]!.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(sent[0]!.headers.get("x-tenant"), "review");
    assert.deepEqual(await sent[0]!.json(), traces);
  });
}

for (const [given, used] of [
  ["https://collector.invalid/otlp?tenant=a", "https://collector.invalid/otlp/v1/traces?tenant=a"],
  ["https://collector.invalid/v1/traces?tenant=a", "https://collector.invalid/v1/traces?tenant=a"],
  ["https://collector.invalid?tenant=a", "https://collector.invalid/v1/traces?tenant=a"],
  ["http://collector.invalid:4318/?tenant=a", "http://collector.invalid:4318/v1/traces?tenant=a"],
  ["https://collector.invalid/otlp/?tenant=a", "https://collector.invalid/otlp/v1/traces?tenant=a"],
  ["https://collector.invalid/otlp//?tenant=a", "https://collector.invalid/otlp/v1/traces?tenant=a"],
  ["https://collector.invalid/v1/traces/?tenant=a", "https://collector.invalid/v1/traces?tenant=a"],
  ["https://collector.invalid/otlp?tenant=a%2Fb&path=/v1/traces/", "https://collector.invalid/otlp/v1/traces?tenant=a%2Fb&path=/v1/traces/"],
  ["https://collector.invalid/otlp//", "https://collector.invalid/otlp/v1/traces"],
  ["https://collector.invalid/v1/traces/", "https://collector.invalid/v1/traces"],
] as const) {
  test(`E6: forward to ${given} posts to ${used}`, async () => {
    const { run, requests } = setting("nightly", (asked) => (toCollector(asked) ? json({}) : undefined));
    await run.forward(given);
    assert.deepEqual(requests.filter(toCollector).map(({ method, url }) => [method, url]), [["POST", used]]);
  });
}

for (const status of [400, 503]) {
  test(`D8: forward throws when the collector answers ${status}`, async () => {
    const { run, requests } = setting("nightly", (asked) => (toCollector(asked) ? json({}, status) : undefined));
    await caught(() => run.forward("http://collector.invalid"));
    assert.equal(requests.filter(toCollector).length, 1);
  });
}

// The whole way, through the real service and ledger

const open: Server[] = [];
after(() => { for (const server of open) server.close(); });

test("D1 to D11: a run that forks, and forks a fork, is VERIFIED with every machine's work", async () => {
  // Each machine calls from a loopback address of its own, and the host from 127.0.0.1, as they do on a worker.
  const cluster = new Cluster();
  const addresses = new Map<string, string>();
  const addressOf = (id: string): string => {
    if (!addresses.has(id)) addresses.set(id, `127.0.0.${addresses.size + 2}`);
    return addresses.get(id)!;
  };
  const ledger = new Ledger(":memory:");
  type Caller = { id: string; labels?: Readonly<Record<string, string>> };
  const start = serve as unknown as (ledger: Ledger, options: { whoIs: (address: string) => Promise<Caller | undefined>; isHost: (address: string) => boolean }) => Server;
  const server = start(ledger, {
    whoIs: async (address) => {
      const id = [...addresses].find(([, held]) => held === address)?.[0];
      const labels = id === undefined ? undefined : cluster.machines.get(id)?.labels;
      return id === undefined ? undefined : { id, ...(labels ? { labels } : {}) };
    },
    isHost: (address) => address === "127.0.0.1",
  });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const name = "nightly/review 1";

  const post = (machine: string, path: string, body: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path, method: "POST", localAddress: addressOf(machine), headers: { "content-type": "application/json" }, agent: false, timeout: 5000 }, (answer) => {
      let text = "";
      answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => {
        if (answer.statusCode === 200) resolve(JSON.parse(text));
        else reject(new Error(`${path} answered ${answer.statusCode}`));
      });
    });
    sent.on("timeout", () => sent.destroy(new Error(`${path} did not answer`))).on("error", reject).end(JSON.stringify(body));
  });

  // What each process has in memory. A capture copies it.
  interface Memory { epoch: string | null; last: number }
  const memories = new Map<string, Memory>();
  let captured: Memory = { epoch: null, last: 0 };
  let drawn = 0;
  const nonce = (): string => `nonce-of-this-test-${++drawn}`;
  const received: string[] = [];
  const call = async (machine: string): Promise<void> => {
    const memory = memories.get(machine)!;
    for (;;) {
      const answer = await post(machine, "/forktallie/claim", { run: name, ...memory, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [] }) as ClaimAnswer;
      if ("forked" in answer) {
        Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
        continue;
      }
      const { epoch, seq } = answer.granted;
      Object.assign(memory, { epoch, last: seq });
      const response = `msg-${received.length + 1}`;
      received.push(response);
      await post(machine, "/forktallie/settle", { run: name, epoch, seq, current: epoch, last: seq, nonce: nonce(), outcome: "ok", response });
      return;
    }
  };
  cluster.onCapture = (id) => { captured = { ...memories.get(id)! }; };

  const run = new Run(cluster.client, { run: name, service: `http://127.0.0.1:${port}` });
  const fork = async (source: OciMachine, count: number): Promise<OciMachine[]> => {
    const { machines }: { machines: OciMachine[] } = await run.fork(source, count);
    for (const { id } of machines) memories.set(id, { ...captured });
    return machines;
  };
  const a = cluster.add();
  memories.set(a.id, { epoch: null, last: 0 });
  await run.expect(a);
  await call(a.id);
  const [b, c] = await fork(a, 2);
  await call(b!.id);
  const [d] = await fork(b!, 1);
  for (const { id } of [d!, c!, a, b!]) await call(id);
  assert.equal((await run.report()).verdict, "UNVERIFIED", "nobody has said it is done");
  for (const [id, memory] of memories) await post(id, "/forktallie/present", { run: name, ...memory, nonce: nonce(), ...neverCopied, missed: 0, open: [] });

  const report: Report = await run.report();
  assert.deepEqual(report.problems, []);
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 6]);
  assert.deepEqual(report.operations.map(({ response }) => response).sort(), received.sort());
  assert.deepEqual([...ledger.sources(name)].filter(([, from]) => from).sort(), [[b!.id, a.id], [c!.id, a.id], [d!.id, b!.id]].sort());
});

// E10

const isForking = (asked: Request): boolean => pathOf(asked) === "/forktallie/forking";
const announcementsIn = (requests: Request[]): Promise<string[]> => Promise.all(requests.filter(isForking).map((asked) => asked.clone().text()));

test("E10.1: a fork is announced once, when the capture is ready and before the first machine is created", async () => {
  const { cluster, run, requests } = setting("nightly/review 1");
  const source = cluster.add();
  await run.fork(source, 3);
  const [sent, ...more] = cluster.of("forking");
  assert.ok(sent, "the fork is announced");
  assert.equal(more.length, 0);
  const { id, ...rest } = sent.announcement;
  assert.ok(typeof id === "string" && id.length > 0);
  assert.deepEqual([sent.run, rest], ["nightly/review 1", { source: source.id, count: 3 }]);
  assert.deepEqual([...new URL(requests.find(isForking)!.url).searchParams.keys()], ["run"]);
  const position = (what: Event["what"]): number => cluster.events.findIndex((event) => event.what === what);
  assert.ok(position("ready") < position("forking") && position("forking") < position("create"));
});

test("E10.1: each fork has an id of its own", async () => {
  const { cluster, fetched, run } = setting();
  const source = cluster.add();
  const { machines: [child] } = await run.fork(source, 1);
  await run.fork(source, 1);
  await run.fork(child!, 1);
  // Another process that works on the same run.
  await new Run(cluster.client, { run: "nightly", service, fetch: fetched }).fork(source, 1);
  const sent = cluster.of("forking").map(({ announcement }) => announcement);
  assert.deepEqual(sent.map((one) => one.source), [source.id, source.id, child!.id, source.id]);
  assert.equal(new Set(sent.map(({ id }) => id)).size, 4);
});

for (const [fails, failure] of failures) {
  for (const often of [1, 2]) {
    test(`E10.1: an announcement that ${fails} ${often === 1 ? "once" : "twice"} is sent again, the same`, { timeout: 10_000 }, async () => {
      const { cluster, run, requests } = setting("nightly", (asked, nth) => (isForking(asked) && nth <= often ? failure() : undefined));
      await run.fork(cluster.add(), 2);
      const sent = await announcementsIn(requests);
      assert.deepEqual([sent.length, new Set(sent).size], [often + 1, 1]);
      assert.deepEqual([cluster.of("create").length, cluster.of("remove machine").length], [2, 0]);
    });
  }

  test(`E10.1: when an announcement ${fails} three times, no machine is created, and what was made is removed`, { timeout: 10_000 }, async () => {
    const set = setting("nightly", (asked) => (isForking(asked) ? failure() : undefined));
    const source = set.cluster.add();
    const { message } = await caught(() => set.run.fork(source, 2));
    assert.match(message, /\/forktallie\/forking/);
    assert.equal((await announcementsIn(set.requests)).length, 3, "three attempts in all");
    assert.equal(set.cluster.of("create").length, 0);
    await assertCleanedUp(set, source);
  });
}

test("E10.1 (derived): an announcement that is refused with a 400 is not sent again, and no machine is created", async () => {
  const set = setting("nightly", (asked) => (isForking(asked) ? json({ error: "refused" }, 400) : undefined));
  const source = set.cluster.add();
  assert.match((await caught(() => set.run.fork(source, 2))).message, /400/);
  assert.equal((await announcementsIn(set.requests)).length, 1);
  assert.equal(set.cluster.of("create").length, 0);
  await assertCleanedUp(set, source);
});

test("E10.3: the forks' declaration names the announcement each time it is sent, and the source's names none", { timeout: 10_000 }, async () => {
  const { cluster, run, requests } = setting("nightly", (asked, nth) => (isExpect(asked) && nth === 2 ? unreachable() : undefined));
  await run.fork(cluster.add(), 2);
  const id = cluster.of("forking")[0]?.announcement.id;
  assert.ok(id, "the fork is announced");
  const named = requests.filter(isExpect).map(({ url }) => new URL(url).searchParams);
  assert.deepEqual(named.map((query) => [query.get("run"), query.get("forking")]), [["nightly", null], ["nightly", id], ["nightly", id]]);
});

interface Memory { epoch: string | null; last: number }
/**
 * The real service and ledger, with a source that has made one call. While `down()`, the service drops every request. A
 * request of the host whose reply is `lost()` has reached the service, and gets no answer. Each machine calls from a
 * loopback address of its own, and the host from 127.0.0.1.
 */
async function onWorker(down: () => boolean = () => false, lost: (asked: URL) => boolean | Promise<boolean> = () => false) {
  const cluster = new Cluster();
  const ledger = new Ledger(":memory:");
  const addresses = new Map<string, string>();
  const addressOf = (id: string): string => {
    if (!addresses.has(id)) addresses.set(id, `127.0.0.${addresses.size + 2}`);
    return addresses.get(id)!;
  };
  const real = serve(ledger, {
    whoIs: async (address) => {
      const id = [...addresses].find(([, held]) => held === address)?.[0];
      return id === undefined ? undefined : { id };
    },
    isHost: (address) => address === "127.0.0.1",
  });
  const heard: string[] = [];
  const server = createServer((asked, answer) => {
    if (down()) {
      asked.socket.destroy();
      return;
    }
    heard.push(new URL(asked.url!, "http://service.invalid").pathname);
    real.emit("request", asked, answer);
  });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const tell = (machine: string, path: string, body: object): Promise<any> => new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path: `/forktallie/${path}`, method: "POST", localAddress: addressOf(machine), headers: { "content-type": "application/json" }, agent: false, timeout: 5000 }, (answer) => {
      let text = "";
      answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => {
        if (answer.statusCode === 200) resolve(JSON.parse(text));
        else reject(new Error(`${path} answered ${answer.statusCode}`));
      });
    });
    sent.on("timeout", () => sent.destroy(new Error(`${path} did not answer`))).on("error", reject).end(JSON.stringify({ run: "nightly", ...body }));
  });
  let drawn = 0;
  const nonce = (): string => `nonce-of-this-test-${++drawn}`;

  // What each process has in memory. A Point keeps a copy, and every machine made from the Point starts with one.
  const memories = new Map<string, Memory>(), captured = new Map<string, Memory>();
  cluster.onCapture = (machine, point) => void captured.set(point, { ...memoryOf(machine) });
  const memoryOf = (id: string): Memory => {
    if (!memories.has(id)) memories.set(id, { ...captured.get(cluster.madeFrom.get(id)!)! });
    return memories.get(id)!;
  };
  /** What the provider served. */
  const served: string[] = [];
  const call = async ({ id }: { id: string }): Promise<void> => {
    const memory = memoryOf(id);
    for (;;) {
      const answer = await tell(id, "claim", { ...memory, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [] }) as ClaimAnswer;
      if ("forked" in answer) {
        Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
        continue;
      }
      const { epoch, seq } = answer.granted;
      Object.assign(memory, { epoch, last: seq });
      served.push(`msg-${served.length + 1}`);
      await tell(id, "settle", { epoch, seq, current: epoch, last: seq, nonce: nonce(), outcome: "ok", response: served.at(-1) });
      return;
    }
  };
  const source = cluster.add();
  memories.set(source.id, { epoch: null, last: 0 });
  await call(source);
  const fetched: typeof fetch = async (input, init) => {
    const answer = await fetch(input, init);
    if (!await lost(new URL(new Request(input, init).url))) return answer;
    await answer.body?.cancel();
    return unreachable();
  };
  const another = (): Run => new Run(cluster.client, { run: "nightly", service: `http://127.0.0.1:${port}`, fetch: fetched });
  const run = another();
  /** Each of these machines says that it is done. */
  const close = async (...machines: { id: string }[]): Promise<void> => {
    for (const { id } of machines) await tell(id, "present", { ...memoryOf(id), nonce: nonce(), ...neverCopied, missed: 0, open: [] });
  };
  /** The machine says that it is done, and that the ledger never heard of one call it made. */
  const closeWithMissed = ({ id }: { id: string }): Promise<unknown> => tell(id, "present", { ...memoryOf(id), nonce: nonce(), ...neverCopied, missed: 1, open: [] });
  /** The verdict, the count and the kinds of the problems, as the host reads them. */
  const read = async (): Promise<[string, number, string[]]> => {
    const { verdict, count, problems } = await run.report();
    return [verdict, count, problems.map(({ kind }) => kind)];
  };
  return { cluster, ledger, run, another, source, heard, served, call, close, closeWithMissed, read };
}

test("E10.4: when a machine cannot be created, the run stays unverified though the others were removed", { timeout: 10_000 }, async () => {
  const { cluster, run, source, close, read } = await onWorker();
  cluster.failCreate = (nth) => (nth === 2 ? new Error("no-room") : undefined);
  assert.match((await caught(() => run.fork(source, 2))).message, /no-room/);
  assert.deepEqual([...cluster.machines.keys()], [source.id], "the fork that was made is removed");
  await close(source);
  assert.deepEqual(await read(), ["UNVERIFIED", 1, ["forking"]]);
});

test("E10.4 (derived): a later fork that succeeds does not make up for one that failed", { timeout: 10_000 }, async () => {
  const { cluster, run, source, close, read } = await onWorker();
  cluster.failCreate = (nth) => (nth === 1 ? new Error("no-room") : undefined);
  await caught(() => run.fork(source, 1));
  const { machines } = await run.fork(source, 1);
  await close(source, ...machines);
  assert.deepEqual(await read(), ["UNVERIFIED", 1, ["forking"]]);
});

test("E10.6: forks that worked while the service was away, and were removed, leave the run unverified", { timeout: 10_000 }, async () => {
  let down = false;
  const { cluster, ledger, run, source, heard, close, read } = await onWorker(() => down);
  // From the first creation on nobody hears the forks, so what they ask the provider is not claimed.
  cluster.createTakes = () => {
    down = true;
    return 1;
  };
  await caught(() => run.fork(source, 2));
  assert.equal(cluster.of("create").length, 2, "the forks were made");
  assert.deepEqual([...cluster.machines.keys()], [source.id], "and removed");
  down = false;
  await close(source);
  assert.deepEqual(ledger.declared("nightly"), [source.id], "the ledger was never told of them");
  assert.deepEqual(await read(), ["UNVERIFIED", 1, ["forking"]]);
  assert.equal(heard.filter((path) => path === "/forktallie/forking").length, 1, "the announcement arrived");
});

test("E10.7: a fork that succeeds is announced, adds no problem, and the run is VERIFIED", { timeout: 10_000 }, async () => {
  const { run, source, heard, close, read } = await onWorker();
  const { machines } = await run.fork(source, 2);
  assert.equal(heard.filter((path) => path === "/forktallie/forking").length, 1);
  await close(source, ...machines);
  assert.deepEqual(await read(), ["VERIFIED", 1, []]);
});

// F1

for (const [what, body] of [
  ["an error object", () => JSON.stringify({ error: "could not commit" })],
  ["another id", () => JSON.stringify({ forking: "another-id" })],
  ["an empty object", () => "{}"],
  ["text that is not JSON", () => "<html>signed in</html>"],
  ["nothing (derived)", () => ""],
  ["null (derived)", () => "null"],
  ["the id alone, as text (derived)", ({ id }: Announcement) => JSON.stringify(id)],
  ["the id in a list (derived)", ({ id }: Announcement) => JSON.stringify({ forking: [id] })],
  ["the announcement itself (derived)", (announcement: Announcement) => JSON.stringify(announcement)],
  ["the right id and an error too (F19)", ({ id }: Announcement) => JSON.stringify({ forking: id, error: "could not commit" })],
] as const) {
  test(`F1: an announcement answered 200 with ${what} makes no copy and no machine, and is not asked again`, { timeout: 10_000 }, async () => {
    const set = setting("nightly", (asked) => (isForking(asked) ? asked.json().then((sent) => new Response(body(sent as Announcement), { status: 200 })) : undefined));
    const source = set.cluster.add();
    const { message } = await caught(() => set.run.fork(source, 2));
    assert.match(message, /\/forktallie\/forking/);
    assert.equal((await announcementsIn(set.requests)).length, 1, "asked once");
    assert.deepEqual([set.cluster.of("copy").length, set.cluster.of("create").length], [0, 0]);
    assert.equal(set.cluster.of("remove point").length, 1);
    await assertCleanedUp(set, source);
  });
}

test("F1 (derived): after a wrong answer to an announcement, the same source can be forked", async () => {
  const { cluster, run, declared } = setting("nightly", (asked, nth) => (isForking(asked) && nth === 1 ? json({}) : undefined));
  const source = cluster.add();
  await caught(() => run.fork(source, 1));
  const { machines } = await run.fork(source, 1);
  assert.deepEqual(declared().flat().map(({ machine }) => machine), [source.id, machines[0]!.id]);
});

// F2

type Worker = Awaited<ReturnType<typeof onWorker>>;
for (const [what, ending, expected] of [
  ["and every fork had said it was done, the run is VERIFIED with the right count", async ({ call, close }: Worker, forks: { id: string }[]) => {
    for (const fork of forks) await call(fork);
    await close(...forks);
  }, ["VERIFIED", 3, []]],
  ["and one fork had not said it was done, the run is UNVERIFIED", async ({ call, close }: Worker, forks: { id: string }[]) => {
    for (const fork of forks) await call(fork);
    await close(forks[0]!);
  }, ["UNVERIFIED", 3, ["unclosed"]]],
  ["and one fork was never heard of, the run is UNVERIFIED", async ({ call, close }: Worker, forks: { id: string }[]) => {
    await call(forks[0]!);
    await close(forks[0]!);
  }, ["UNVERIFIED", 2, ["silent"]]],
  ["and one fork closed with a call the ledger never heard of, the run is UNVERIFIED (derived)", async ({ call, close, closeWithMissed }: Worker, forks: { id: string }[]) => {
    await call(forks[0]!);
    await close(forks[0]!);
    await closeWithMissed(forks[1]!);
  }, ["UNVERIFIED", 2, ["missed"]]],
] as const) {
  test(`F2: when the forks' declaration was kept, its replies were lost ${what}`, { timeout: 10_000 }, async () => {
    let times = 0;
    const worker: Worker = await onWorker(undefined, async ({ pathname, searchParams }) => {
      if (pathname !== "/forktallie/expect" || !searchParams.has("forking")) return false;
      // The forks run on while the helper waits for an answer.
      if (++times === 1) await ending(worker, [...worker.cluster.machines.keys()].filter((id) => id !== worker.source.id).map((id) => ({ id })));
      return true;
    });
    const { cluster, run, source, served, close, read } = worker;
    assert.match((await caught(() => run.fork(source, 2))).message, /\/forktallie\/expect/);
    assert.equal(times, 3, "control: every reply was lost");
    assert.deepEqual([...cluster.machines.keys()], [source.id], "the forks are gone");
    await close(source);
    assert.deepEqual(await read(), expected);
    assert.equal(served.length, expected[1], "control: the count is what the provider served");
  });
}

// F10

interface Saved { point: OciPoint; at: number }
interface PointOptions { name?: string; labels?: Record<string, string> }
type Rolling = Run & { point(source: OciMachine, options?: PointOptions): Promise<Saved>; rollback(current: OciMachine, saved: Saved, options?: PointOptions): Promise<OciMachine> };
const rolling = (run: Run): Rolling => run as unknown as Rolling;
/** As it comes back from a file. */
const kept = (saved: Saved): Saved => JSON.parse(JSON.stringify(saved)) as Saved;
const whats = (events: Event[]): string[] => events.map(({ what }) => what);

test("F10: point asks for the service, declares the source, captures it, waits, and reads the service's clock", async () => {
  const { cluster, run } = setting();
  const source = cluster.add();
  const { point, at } = await rolling(run).point(source);
  assert.deepEqual(whats(cluster.events), ["healthz", "expect", "capture", "ready", "healthz"]);
  assert.deepEqual(cluster.of("expect"), [{ what: "expect", run: "nightly", machines: [{ machine: source.id, from: null }] }]);
  assert.equal(at, cluster.of("healthz")[1]!.now, "the time is the service's, once the point is ready");
  assert.deepEqual([point.id, point.of, point.ready], [cluster.of("ready")[0]!.point, source.id, true]);
});

test("F10: a source that this run declared is not declared again, and may have any number of points", async () => {
  const { cluster, run, declared } = setting();
  const source = cluster.add();
  await run.expect(source);
  const first = await rolling(run).point(source), second = await rolling(run).point(source);
  assert.deepEqual(declared(), [[{ machine: source.id, from: null }]]);
  assert.notEqual(first.point.id, second.point.id);
  assert.ok(first.at < second.at);
});

test("F10: a fork that this run declared is not declared again as a first machine", async () => {
  const { cluster, run, declared } = setting();
  const { machines: [fork] } = await run.fork(cluster.add(), 1);
  const before = declared();
  assert.equal((await rolling(run).point(fork!)).point.of, fork!.id);
  assert.deepEqual(declared(), before);
});

test("F10: the point carries the run's label and the caller's, and the run's wins", async () => {
  const { cluster, run } = setting();
  await rolling(run).point(cluster.add());
  await rolling(run).point(cluster.add(), { labels: { team: "review", "forktallie.run": "another" } });
  assert.deepEqual(cluster.of("capture").map(({ described }) => described.labels), [{ "forktallie.run": "nightly" }, { team: "review", "forktallie.run": "nightly" }]);
});

test("F10: the point has the given name", async () => {
  const { cluster, run } = setting();
  await rolling(run).point(cluster.add(), { name: "before-the-upgrade" });
  assert.equal(cluster.of("capture")[0]!.described.name, "before-the-upgrade");
});

test("F10: what point answers is a point and a time, and survives JSON", async () => {
  const { cluster, run } = setting();
  const saved = await rolling(run).point(cluster.add());
  assert.deepEqual(Object.keys(saved).sort(), ["at", "point"]);
  const { point, at } = kept(saved);
  assert.deepEqual([at, point], [saved.at, JSON.parse(JSON.stringify(cluster.points.get(saved.point.id)))]);
});

for (const [what, answer, said] of [
  ["does not answer", unreachable, /\/healthz/],
  ["answers an error", () => json({ error: "down" }, 503), /\/healthz.*503|503.*\/healthz/s],
  ["does not say its time", () => json({ ok: true, version: null }), /./],
] as const) {
  test(`F10: when the clock ${what} after the capture, the point is removed and the failure is thrown`, async () => {
    const { cluster, run } = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 1 ? answer() : undefined));
    const source = cluster.add();
    const failure = await caught(() => rolling(run).point(source));
    assert.match(failure.message, said);
    assert.equal(cluster.of("capture").length, 1, "control: it was captured");
    assert.deepEqual([cluster.of("remove point").length, cluster.points.size], [1, 0]);
    assert.deepEqual([...cluster.machines.keys()], [source.id]);
    assert.equal(cluster.of("stop").length, 0);
  });
}

test("F10 (derived): when the point cannot be removed either, the clock's failure is what is thrown", async () => {
  const { cluster, run } = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 1 ? unreachable() : undefined));
  cluster.failRemovePoint = () => new Error("the clean-up failed");
  assert.match((await caught(() => rolling(run).point(cluster.add()))).message, /\/healthz/);
  assert.equal(cluster.of("remove point").length, 1);
});

for (const [what, route, status] of [["is not there", "/healthz", 503], ["refuses the source", "/forktallie/expect", 400]] as const) {
  test(`F10: a service that ${what} costs no point`, async () => {
    const { cluster, run } = setting("nightly", (asked) => (pathOf(asked) === route ? json({ error: "no" }, status) : undefined));
    const { message } = await caught(() => rolling(run).point(cluster.add()));
    assert.ok(message.includes(route) && message.includes(String(status)), "it names the route and the status");
    assert.deepEqual([cluster.of("capture").length, cluster.of("expect").length], [0, 0]);
  });
}

test("F10 (derived): a capture that fails is thrown", async () => {
  const { cluster, run } = setting();
  cluster.failCapture = new Error("point-failed");
  assert.match((await caught(() => rolling(run).point(cluster.add()))).message, /point-failed/);
});

// F11 and F12

/** F12: the machine that is rolled back runs on as it was, and the point is still there with its disks. */
function assertUntouched(cluster: Cluster, current: OciMachine, saved: Saved): void {
  assert.deepEqual(cluster.machines.get(current.id), current, "the current machine is as it was");
  const ofMachine = cluster.events.filter((event) => (event.what === "stop" || event.what === "remove machine") && event.machine === current.id);
  assert.deepEqual(ofMachine, [], "nobody asked for its stop or its removal");
  assert.deepEqual([cluster.of("remove point").length, cluster.points.has(saved.point.id)], [0, true], "the point stays");
  for (const disk of [...disksOf(current), ...Object.values(saved.point.disks)]) assert.ok(cluster.disks.has(disk), "their disks stay");
}
/** A machine that was saved, and another that runs now on another worker. */
async function savedAndCurrent(set: Setting) {
  const { cluster } = set;
  const run = rolling(set.run);
  const source = cluster.add();
  const saved = kept(await run.point(source));
  const current = cluster.add({ on: "worker-3" });
  await run.expect(current);
  const already = cluster.events.length;
  return { run, source, saved, current, since: () => cluster.events.slice(already) };
}

test("F11, F12: rollback asks for the service, announces, copies, creates and declares, in that order, and leaves the rest alone", async () => {
  const set = setting();
  const { cluster, requests } = set;
  const { run, source, saved, current, since } = await savedAndCurrent(set);
  const replacement = await run.rollback(current, saved);
  assert.deepEqual(whats(since()), ["healthz", "forking", "copy", "create", "expect"]);

  const { id, ...announced } = cluster.of("forking")[0]!.announcement;
  assert.ok(typeof id === "string" && id.length > 0);
  assert.deepEqual(announced, { source: source.id, count: 1 });
  const [copy] = cluster.of("copy"), [created] = cluster.of("create");
  assert.equal(copy!.of, saved.point.disks["boot"]);
  assert.deepEqual([created!.options.from.disk, "point" in created!.options.from && created!.options.from.point, created!.options.on], [copy!.disk, saved.point.id, "worker-3"]);
  assert.deepEqual(cluster.of("expect").at(-1), { what: "expect", run: "nightly", machines: [{ machine: replacement.id, from: source.id, at: saved.at, replaces: current.id }] });
  assert.equal(new URL(requests.at(-1)!.url).searchParams.get("forking"), id, "the declaration names the announcement");

  assert.ok(![source.id, current.id].includes(replacement.id));
  assert.equal(cluster.machines.get(replacement.id)?.phase, "running");
  assert.deepEqual([replacement.kind, replacement.on], ["oci", "worker-3"]);
  assertUntouched(cluster, current, saved);
});

test("F11: the replacement gets the network devices the point has, without their addresses, though its source is gone", async () => {
  const { cluster, run } = setting();
  const closed = { ...net("front", "net_a", "10.64.0.7"), egress: false, names: ["db.internal", "cache.internal"] } as DeviceState;
  const opened = { ...net("back", "net_b", "10.64.9.7"), egress: true, names: ["provider.internal"] } as DeviceState;
  const source = cluster.add({ devices: [{ kind: "block", name: "boot", disk: "dsk_1", boot: true }, closed, opened] });
  const saved = kept(await rolling(run).point(source));
  cluster.machines.delete(source.id);
  const current = cluster.add({ devices: [{ kind: "block", name: "boot", disk: "dsk_2", boot: true }, net("other", "net_c", "10.64.5.5")] });
  await run.expect(current);
  await rolling(run).rollback(current, saved);
  const nets = (cluster.of("create")[0]!.options.devices ?? []).filter((device) => device.kind === "net");
  assert.deepEqual(nets.map(({ name, network, egress, names }) => [name, network, egress, names]), [["front", "net_a", false, ["db.internal", "cache.internal"]], ["back", "net_b", true, ["provider.internal"]]]);
  for (const device of nets) assert.deepEqual([device.ip, (device as { mac?: string }).mac], [undefined, undefined]);
});

test("F11, J2: the replacement carries the run's label and the caller's, and the run's wins", async () => {
  const set = setting();
  const { run, saved, current } = await savedAndCurrent(set);
  await run.rollback(current, saved);
  await run.rollback(current, saved, { labels: { team: "review", "forktallie.run": "another" } });
  const labels = [{ "forktallie.run": "nightly", "forktallie.fork": announced(set.cluster) }, { team: "review", "forktallie.run": "nightly", "forktallie.fork": announced(set.cluster, 2) }];
  assert.deepEqual(set.cluster.of("create").map(({ options }) => options.labels), labels);
  assert.deepEqual(set.cluster.of("copy").map(({ described }) => described.labels), labels, "so does its disk (derived)");
});

test("F11: the replacement's name is the one given, as it is", async () => {
  const set = setting();
  const { run, saved, current } = await savedAndCurrent(set);
  await run.rollback(current, saved, { name: "reviewer" });
  assert.equal(set.cluster.of("create")[0]!.options.name, "reviewer");
});

test("F11: a point with a data disk is refused before anything is announced, copied or made", async () => {
  const { cluster, run } = setting();
  const source = cluster.add({ devices: [{ kind: "block", name: "boot", disk: "dsk_1", boot: true }, { kind: "block", name: "data", disk: "dsk_2", boot: false }, net("net0", "net_a", "10.64.0.7")] });
  const saved = kept(await rolling(run).point(source));
  assert.match((await caught(() => rolling(run).rollback(source, saved))).message, /disk/i);
  assert.deepEqual([cluster.of("forking").length, cluster.of("copy").length, cluster.of("create").length, cluster.of("expect").length], [0, 0, 0, 1]);
  assertUntouched(cluster, source, saved);
});

test("F11: a service that is not there is found out before anything is announced, copied or made", async () => {
  let down = false;
  const set = setting("nightly", (asked) => (down && pathOf(asked) === "/healthz" ? json({ error: "down" }, 503) : undefined));
  const { run, saved, current, since } = await savedAndCurrent(set);
  down = true;
  assert.match((await caught(() => run.rollback(current, saved))).message, /\/healthz/);
  assert.deepEqual(whats(since()), []);
  assertUntouched(set.cluster, current, saved);
});

for (const [what, answer] of [["refused with a 400", () => json({ error: "refused" }, 400)], ["answered 200 with an empty object, as in F1", () => json({})],
  ["answered 200 with its id and an error, as in F19", (asked: Request) => asked.json().then((sent) => json({ forking: (sent as Announcement).id, error: "could not commit" }))]] as const) {
  test(`F11 (derived): a rollback whose announcement is ${what} copies and makes nothing, and keeps the point`, async () => {
    const set = setting("nightly", (asked) => (isForking(asked) ? answer(asked) : undefined));
    const { run, saved, current } = await savedAndCurrent(set);
    assert.match((await caught(() => run.rollback(current, saved))).message, /\/forktallie\/forking/);
    assert.deepEqual([set.cluster.of("copy").length, set.cluster.of("create").length], [0, 0]);
    assertUntouched(set.cluster, current, saved);
  });
}

test("F11 (derived): the announcement and the declaration of a rollback are sent again when a first answer is lost", { timeout: 10_000 }, async () => {
  let lost = 0;
  const set = setting("nightly", (asked) => {
    const last = new URL(asked.url).searchParams.has("forking");
    if ((isForking(asked) && lost === 0) || (last && lost === 1)) {
      lost++;
      return unreachable();
    }
    return undefined;
  });
  const { run, saved, current } = await savedAndCurrent(set);
  const { id } = await run.rollback(current, saved);
  assert.equal(lost, 2, "control: both were lost once");
  assert.ok(set.cluster.machines.has(id));
  assert.deepEqual([set.cluster.of("create").length, set.cluster.of("remove machine").length], [1, 0]);
});

// F16

const forksDeclaration = (asked: Request): boolean => new URL(asked.url).searchParams.has("forking");
/** Each step after the announcement that can fail: how, what the error says, and whether a machine and a copied disk are there by then. */
const breaks = [
  ["the disk cannot be copied", (cluster: Cluster) => { cluster.failCopy = (nth) => (nth === 1 ? new Error("no-room-to-copy") : undefined); }, undefined, /no-room-to-copy/, 0, 0],
  ["the replacement cannot be created", (cluster: Cluster) => { cluster.failCreate = (nth) => (nth === 1 ? new Error("no-room") : undefined); }, undefined, /no-room/, 0, 1],
  ["the declaration is refused", undefined, () => json({ error: "refused" }, 400), /\/forktallie\/expect.*400|400.*\/forktallie\/expect/s, 1, 1],
  ["the declaration gets no answer", undefined, unreachable, /\/forktallie\/expect/, 1, 1],
] as const;

for (const [what, prepare, answer, said, made, copied] of breaks) {
  test(`F16, F12: when ${what}, what was made is removed, the rest stays, and the same point can be rolled back to again`, { timeout: 10_000 }, async () => {
    let broken = true;
    const set = setting("nightly", (asked) => (broken && forksDeclaration(asked) ? answer?.() : undefined));
    const { cluster, declared } = set;
    const { run, source, saved, current } = await savedAndCurrent(set);
    prepare?.(cluster);
    assert.match((await caught(() => run.rollback(current, saved))).message, said);
    await pause(30);
    assert.equal(cluster.of("forking").length, 1, "control: it was announced");
    assert.deepEqual([...cluster.machines.keys()], [source.id, current.id], "the replacement is gone");
    assert.deepEqual([cluster.of("stop").map(({ force }) => force), cluster.of("remove machine").map(({ disks }) => disks)], [Array(made).fill(true), Array(made).fill(undefined)], "stopped by force, then removed");
    assert.deepEqual(cluster.of("remove disk").map(({ disk }) => disk), cluster.of("copy").map(({ disk }) => disk), "the copied disk is removed, and no other");
    assert.equal(cluster.of("copy").length, copied);
    assert.deepEqual(declared().flat().map(({ machine }) => machine), [source.id, current.id], "nothing more is declared");
    assertUntouched(cluster, current, saved);

    broken = false;
    const replacement = await run.rollback(current, saved);
    assert.ok(cluster.machines.has(replacement.id));
    assert.deepEqual(declared().flat().at(-1), { machine: replacement.id, from: source.id, at: saved.at, replaces: current.id });
    const ids = cluster.of("forking").map(({ announcement }) => announcement.id);
    assert.equal(new Set(ids).size, 2, "each rollback is announced under an id of its own");
    assertUntouched(cluster, current, saved);
  });
}

for (const failure of ["failStop", "failRemoveMachine", "failRemoveDisk"] as const) {
  test(`F16: the first failure is thrown when the clean-up fails too (${failure})`, async () => {
    const set = setting("nightly", (asked) => (forksDeclaration(asked) ? json({ error: "refused" }, 400) : undefined));
    const { run, saved, current } = await savedAndCurrent(set);
    set.cluster[failure] = () => new Error("the clean-up failed");
    const { message } = await caught(() => run.rollback(current, saved));
    assert.match(message, /\/forktallie\/expect/);
    assert.equal(set.cluster.of("stop").length, 1, "control: the clean-up was tried");
    assertUntouched(set.cluster, current, saved);
  });
}

// Rollback the whole way, through the real service and ledger

interface Declared { machine: string; from: string | null; replaces: string | null }
const machinesOf = (ledger: Ledger): Declared[] => (ledger.report("nightly") as unknown as { machines: Declared[] }).machines;

test("F11: a call, a point, a call, a rollback and a call are 3 calls, VERIFIED", { timeout: 10_000 }, async () => {
  const { ledger, run, source, served, call, close, read } = await onWorker();
  const saved = kept(await rolling(run).point(source));
  await call(source);
  await close(source);
  const replacement = await rolling(run).rollback(source, saved);
  await call(replacement);
  await close(replacement);
  assert.deepEqual(await read(), ["VERIFIED", 3, []]);
  assert.equal(served.length, 3);
  assert.deepEqual(machinesOf(ledger), [{ machine: source.id, from: null, replaces: null }, { machine: replacement.id, from: source.id, replaces: source.id }]);
});

test("F11: rolling back twice to one point is 4 calls, VERIFIED", { timeout: 10_000 }, async () => {
  const { ledger, run, source, served, call, close, read } = await onWorker();
  const saved = kept(await rolling(run).point(source));
  await call(source);
  await close(source);
  const first = await rolling(run).rollback(source, saved);
  await call(first);
  await close(first);
  const second = await rolling(run).rollback(first, saved);
  await call(second);
  await close(second);
  assert.deepEqual(await read(), ["VERIFIED", 4, []]);
  assert.equal(served.length, 4);
  assert.deepEqual(machinesOf(ledger).slice(1), [{ machine: first.id, from: source.id, replaces: source.id }, { machine: second.id, from: source.id, replaces: first.id }]);
});

test("F12: a run is UNVERIFIED until the machine that was rolled back has closed", { timeout: 10_000 }, async () => {
  const { run, source, served, call, close, read } = await onWorker();
  const saved = await rolling(run).point(source);
  await call(source);
  const replacement = await rolling(run).rollback(source, saved);
  await call(replacement);
  await close(replacement);
  assert.deepEqual(await read(), ["UNVERIFIED", 3, ["unclosed"]]);
  await close(source);
  assert.deepEqual([await read(), served.length], [["VERIFIED", 3, []], 3]);
});

test("F11: a replacement can be saved and rolled back itself", { timeout: 10_000 }, async () => {
  const { cluster, ledger, run, source, served, call, close, read } = await onWorker();
  const old = kept(await rolling(run).point(source));
  await close(source);
  const first = await rolling(run).rollback(source, old);
  await call(first);
  const newer = kept(await rolling(run).point(first));
  assert.equal(newer.point.of, first.id);
  await call(first);
  await close(first);
  const second = await rolling(run).rollback(first, newer);
  await call(second);
  await close(second);
  // And from there to the oldest point, whose source is gone by now.
  cluster.machines.delete(source.id);
  const third = await rolling(run).rollback(second, old);
  await call(third);
  await close(third);
  assert.deepEqual(await read(), ["VERIFIED", 5, []]);
  assert.equal(served.length, 5);
  assert.deepEqual(machinesOf(ledger), [
    { machine: source.id, from: null, replaces: null }, { machine: first.id, from: source.id, replaces: source.id },
    { machine: second.id, from: first.id, replaces: first.id }, { machine: third.id, from: source.id, replaces: second.id },
  ]);
});

test("F11: a fork can be saved and rolled back", { timeout: 10_000 }, async () => {
  const { ledger, run, source, served, call, close, read } = await onWorker();
  const { machines: [fork] } = await run.fork(source, 1);
  await call(fork!);
  const saved = kept(await rolling(run).point(fork!));
  const replacement = await rolling(run).rollback(fork!, saved);
  await call(replacement);
  await close(source, fork!, replacement);
  assert.deepEqual([await read(), served.length], [["VERIFIED", 3, []], 3]);
  assert.deepEqual(machinesOf(ledger).at(-1), { machine: replacement.id, from: fork!.id, replaces: fork!.id });
});

test("F10, F11 (derived): another process can roll back to a point it reads from a file", { timeout: 10_000 }, async () => {
  const { run, another, source, served, call, close, read } = await onWorker();
  const saved = kept(await rolling(run).point(source));
  const replacement = await rolling(another()).rollback(source, saved);
  await call(replacement);
  await close(source, replacement);
  assert.deepEqual([await read(), served.length], [["VERIFIED", 2, []], 2]);
});

test("F10 (derived): a point that is never rolled back to changes nothing", { timeout: 10_000 }, async () => {
  const { run, source, close, read } = await onWorker();
  await rolling(run).point(source);
  await close(source);
  assert.deepEqual(await read(), ["VERIFIED", 1, []]);
});

test("F16: a rollback that fails after the announcement leaves the run UNVERIFIED, also when the next one works", { timeout: 10_000 }, async () => {
  const { cluster, run, source, call, close, read } = await onWorker();
  const saved = await rolling(run).point(source);
  cluster.failCreate = (nth) => (nth === 1 ? new Error("no-room") : undefined);
  assert.match((await caught(() => rolling(run).rollback(source, saved))).message, /no-room/);
  await close(source);
  assert.deepEqual(await read(), ["UNVERIFIED", 1, ["forking"]]);
  const replacement = await rolling(run).rollback(source, saved);
  await call(replacement);
  await close(replacement);
  assert.deepEqual(await read(), ["UNVERIFIED", 2, ["forking"]]);
});

test("F16: a rollback that fails before the announcement leaves the run as it was, and works later", { timeout: 10_000 }, async () => {
  let down = false;
  const { cluster, run, source, heard, call, close, read } = await onWorker(() => down);
  const saved = await rolling(run).point(source);
  await close(source);
  down = true;
  assert.match((await caught(() => rolling(run).rollback(source, saved))).message, /\/healthz/);
  down = false;
  const withData = { ...saved, point: { ...saved.point, shape: { ...saved.point.shape, devices: [...saved.point.shape.devices, { kind: "block", name: "data", disk: "dsk_data" }] }, disks: { ...saved.point.disks, data: "dsk_data_of_point" } } } as Saved;
  assert.match((await caught(() => rolling(run).rollback(source, withData))).message, /disk/i);
  assert.ok(!heard.includes("/forktallie/forking"), "control: nothing was announced");
  assert.deepEqual([await read(), cluster.machines.size], [["VERIFIED", 1, []], 1]);
  const replacement = await rolling(run).rollback(source, saved);
  await call(replacement);
  await close(replacement);
  assert.deepEqual(await read(), ["VERIFIED", 2, []]);
});

// F17

const isReport = (asked: Request): boolean => pathOf(asked) === "/forktallie/report";
const listing = (...machines: string[]): Response => json({ ...emptyReport("nightly"), machines: machines.map((machine) => ({ machine, from: null, replaces: null })) });
/** Whether it declares a first machine, and not forks. */
const declaresFirst = async (asked: Request): Promise<boolean> => isExpect(asked) && (await asked.clone().json() as Expected[]).some(({ from }) => from === null);
/** A service that refuses every first machine, as it does one that another process declared as a fork. Its report is `report()`. */
const refusing = (report: () => Response, refusal: () => Response = () => json({ error: "declared otherwise" }, 400)) => {
  const passed = setting();
  return setting("nightly", async (asked) => {
    if (await declaresFirst(asked)) return refusal();
    return isReport(asked) ? report() : passed.fetched(asked);
  });
};
const eitherWay = [
  ["point", (run: Run, source: OciMachine) => rolling(run).point(source)],
  ["fork", (run: Run, source: OciMachine) => run.fork(source, 1)],
] as const;

for (const [what, start] of eitherWay) {
  test(`F17: ${what} goes on when the source's declaration is refused and the report lists the source`, async () => {
    let source = "";
    const { cluster, run, requests } = refusing(() => listing("mch_another", source));
    const machine = cluster.add();
    source = machine.id;
    const { point } = await start(run, machine);
    assert.equal(point.of, source);
    assert.ok(cluster.points.has(point.id));
    const paths = requests.map(pathOf);
    assert.ok(paths.indexOf("/forktallie/expect") < paths.indexOf("/forktallie/report"), "it reads the report after the refusal");
  });

  for (const [how, report] of [
    ["does not list the source", () => listing("mch_another")],
    ["lists no machine", () => listing()],
    ["has no list of machines (derived)", () => json({ run: "nightly", verdict: "UNVERIFIED", count: 0, operations: [], epochs: [], problems: [] })],
  ] as const) {
    test(`F17: ${what} throws the refusal when the report ${how}, and nothing is captured`, async () => {
      const { cluster, run, requests } = refusing(report);
      const { message } = await caught(() => start(run, cluster.add()));
      assert.match(message, /\/forktallie\/expect/);
      assert.match(message, /400/);
      assert.equal(requests.filter(isReport).length, 1, "it has read the report");
      assert.equal(cluster.of("capture").length, 0);
    });
  }

  test(`F17 (derived): ${what} throws when the report cannot be read either, and nothing is captured`, { timeout: 10_000 }, async () => {
    const { cluster, run, requests } = refusing(unreachable);
    await caught(() => start(run, cluster.add()));
    assert.ok(requests.some(isReport), "it has asked for the report");
    assert.equal(cluster.of("capture").length, 0);
  });

  test(`F17 (derived): ${what} does not take a report for a declaration that got a 503`, { timeout: 10_000 }, async () => {
    let source = "";
    const { cluster, run, requests } = refusing(() => listing(source), () => json({ error: "down" }, 503));
    const machine = cluster.add();
    source = machine.id;
    assert.match((await caught(() => start(run, machine))).message, /\/forktallie\/expect.*503|503.*\/forktallie\/expect/s);
    assert.deepEqual([requests.filter(isReport).length, cluster.of("capture").length], [0, 0]);
  });
}

/** A point, and a `Run` of another process, which declared nothing itself. */
async function fromAnotherProcess(listed: (current: string) => string[]) {
  let current = "";
  const set = setting("nightly", (asked) => (isReport(asked) ? listing(...listed(current)) : undefined));
  const saved = kept(await rolling(set.run).point(set.cluster.add()));
  const machine = set.cluster.add();
  current = machine.id;
  const already = set.requests.length;
  return { ...set, saved, current: machine, other: rolling(new Run(set.cluster.client, { run: "nightly", service, fetch: set.fetched })), since: () => set.requests.slice(already).map(pathOf) };
}

test("F17: rollback of a machine this Run did not declare reads the report, and announces only then", async () => {
  const { cluster, saved, current, other, since } = await fromAnotherProcess((id) => ["mch_another", id]);
  const { id } = await other.rollback(current, saved);
  assert.ok(cluster.machines.has(id));
  const paths = since();
  assert.ok(paths.includes("/forktallie/report") && paths.indexOf("/forktallie/report") < paths.indexOf("/forktallie/forking"));
  assertUntouched(cluster, current, saved);
});

test("F17: rollback of a machine nobody declared throws an error that names it, and announces, copies and makes nothing", async () => {
  const { cluster, saved, current, other, since } = await fromAnotherProcess(() => ["mch_another"]);
  const { message } = await caught(() => other.rollback(current, saved));
  assert.match(message, new RegExp(`\\b${current.id}\\b`));
  assert.ok(since().includes("/forktallie/report"), "it has read the report");
  assert.deepEqual(["forking", "copy", "create"].map((what) => whats(cluster.events).filter((one) => one === what).length), [0, 0, 0]);
  assertUntouched(cluster, current, saved);
});

test("F17: rollback reads no report when this Run declared the machine itself, as a first machine, a fork or a replacement", async () => {
  const { cluster, run, requests } = setting();
  const source = cluster.add();
  const saved = kept(await rolling(run).point(source));
  const { machines: [fork] } = await run.fork(source, 1);
  const replacement = await rolling(run).rollback(source, saved);
  await rolling(run).rollback(fork!, saved);
  await rolling(run).rollback(replacement, saved);
  assert.equal(cluster.of("create").length, 4, "control: all of them were made");
  assert.equal(requests.filter(isReport).length, 0);
});

test("F17: another process can save, fork and roll back a fork that this one declared", { timeout: 10_000 }, async () => {
  const { ledger, run, another, source, served, call, close, read } = await onWorker();
  const { machines: [fork] } = await run.fork(source, 1);
  await call(fork!);
  const saved = kept(await rolling(another()).point(fork!));
  const { machines: [grandchild] } = await another().fork(fork!, 1);
  await call(grandchild!);
  const replacement = await rolling(another()).rollback(fork!, saved);
  await call(replacement);
  await close(source, fork!, grandchild!, replacement);
  assert.deepEqual([await read(), served.length], [["VERIFIED", 4, []], 4]);
  assert.deepEqual(machinesOf(ledger), [
    { machine: source.id, from: null, replaces: null }, { machine: fork!.id, from: source.id, replaces: null },
    { machine: grandchild!.id, from: fork!.id, replaces: null }, { machine: replacement.id, from: fork!.id, replaces: fork!.id },
  ]);
});

test("F17: a rollback of a machine nobody declared leaves the run as it was", { timeout: 10_000 }, async () => {
  const { cluster, run, source, heard, close, read } = await onWorker();
  const saved = await rolling(run).point(source);
  await close(source);
  const stranger = cluster.add();
  assert.match((await caught(() => rolling(run).rollback(stranger, saved))).message, new RegExp(`\\b${stranger.id}\\b`));
  assert.ok(!heard.includes("/forktallie/forking"));
  assert.deepEqual(await read(), ["VERIFIED", 1, []]);
});

// F18

for (const [what, change] of [
  ["gone", (cluster: Cluster, { id }: OciMachine) => void cluster.machines.delete(id)],
  ["stopped", (cluster: Cluster, current: OciMachine) => void cluster.machines.set(current.id, { ...current, phase: "stopped", wanted: "stopped" })],
  ["on another worker by now", (cluster: Cluster, current: OciMachine) => void cluster.machines.set(current.id, { ...current, on: "worker-4" })],
] as const) {
  test(`F18: a machine that is ${what} can be rolled back, on the worker it was given with, and Virtax is asked nothing about it`, async () => {
    const set = setting();
    const { cluster } = set;
    const { run, saved, current } = await savedAndCurrent(set);
    change(cluster, current);
    const about: string[] = [];
    const calls = cluster.client.machine as unknown as Record<string, (ref: Named, ...rest: unknown[]) => unknown>;
    for (const [method, real] of Object.entries(calls)) {
      if (method !== "create") calls[method] = (ref, ...rest) => {
        if (idOf(ref) === current.id) about.push(method);
        return real(ref, ...rest);
      };
    }
    const replacement = await run.rollback(current, saved);
    assert.ok(cluster.machines.has(replacement.id));
    assert.deepEqual(cluster.of("create").map(({ options }) => options.on), ["worker-3"]);
    assert.deepEqual(about, []);
  });
}

// G9

type Remembering = Run & { memory(machine: OciMachine | string): Promise<Remembrance> };
test("G9: memory reads the report once, and answers memoryOf, for a machine or its id", async () => {
  const cluster = new Cluster();
  const [old, now] = [cluster.add(), cluster.add()];
  const operation = (machine: string, seq: number) => ({ epoch: machine, seq, machine, name: "chat", outcome: "ok", response: `${machine}-${seq}`, from: null });
  const epoch = (machine: string, parent: string | null, at: number | null, operations: number) => ({ id: machine, machine, parent, at, closed: 1, operations, lacks: [] });
  const report = {
    run: "nightly", verdict: "VERIFIED", count: 3, problems: [], carried: [], operations: [operation(old.id, 1), operation(old.id, 2), operation(now.id, 1)],
    epochs: [epoch(old.id, null, null, 2), epoch(now.id, old.id, 1, 1)], machines: [{ machine: old.id, from: null, replaces: null }, { machine: now.id, from: old.id, replaces: old.id }],
  };
  const { run, requests } = setting("nightly", (asked) => (pathOf(asked) === "/forktallie/report" ? json(report) : undefined));
  const memoryOf = await loadMemoryOf();
  const expected = memoryOf(report as unknown as Report, now.id);
  assert.ok(expected.sure && expected.undone?.length === 1, "control: there is a call undone");
  for (const machine of [now, now.id]) {
    requests.length = 0;
    assert.deepEqual(await (run as Remembering).memory(machine), expected);
    assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [`GET ${service}/forktallie/report?run=nightly`]);
  }
});

test("G9: after a rollback, memory says which call was undone, and it is not sure before every machine has closed", { timeout: 10_000 }, async () => {
  const { run, source, call, close } = await onWorker();
  const remembering = run as Remembering;
  const saved = await run.point(source);
  await call(source);
  const replacement = await run.rollback(source, saved);
  await call(replacement);
  await close(replacement);
  assert.equal((await remembering.memory(replacement)).sure, false);
  await close(source);
  const said = await remembering.memory(replacement);
  assert.ok(said.sure, "it is sure");
  assert.deepEqual([said.remembered.map(({ response }) => response).sort(), said.undone?.map(({ response }) => response)], [["msg-1", "msg-3"], ["msg-2"]]);
});

test("G9 (derived): memory throws, naming the route, when the report cannot be read", async () => {
  const { cluster, run } = setting("nightly", (asked) => (pathOf(asked) === "/forktallie/report" ? json({ error: "down" }, 503) : undefined));
  assert.match((await caught(() => (run as Remembering).memory(cluster.add()))).message, /\/forktallie\/report/);
});

// H2

/** Each way to declare, how many declarations go before the one that is answered wrongly, and how many machines are made by then. */
const declaring = [
  ["expect", 0, 0, (run: Run, machine: OciMachine) => run.expect(machine)],
  ["point", 0, 0, (run: Run, machine: OciMachine) => run.point(machine)],
  ["fork, for its source", 0, 0, (run: Run, machine: OciMachine) => run.fork(machine, 2)],
  ["fork, for the forks", 1, 2, (run: Run, machine: OciMachine) => run.fork(machine, 2)],
] as const;
const wrongLists = [
  ["an empty object", () => ({})],
  ["an error object", () => ({ error: "could not commit" })],
  ["no machine", () => ({ expected: [] })],
  ["another machine", (ids: string[]) => ({ expected: ["mch_another", ...ids.slice(1)] })],
  ["one machine more", (ids: string[]) => ({ expected: [...ids, "mch_another"] })],
  ["its machines and an error", (ids: string[]) => ({ expected: ids, error: "could not commit" })],
  ["its machines under another name (derived)", (ids: string[]) => ids],
  ["null (derived)", () => null],
] as const;
/** Answers the declaration after the first `before` with what `body` makes of its machines. */
const answering = (before: number, body: (ids: string[]) => unknown) => setting("nightly", (asked, nth) => (isExpect(asked) && nth === before + 1
  ? asked.json().then((machines) => json(body((machines as Expected[]).map(({ machine }) => machine)))) : undefined));

for (const [what, before, made, declare] of declaring) {
  for (const [how, body] of wrongLists) {
    test(`H2: a declaration of ${what}, answered 200 with ${how}, has failed, and is not asked again`, { timeout: 10_000 }, async () => {
      const set = answering(before, body);
      const source = set.cluster.add();
      assert.match((await caught(() => declare(set.run, source))).message, /\/forktallie\/expect/);
      assert.equal(set.requests.filter(isExpect).length, before + 1, "asked once");
      assert.equal(set.cluster.of("capture").length, before, "a source that is not declared is not captured");
      assert.equal(set.cluster.of("create").length, made);
      await pause(30);
      assert.deepEqual([[...set.cluster.machines.keys()], set.cluster.points.size], [[source.id], 0], "what was made is removed");
      assert.deepEqual([...set.cluster.disks].filter((disk) => /copy|unlabelled/.test(disk)), []);
    });
  }
}

for (const [how, change] of [["in another order", (ids: string[]) => ids.reverse()], ["short of one", (ids: string[]) => ids.slice(1)]] as const) {
  test(`H2: forks whose machines are answered ${how} are not declared, and are removed`, async () => {
    const set = answering(1, (ids) => ({ expected: change(ids) }));
    const source = set.cluster.add();
    assert.match((await caught(() => set.run.fork(source, 2))).message, /\/forktallie\/expect/);
    assert.deepEqual([...set.cluster.machines.keys()], [source.id]);
  });
}

for (const [how, body] of wrongLists) {
  test(`H2: a rollback whose declaration is answered 200 with ${how} removes what it made, and keeps the rest`, async () => {
    const set = answering(2, body);
    const { run, source, saved, current } = await savedAndCurrent(set);
    assert.match((await caught(() => run.rollback(current, saved))).message, /\/forktallie\/expect/);
    assert.equal(set.requests.filter(isExpect).length, 3, "asked once");
    assert.equal(set.cluster.of("create").length, 1, "control: the replacement was made");
    assert.deepEqual([...set.cluster.machines.keys()], [source.id, current.id]);
    assert.deepEqual(set.cluster.of("remove disk").map(({ disk }) => disk), set.cluster.of("copy").map(({ disk }) => disk));
    assertUntouched(set.cluster, current, saved);
  });
}

test("H2 (derived): a wrong 200 to a source's declaration is no refusal, so the report is not asked about it", async () => {
  const { cluster, run, requests } = answering(0, () => ({}));
  await caught(() => run.point(cluster.add()));
  assert.equal(requests.filter(isReport).length, 0);
});

test("H2 (derived): a machine whose declaration was answered wrongly is declared again the next time", async () => {
  const { cluster, run, requests } = answering(0, () => ({}));
  const source = cluster.add();
  await caught(() => run.expect(source));
  await run.point(source);
  assert.equal(requests.filter(isExpect).length, 2);
});

// H3

for (const [what, labels, named] of [
  ["of another run", { team: "review", "forktallie.run": "another-run" }, ["nightly", "another-run"]],
  ["without a run's label", { team: "review" }, ["nightly"]],
  ["without labels", undefined, ["nightly"]],
] as const) {
  test(`H3: a point ${what} is refused before anything is announced, copied or made`, async () => {
    const set = setting();
    const { run, saved, current } = await savedAndCurrent(set);
    const { labels: _, ...point } = saved.point;
    const { message } = await caught(() => run.rollback(current, { ...saved, point: { ...point, ...(labels ? { labels } : {}) } as OciPoint }));
    for (const name of named) assert.ok(message.includes(name), `it names ${name}; it says: ${message.slice(0, 160)}`);
    assert.deepEqual([set.cluster.of("forking").length, set.cluster.of("copy").length, set.cluster.of("create").length], [0, 0, 0]);
    assertUntouched(set.cluster, current, saved);
  });
}

test("H3: a point that another process of the same run saved is accepted", async () => {
  const { cluster, fetched, run } = setting();
  const source = cluster.add();
  const saved = kept(await new Run(cluster.client, { run: "nightly", service, fetch: fetched }).point(source));
  await run.expect(source);
  assert.ok(cluster.machines.has((await run.rollback(source, saved)).id));
});

// J1

/** Answers the nth request of a route with the right body and this status. */
const restated = (route: string, status: number, which = 1) => {
  const passed = setting();
  return setting("nightly", (asked, nth) => (pathOf(asked) === route && nth === which
    ? passed.fetched(asked).then(async (answer) => new Response(await answer.text(), { status, headers: { "content-type": "application/json" } })) : undefined));
};
const fork = (run: Run, machine: OciMachine): Promise<unknown> => run.fork(machine, 2);
const point = (run: Run, machine: OciMachine): Promise<unknown> => run.point(machine);
for (const [what, route, nth, ask] of [
  ["report", "/forktallie/report", 1, (run: Run) => run.report()],
  ["traces", "/forktallie/traces", 1, (run: Run) => run.traces()],
  ["forward's traces", "/forktallie/traces", 1, (run: Run) => run.forward("http://collector.invalid")],
  ["expect", "/forktallie/expect", 1, (run: Run, machine: OciMachine) => run.expect(machine)],
  ["point's first look at the clock", "/healthz", 1, point],
  ["point's clock after the capture", "/healthz", 2, point],
  ["point's declaration", "/forktallie/expect", 1, point],
  ["fork's first look at the clock", "/healthz", 1, fork],
  ["fork's clock after the capture", "/healthz", 2, fork],
  ["fork's announcement", "/forktallie/forking", 1, fork],
  ["the forks' declaration", "/forktallie/expect", 2, fork],
] as const) {
  for (const status of [201, 202, 206]) {
    test(`J1: ${what}, answered ${status} with the right body, has failed, and is not asked again`, { timeout: 10_000 }, async () => {
      const { cluster, run, requests } = restated(route, status, nth);
      const source = cluster.add();
      const { message } = await caught(() => ask(run, source));
      assert.ok(message.includes(route) && message.includes(String(status)), `it names the route and the status; it says: ${message.slice(0, 160)}`);
      assert.equal(requests.filter((asked) => pathOf(asked) === route).length, nth);
      assert.deepEqual([[...cluster.machines.keys()], cluster.points.size], [[source.id], 0], "nothing that was made is left");
      assert.equal(requests.filter(toCollector).length, 0);
    });
  }
}

for (const [what, route, nth] of [["clock", "/healthz", 3], ["announcement", "/forktallie/forking", 1], ["declaration", "/forktallie/expect", 3]] as const) {
  test(`J1: a rollback whose ${what} is answered 202 has failed, is not asked again, and leaves the rest alone`, { timeout: 10_000 }, async () => {
    const set = restated(route, 202, nth);
    const { run, source, saved, current } = await savedAndCurrent(set);
    const { message } = await caught(() => run.rollback(current, saved));
    assert.ok(message.includes(route) && message.includes("202"), "it names the route and the status");
    assert.equal(set.requests.filter((asked) => pathOf(asked) === route).length, nth);
    assert.deepEqual([...set.cluster.machines.keys()], [source.id, current.id]);
    assertUntouched(set.cluster, current, saved);
  });
}

for (const [what, start] of eitherWay) {
  test(`J1 (derived): ${what} takes no report that is answered 202 for F17`, async () => {
    let source = "";
    const { cluster, run } = refusing(() => new Response(listing(source).body, { status: 202 }));
    const machine = cluster.add();
    source = machine.id;
    await caught(() => start(run, machine));
    assert.equal(cluster.of("capture").length, 0);
  });
}

for (const status of [200, 202, 204]) {
  test(`J1: forward takes a collector's ${status}`, async () => {
    const { run, requests } = setting("nightly", (asked) => (toCollector(asked) ? new Response(null, { status }) : undefined));
    await run.forward("http://collector.invalid");
    assert.equal(requests.filter(toCollector).length, 1);
  });
}

// J2

const lost = (): Error => new Error("the reply was lost");
/** Everything there is, by its id. */
const inventory = ({ machines, disks, points }: Cluster): string[][] => [[...machines.keys()], [...disks], [...points.keys()]].map((ids) => ids.sort());
/** Nothing is stopped or removed twice, and every listing asks for what this run made under this announcement. */
function assertOnce(cluster: Cluster, id: string): void {
  for (const ids of [cluster.of("stop").map(({ machine }) => machine), cluster.of("remove machine").map(({ machine }) => machine), cluster.of("remove disk").map(({ disk }) => disk)]) {
    assert.deepEqual(ids, [...new Set(ids)], "each thing once");
  }
  assert.deepEqual(new Set(cluster.of("list").map(({ of }) => of)), new Set(["machines", "disks"]));
  for (const { labels } of cluster.of("list")) assert.deepEqual(labels, { "forktallie.run": "nightly", "forktallie.fork": id });
}
/** A run with a source, a saved point, an earlier fork and an earlier replacement, and a machine that only has the run's label. */
async function peopled(set: Setting) {
  const { cluster } = set;
  const run = rolling(set.run);
  const source = cluster.add({ labels: { ...run.labels } });
  const saved = kept(await run.point(source));
  const { machines: [sibling] } = await run.fork(source, 1);
  const current = await run.rollback(source, saved);
  cluster.add({ labels: { ...run.labels } });
  cluster.add({ labels: { "forktallie.run": "another", "forktallie.fork": announced(cluster) } });
  const before = inventory(cluster), creations = cluster.of("create").length;
  return { run, source, saved, sibling: sibling!, current, before, creations };
}
/** Which replies are lost, counted from the first after what was there before. */
const losses = [
  ["the first machine's reply", [1], []], ["the last machine's reply", [3], []], ["every machine's reply", [1, 2, 3], []],
  ["the first disk's reply", [], [1]], ["every disk's reply", [], [1, 2, 3]], ["a machine's reply and a disk's", [1], [3]],
] as const;
for (const [what, machines, disks] of losses) {
  test(`J2: when ${what} is lost, fork removes all it made, and nothing else`, { timeout: 10_000 }, async () => {
    const set = setting();
    const { cluster } = set;
    const { run, source, saved, current, before, creations } = await peopled(set);
    cluster.loseCreate = (nth) => ((machines as readonly number[]).includes(nth - creations) ? lost() : undefined);
    cluster.loseCopy = (nth) => ((disks as readonly number[]).includes(nth - creations) ? lost() : undefined);
    assert.match((await caught(() => run.fork(source, 3))).message, /the reply was lost/);
    await pause(30);
    // The Point of the fork that failed is removed too, as D5 says.
    assert.deepEqual(inventory(cluster), before);
    assert.ok(cluster.of("stop").every(({ force }) => force));
    assert.deepEqual(cluster.machines.get(current.id), current);
    assert.ok(cluster.points.has(saved.point.id));
    assertOnce(cluster, announced(cluster, 3));
  });
}

for (const [what, lose] of [["machine", "loseCreate"], ["disk", "loseCopy"]] as const) {
  test(`J2: when the reply to a rollback's ${what} is lost, it removes what it made, and nothing else`, { timeout: 10_000 }, async () => {
    const set = setting();
    const { cluster } = set;
    const { run, saved, current, before, creations } = await peopled(set);
    cluster[lose] = (nth) => (nth > creations ? lost() : undefined);
    assert.match((await caught(() => run.rollback(current, saved))).message, /the reply was lost/);
    await pause(30);
    assert.equal(cluster.of("copy").length, creations + 1, "control: a disk was made");
    assert.deepEqual(inventory(cluster), before);
    assertUntouched(cluster, current, saved);
    assertOnce(cluster, announced(cluster, 3));
  });
}

test("J2: it asks only when every creation is over, and removes machines before disks", async () => {
  const { cluster, run } = setting();
  const source = cluster.add();
  // The quickest is lost first, and the slowest is lost long after.
  cluster.createTakes = (nth) => [0, 10, 40][nth - 1]!;
  cluster.loseCreate = (nth) => (nth === 2 ? undefined : new Error(`reply ${nth} was lost`));
  assert.match((await caught(() => run.fork(source, 3))).message, /reply 1 was lost/, "the first failure is thrown");
  await pause(60);
  assert.deepEqual([...cluster.machines.keys()], [source.id]);
  assert.deepEqual([...cluster.disks], disksOf(source));
  assert.deepEqual(whats(cluster.events).filter((what) => what.startsWith("remove")), [...Array(3).fill("remove machine"), ...Array(3).fill("remove disk"), "remove point"]);
});

test("J2: a machine that is stopped already is removed without a stop", async () => {
  const { cluster, run } = setting();
  const source = cluster.add();
  cluster.madeAs = { phase: "stopped", wanted: "stopped" };
  cluster.loseCreate = () => lost();
  await caught(() => run.fork(source, 2));
  assert.deepEqual([cluster.of("stop").length, [...cluster.machines.keys()]], [0, [source.id]]);
});

for (const failing of [["machines"], ["disks"], ["machines", "disks"]] as const) {
  test(`J2: when the listing of ${failing.join(" and ")} fails, what the replies named is still removed, and the first failure is thrown`, async () => {
    const { cluster, run } = setting();
    const source = cluster.add();
    cluster.failCreate = (nth) => (nth === 2 ? new Error("no-room") : undefined);
    cluster.failList = (of) => ((failing as readonly string[]).includes(of) ? new Error("the listing failed") : undefined);
    assert.match((await caught(() => run.fork(source, 3))).message, /no-room/);
    assert.deepEqual(new Set(cluster.of("list").map(({ of }) => of)), new Set(["machines", "disks"]), "both were asked for");
    assert.deepEqual([[...cluster.machines.keys()], [...cluster.disks], cluster.points.size], [[source.id], disksOf(source), 0]);
  });
}

test("J2: when the listing fails in a rollback whose declaration is refused, the replacement is still removed", async () => {
  const set = setting("nightly", (asked) => (forksDeclaration(asked) ? json({ error: "refused" }, 400) : undefined));
  const { run, source, saved, current } = await savedAndCurrent(set);
  set.cluster.failList = () => new Error("the listing failed");
  assert.match((await caught(() => run.rollback(current, saved))).message, /\/forktallie\/expect/);
  assert.deepEqual(new Set(set.cluster.of("list").map(({ of }) => of)), new Set(["machines", "disks"]), "both were asked for");
  assert.deepEqual([...set.cluster.machines.keys()], [source.id, current.id]);
  assert.deepEqual([...set.cluster.disks].filter((disk) => /copy/.test(disk)), []);
  assertUntouched(set.cluster, current, saved);
});

test("J2: a caller's own label of that name is overridden, on machines and disks, in a fork and a rollback", async () => {
  const set = setting();
  const { run, source, saved, current } = await savedAndCurrent(set);
  const labels = { team: "review", "forktallie.fork": "mine" };
  await run.fork(source, 1, { labels });
  await run.rollback(current, saved, { labels });
  const made = [1, 2].map((nth) => ({ team: "review", "forktallie.run": "nightly", "forktallie.fork": announced(set.cluster, nth) }));
  assert.deepEqual(set.cluster.of("create").map(({ options }) => options.labels), made);
  assert.deepEqual(set.cluster.of("copy").map(({ described }) => described.labels), made);
});

test("J2 (derived): a run whose fork lost a reply stays UNVERIFIED", { timeout: 10_000 }, async () => {
  const { cluster, run, source, close, read } = await onWorker();
  cluster.loseCreate = (nth) => (nth === 1 ? lost() : undefined);
  await caught(() => run.fork(source, 2));
  assert.deepEqual([...cluster.machines.keys()], [source.id]);
  await close(source);
  assert.deepEqual(await read(), ["UNVERIFIED", 1, ["forking"]]);
});

test("J2: against Virtax's own fake control plane, a fork and a rollback that lost their replies leave nothing behind", { timeout: 30_000 }, async () => {
  const plane = await control();
  const real = await connect({ endpoint: `127.0.0.1:${plane.server.port}`, apiKey: "a-test-key" });
  try {
    let losing = false;
    // The call reaches the control plane, and its reply does not come back.
    const losingReplies = <Part extends object>(part: Part, method: string): Part => new Proxy(part, {
      get: (target, name) => {
        const own: unknown = Reflect.get(target, name);
        if (typeof own !== "function") return own;
        return async (...given: unknown[]): Promise<unknown> => {
          const answer: unknown = await Reflect.apply(own, target, given);
          if (losing && name === method) throw lost();
          return answer;
        };
      },
    });
    for (const [part, method] of [["machine", "create"], ["disk", "copy"]] as const) {
      const set = setting();
      const client = { machine: real.machine, disk: real.disk, image: real.image, point: real.point, [part]: losingReplies<object>(real[part], method) } as unknown as Orchestrated;
      const run = new Run(client, { run: "nightly", service, fetch: set.fetched });
      const boot = await real.disk.create({ size: 2 ** 30 }, { wait: true });
      const source = await real.machine.create({ from: { kind: "oci", disk: boot.id }, command: ["node"], cpus: 1, memory: 2 ** 28 } as unknown as Parameters<Client["machine"]["create"]>[0], { wait: true }).then((made) => (made as { arrived: OciMachine }).arrived);
      const saved = await run.point(source);
      const { machines: [sibling] } = await run.fork(source, 1);
      const there = (): string[][] => ["machines", "disks", "points"].map((of) => [...(plane.state[of] as Map<string, unknown>).keys()].sort());
      const before = there();
      losing = true;
      assert.match((await caught(() => run.fork(source, 2))).message, /the reply was lost/);
      assert.match((await caught(() => run.rollback(sibling!, saved))).message, /the reply was lost/);
      losing = false;
      const after = there();
      assert.deepEqual([after[0], after[2]], [before[0], before[2]], `${part}: the machines and points`);
      assert.ok(before[1]!.every((disk) => after[1]!.includes(disk)), "every disk that was there stays");
      const made = after[1]!.filter((disk) => !before[1]!.includes(disk));
      assert.deepEqual(made, [], `${part}: no disk is left`);
    }
  } finally {
    await real.close();
    await plane.close();
  }
});

// J3

/** A refusal whose body breaks off. */
const cutShort = (status: number): Response => new Response(new ReadableStream({ pull: (body) => body.error(new Error("the body broke off")) }), { status });
for (const [what, start] of eitherWay) {
  for (const status of [400, 409]) {
    test(`J3: ${what} looks at the report when the source's declaration is a ${status} whose body cannot be read`, { timeout: 10_000 }, async () => {
      let source = "";
      const { cluster, run, requests } = refusing(() => listing(source), () => cutShort(status));
      const machine = cluster.add();
      source = machine.id;
      await start(run, machine);
      assert.deepEqual([requests.filter(isReport).length, cluster.of("capture").length], [1, 1]);
    });
  }

  test(`J3: ${what} throws that refusal, once asked, when the report does not list the source`, { timeout: 10_000 }, async () => {
    const { cluster, run, requests } = refusing(() => listing("mch_another"), () => cutShort(400));
    assert.match((await caught(() => start(run, cluster.add()))).message, /\/forktallie\/expect.*400|400.*\/forktallie\/expect/s);
    assert.deepEqual([requests.filter(isExpect).length, requests.filter(isReport).length, cluster.of("capture").length], [1, 1, 0]);
  });
}

test("J3 (derived): an announcement refused with a body that cannot be read is not sent again", { timeout: 10_000 }, async () => {
  const { cluster, run, requests } = setting("nightly", (asked) => (isForking(asked) ? cutShort(400) : undefined));
  assert.match((await caught(() => run.fork(cluster.add(), 1))).message, /\/forktallie\/forking.*400|400.*\/forktallie\/forking/s);
  assert.deepEqual([requests.filter(isForking).length, cluster.of("create").length], [1, 0]);
});

// J4

const clock = (now: string): Response => new Response(`{"ok":true,"version":null,"now":${now}}`, { status: 200, headers: { "content-type": "application/json" } });
for (const now of ["-1", "1.5", "NaN", "null", "9007199254740992", "1e400", '"5000000"', "[5000000]"]) {
  for (const [what, ask] of [["point", point], ["fork", fork]] as const) {
    test(`J4: a clock that says ${now} after ${what}'s capture is a failure that names the route, and the point is removed`, async () => {
      const { cluster, run } = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 1 ? clock(now) : undefined));
      const source = cluster.add();
      assert.match((await caught(() => ask(run, source))).message, /\/healthz/);
      assert.deepEqual([cluster.of("capture").length, cluster.of("remove point").length, cluster.points.size], [1, 1, 0]);
      assert.deepEqual([[...cluster.machines.keys()], cluster.of("forking").length], [[source.id], 0]);
    });
  }

  test(`J4 (derived): a rollback whose service's clock says ${now} fails before anything is announced`, async () => {
    const set = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 2 ? clock(now) : undefined));
    const { run, saved, current } = await savedAndCurrent(set);
    assert.match((await caught(() => run.rollback(current, saved))).message, /\/healthz/);
    assert.deepEqual([set.cluster.of("forking").length, set.cluster.of("copy").length], [0, 0]);
    assertUntouched(set.cluster, current, saved);
  });
}

for (const now of [0, Number.MAX_SAFE_INTEGER]) {
  test(`J4: a clock that says ${now} is used`, async () => {
    const { cluster, run, declared } = setting("nightly", (asked) => (pathOf(asked) === "/healthz" ? clock(String(now)) : undefined));
    const source = cluster.add();
    assert.equal((await run.point(source)).at, now);
    const { machines } = await run.fork(source, 1);
    assert.deepEqual(declared().flat().at(-1), { machine: machines[0]!.id, from: source.id, at: now });
  });
}

// J5

for (const count of [1_001, 10_000]) {
  test(`J5: a fork of ${count} machines is refused before anything is asked or captured`, async () => {
    const { cluster, run, requests } = setting();
    await caught(() => run.fork(cluster.add(), count));
    assert.deepEqual([requests.length, cluster.events.length], [0, 0]);
  });
}

test("J5: a fork of 1,000 machines is made", { timeout: 30_000 }, async () => {
  const { cluster, run } = setting();
  assert.equal((await run.fork(cluster.add(), 1_000)).machines.length, 1_000);
});

// K2

type Undoing = Run & { undone(): Promise<UndoneInRun> };
test("K2: Run.undone reads the report once, and answers undoneIn", async () => {
  const operation = (seq: number) => ({ epoch: "a", seq, machine: "mch_a", name: "chat", outcome: "ok", response: `msg-${seq}`, from: null });
  const report = {
    run: "nightly", verdict: "VERIFIED", count: 2, problems: [], carried: [], operations: [operation(1), operation(2)],
    epochs: [{ id: "a", machine: "mch_a", parent: null, at: null, closed: 1, operations: 2, lacks: [] }, { id: "b", machine: "mch_b", parent: "a", at: 1, closed: 1, operations: 0, lacks: [] }],
    machines: [{ machine: "mch_a", from: null, replaces: null }, { machine: "mch_b", from: "mch_a", replaces: "mch_a" }],
  };
  const { run, requests } = setting("nightly", (asked) => (isReport(asked) ? json(report) : undefined));
  const undoneIn = await loadUndoneIn();
  assert.deepEqual(undoneIn(report as unknown as Report), { sure: true, undone: [operation(2)] }, "control");
  assert.deepEqual(await (run as Undoing).undone(), { sure: true, undone: [operation(2)] });
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [`GET ${service}/forktallie/report?run=nightly`]);
});

test("K2 (derived): Run.undone throws, naming the route, when the report cannot be read", async () => {
  const { run } = setting("nightly", (asked) => (isReport(asked) ? json({ error: "down" }, 503) : undefined));
  assert.match((await caught(() => (run as Undoing).undone())).message, /\/forktallie\/report/);
});

// L3

for (const failing of [["machines"], ["disks"], ["machines", "disks"]] as const) {
  test(`L3: when the listing of ${failing.join(" and ")} throws at once, the other is still asked for, what is known is removed, and the first failure is thrown`, async () => {
    const { cluster, run } = setting();
    const source = cluster.add();
    cluster.throwsAtOnce = true;
    cluster.failCreate = (nth) => (nth === 2 ? new Error("no-room") : undefined);
    cluster.failList = (of) => ((failing as readonly string[]).includes(of) ? new Error("the listing failed") : undefined);
    assert.match((await caught(() => run.fork(source, 3))).message, /no-room/);
    assert.deepEqual(new Set(cluster.of("list").map(({ of }) => of)), new Set(["machines", "disks"]), "both were asked for");
    assert.deepEqual([[...cluster.machines.keys()], [...cluster.disks], cluster.points.size], [[source.id], disksOf(source), 0]);
  });
}

test("L3: when both listings throw at once in a rollback whose declaration is refused, the replacement is still removed", async () => {
  const set = setting("nightly", (asked) => (forksDeclaration(asked) ? json({ error: "refused" }, 400) : undefined));
  const { run, source, saved, current } = await savedAndCurrent(set);
  Object.assign(set.cluster, { throwsAtOnce: true, failList: () => new Error("the listing failed") });
  assert.match((await caught(() => run.rollback(current, saved))).message, /\/forktallie\/expect/);
  assert.deepEqual([...set.cluster.machines.keys()], [source.id, current.id]);
  assert.deepEqual([...set.cluster.disks].filter((disk) => /copy/.test(disk)), []);
  assertUntouched(set.cluster, current, saved);
});

// L5

for (const body of ["null", "[]", '[{"now":5000000}]', "5000000", '"5000000"', "true"]) {
  const whole = (): Response => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  for (const [what, ask] of [["point", point], ["fork", fork]] as const) {
    test(`L5: a clock whose whole answer is ${body} after ${what}'s capture is a failure that names the route, and the point is removed`, async () => {
      const { cluster, run } = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 1 ? whole() : undefined));
      const source = cluster.add();
      assert.match((await caught(() => ask(run, source))).message, /\/healthz/);
      assert.deepEqual([cluster.of("capture").length, cluster.points.size, cluster.of("forking").length], [1, 0, 0]);
      assert.deepEqual([...cluster.machines.keys()], [source.id]);
    });
  }

  test(`L5: a rollback whose service's clock answers ${body} fails, naming the route, before anything is announced`, async () => {
    const set = setting("nightly", (asked, nth) => (pathOf(asked) === "/healthz" && nth > 2 ? whole() : undefined));
    const { run, saved, current } = await savedAndCurrent(set);
    assert.match((await caught(() => run.rollback(current, saved))).message, /\/healthz/);
    assert.equal(set.cluster.of("forking").length, 0);
    assertUntouched(set.cluster, current, saved);
  });
}
