// D1 to D8, E2, E6, E9, E10, F1 and F2: the orchestrator helper, against a Virtax cluster and a service kept in memory, and against the real service.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client, CreateMachine, Described, DeviceState, DiskId, OciMachine, OciPoint, Waiting } from "virtax";
import { Ledger, type ClaimAnswer, type Expected, type Report } from "../src/core/ledger.ts";
import type { OtlpTraces } from "../src/core/otlp.ts";
import { serve } from "../src/service/server.ts";
import { Run } from "../src/virtax.ts";

type Orchestrated = Pick<Client, "machine" | "image" | "point" | "disk">;
/** What happened, in order, in the cluster and at the service. */
type Event =
  | { what: "capture"; of: string; described: Described }
  | { what: "ready"; point: string }
  | { what: "copy"; of: string; disk: string; described: Described }
  | { what: "create"; options: CreateMachine }
  | { what: "stop"; machine: string; force: boolean }
  | { what: "remove machine"; machine: string; disks: string | undefined }
  | { what: "remove disk"; disk: string }
  | { what: "remove point"; point: string }
  | { what: "healthz"; now: number }
  | { what: "forking"; run: string | null; announcement: Announcement }
  | { what: "expect"; run: string | null; machines: Expected[] };
interface Announcement { id: string; source: string; count: number }
type Of<What extends Event["what"]> = Extract<Event, { what: What }>;
type Named = string | { id: string };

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
        const point: OciPoint = { ...described, id, kind: "oci", of: machine.id, shape: machine.shape, disks: { boot: `dsk_of_${id}` }, ready: false, needs: machine.needs };
        this.disks.add(`dsk_of_${id}`);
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
        const machine = this.add({ devices, on: options.on ?? "worker-9", name: options.name, labels: options.labels, tags: options.tags });
        if ("point" in options.from) this.madeFrom.set(machine.id, options.from.point);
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
        this.points.delete(point.id);
        this.disks.delete(point.disks["boot"]!);
      },
    },
    disk: {
      copy: async (ref: Named, described: Described = {}, waiting?: Waiting) => {
        const of = idOf(ref);
        if (!this.disks.has(of)) throw new Error(`no-such-disk ${of}`);
        const failure = this.failCopy(this.#count("copy"));
        if (failure) throw failure;
        const id = `dsk_copy_${++this.#ids}`;
        this.disks.add(id);
        this.events.push({ what: "copy", of, disk: id, described });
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
const emptyReport = (run: string): Report => ({ run, verdict: "UNVERIFIED", count: 0, operations: [], epochs: [], problems: [] });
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
      case "POST /forktallie/expect":
        cluster.events.push({ what: "expect", run: url.searchParams.get("run"), machines: JSON.parse(await asked.text()) as Expected[] });
        return json({});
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

test("D3: the forks, their disks and the Point carry the run's label and the caller's, and the run's wins", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 2, { labels: { team: "review", "forktallie.run": "another" } });
  const labels = { team: "review", "forktallie.run": "nightly" };
  assert.deepEqual(cluster.of("create").map(({ options }) => options.labels), [labels, labels]);
  assert.deepEqual(cluster.of("copy").map(({ described }) => described.labels), [labels, labels]);
  assert.deepEqual(cluster.of("capture").map(({ described }) => described.labels), [labels]);
  assert.deepEqual(run.labels, { "forktallie.run": "nightly" }, "the run's own labels stay as they are");
});

test("D3: with no labels given, the run's label is on all of them", async () => {
  const { cluster, run } = setting();
  await run.fork(cluster.add(), 1);
  const labels = { "forktallie.run": "nightly" };
  assert.deepEqual([cluster.of("create")[0]!.options.labels, cluster.of("copy")[0]!.described.labels, cluster.of("capture")[0]!.described.labels], [labels, labels, labels]);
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
    return nth === 2 ? unreachable() : json({});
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
  for (const [id, own] of memories) ledger.present(id, { run: "nightly", ...own, nonce: nonce(), missed: 0, open: [] });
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
  for (const [id, memory] of memories) await post(id, "/forktallie/present", { run: name, ...memory, nonce: nonce(), missed: 0, open: [] });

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
    for (const { id } of machines) await tell(id, "present", { ...memoryOf(id), nonce: nonce(), missed: 0, open: [] });
  };
  /** The machine says that it is done, and that the ledger never heard of one call it made. */
  const closeWithMissed = ({ id }: { id: string }): Promise<unknown> => tell(id, "present", { ...memoryOf(id), nonce: nonce(), missed: 1, open: [] });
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
