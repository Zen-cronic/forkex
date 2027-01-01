// What the tests of quiet points share: the real service and ledger, with a relay for each machine and one for the host on
// which a test reads and meddles with every request, an agent played by hand, and a Virtax cluster in memory.
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client, CreateMachine, Described, DeviceState, OciMachine, OciPoint, Waiting } from "virtax";
import { Forkex } from "../src/client/index.ts";
import { Ledger, type Report } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import { Run, type RunOptions } from "../src/virtax.ts";

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const until = async (what: string, done: () => boolean, ms = 5_000): Promise<void> => {
  for (const end = performance.now() + ms; !done();) {
    assert.ok(performance.now() < end, `${what} did not come within ${ms} ms`);
    await pause(5);
  }
};
/** Whether it has ended after so long. It goes on all the same. */
export const endsWithin = (work: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([work.then(() => true, () => true), pause(ms).then(() => false)]);
export const caught = async (work: Promise<unknown>): Promise<Error> => {
  const error = await work.then(() => undefined, (thrown: unknown) => thrown);
  assert.ok(error instanceof Error, "nothing was thrown");
  return error;
};
export const waits = { "forkex-waits": "1" };
export const host = "host";

export interface Said { status: number; text: string; json: any }
export interface Asked { from: string; method: string; path: string; query: URLSearchParams; headers: IncomingHttpHeaders; body: string; at: number }
/** `answered` and `text` are what the caller got, and stay out when it got nothing. */
export interface Seen extends Asked { answered?: number; text?: string }
/** In the service's place: an answer, `drop` for a request that never arrives, or `lose` for an answer that never does. */
export type Instead = { status?: number; body: unknown } | "drop" | "lose" | undefined;

const servers = new Set<Server>();
const listen = async (server: Server): Promise<number> => {
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
export const closeAll = (): void => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  servers.clear();
};
/** One request from this loopback address. */
export const askAt = (port: number, address: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Said> => new Promise((resolve, reject) => {
  const sent = request({ host: "127.0.0.1", port, path, method, localAddress: address, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, agent: false, timeout: 10_000 }, (answer) => {
    let text = "";
    answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => {
      let json: any;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: answer.statusCode ?? 0, text, json });
    });
  });
  sent.on("timeout", () => sent.destroy(new Error(`${method} ${path} did not answer`))).on("error", reject).end(body);
});

export class Place {
  readonly ledger = new Ledger(":memory:");
  /** Every request through a relay, in the order they arrived. */
  readonly seen: Seen[] = [];
  /** What happened at the host and in the cluster, in order. */
  readonly log: string[] = [];
  instead: (asked: Asked, nth: number) => Instead | Promise<Instead> = () => undefined;
  readonly #addresses = new Map<string, string>([[host, "127.0.0.1"]]);
  #port = 0;

  static async of(): Promise<Place> {
    const place = new Place();
    place.#port = await listen(serve(place.ledger, {
      whoIs: async (address) => {
        const id = [...place.#addresses].find(([, held]) => held === address)?.[0];
        return id === undefined || id === host ? undefined : { id };
      },
      isHost: (address) => address === "127.0.0.1",
    }));
    return place;
  }
  #addressOf(who: string): string {
    if (!this.#addresses.has(who)) this.#addresses.set(who, `127.0.0.${this.#addresses.size + 1}`);
    return this.#addresses.get(who)!;
  }
  /** Straight to the service. No relay sees it. */
  ask(who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Said> {
    return askAt(this.#port, this.#addressOf(who), method, path, body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers);
  }
  /** Sends half of a claim's body, and the rest when it is told to. */
  async slowly(machine: string, claim: object, headers: Record<string, string> = waits): Promise<() => Promise<Said>> {
    const body = JSON.stringify(claim), half = body.length >> 1;
    let hear = (_: Said): void => {}, fail = (_: Error): void => {};
    const said = new Promise<Said>((resolve, reject) => { [hear, fail] = [resolve, reject]; });
    const sent = request({ host: "127.0.0.1", port: this.#port, path: "/forkex/claim", method: "POST", localAddress: this.#addressOf(machine), headers: { "content-type": "application/json", "content-length": body.length, ...headers }, agent: false }, (answer) => {
      let text = "";
      answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => hear({ status: answer.statusCode ?? 0, text, json: JSON.parse(text) }));
    }).on("error", fail);
    await new Promise<void>((resolve) => sent.write(body.slice(0, half), () => resolve()));
    await pause(50);
    return () => { sent.end(body.slice(half)); return said; };
  }
  /** From an address that is no machine's. */
  askAsNobody(method: string, path: string, body?: unknown): Promise<Said> {
    return askAt(this.#port, "127.0.0.250", method, path, body === undefined ? undefined : JSON.stringify(body));
  }
  close(machine: string, { run = "r", id = "gate-1", for: ms = 60_000 }: { run?: string; id?: string; for?: number } = {}): Promise<Said> {
    return this.ask(host, "POST", `/forkex/gate?run=${encodeURIComponent(run)}`, { machine, id, for: ms });
  }
  gate(id = "gate-1", run = "r"): Promise<Said> { return this.ask(host, "GET", `/forkex/gate?run=${run}&id=${id}`); }
  /** With a `request` the same one may be sent again, when its answer was lost. */
  open(id = "gate-1", run = "r", request?: string): Promise<Said> { return this.ask(host, "DELETE", `/forkex/gate?run=${run}&id=${id}${request === undefined ? "" : `&request=${request}`}`); }

  /** An address of the service for this caller alone. `who` may change, as when a process wakes up in a copy of its machine. */
  async relay(who: string | (() => string)): Promise<string> {
    const port = await listen(createServer((asked, answer) => {
      const from = typeof who === "string" ? who : who();
      let body = "";
      asked.setEncoding("utf8").on("data", (part: string) => { body += part; }).on("end", () => void (async () => {
        const { pathname, searchParams } = new URL(asked.url!, "http://service.invalid");
        const one: Seen = { from, method: asked.method!, path: pathname, query: searchParams, headers: asked.headers, body, at: performance.now() };
        this.seen.push(one);
        if (from === host) this.log.push(`${one.method} ${pathname.replace("/forkex/", "")}`);
        const instead = await this.instead(one, this.seen.filter((other) => other.from === from && other.method === one.method && other.path === pathname).length);
        if (instead === "drop") return void asked.socket.destroy();
        const said: Said = typeof instead === "object" ? { status: instead.status ?? 200, text: JSON.stringify(instead.body), json: instead.body }
          : await this.ask(from, one.method, asked.url!, body === "" ? undefined : body, Object.fromEntries(Object.entries(asked.headers).filter(([name]) => name.startsWith("forkex-") || name === "content-type")) as Record<string, string>);
        if (instead === "lose") return void asked.socket.destroy();
        Object.assign(one, { answered: said.status, text: said.text });
        answer.writeHead(said.status, { "content-type": "application/json" }).end(said.text);
      })().catch(() => asked.socket.destroy()));
    }));
    return `http://127.0.0.1:${port}`;
  }
  of(who: string, path: string, method = "POST"): Seen[] {
    return this.seen.filter((one) => one.from === who && one.path === `/forkex/${path}` && one.method === method);
  }
  declare(...machines: [machine: string, from?: string, at?: number][]): void {
    for (const [machine, from, at = Date.now()] of machines) this.ledger.expect("r", [from === undefined ? { machine, from: null } : { machine, from, at }]);
  }
  read(run = "r"): [verdict: string, count: number, kinds: string[]] {
    const { verdict, count, problems } = this.ledger.report(run);
    return [verdict, count, problems.map(({ kind }) => kind)];
  }
  report(run = "r"): Report { return this.ledger.report(run); }
}

/** The real client in a machine, with the answers of its provider under the test's hand. */
export class Agent {
  readonly problems: unknown[] = [];
  /** The keys that the work was given, in the order the calls began. */
  readonly keys: (string | undefined)[] = [];
  readonly client: Forkex;
  constructor(url: string, { run = "r", waits }: { run?: string; waits?: boolean } = { waits: true }) {
    this.client = new Forkex({ url, run, onProblem: (error: unknown) => { this.problems.push(error); }, ...(waits === undefined ? {} : { waits }) } as ConstructorParameters<typeof Forkex>[0]);
  }
  /** Starts a call. It begins at the provider when its work does, and ends there when `ends` does. */
  start(answer: string, ends: Promise<unknown> = Promise.resolve()): Promise<string> {
    return this.client.operation("chat", async ({ key }) => {
      this.keys.push(key);
      await ends;
      return answer;
    }, { responseId: (id) => id });
  }
}
export const opener = (): { done: Promise<void>; end: () => void } => {
  let end = (): void => {};
  return { done: new Promise<void>((resolve) => { end = resolve; }), end: () => end() };
};

export interface Operation { epoch: string; seq: number }
export interface Memory { epoch: string | null; last: number; open: Operation[] }
export const neverRan: Memory = { epoch: null, last: 0, open: [] };
let drawn = 0;
export const nonce = (): string => `nonce-of-the-test-${++drawn}`;
/** An agent played by hand, request by request. It says that it waits unless it is told otherwise. */
export class Hand {
  memory: Memory;
  came: { epoch: string; last: number } | null = null;
  readonly #place: Place;
  readonly machine: string;
  readonly run: string;
  constructor(place: Place, machine: string, { run = "r", memory = neverRan }: { run?: string; memory?: Memory } = {}) {
    [this.#place, this.machine, this.run, this.memory] = [place, machine, run, structuredClone(memory)];
  }
  /** The claim that it would send now. */
  written(own = nonce()): object {
    const { epoch, last, open } = this.memory;
    return { run: this.run, epoch, last, nonce: own, name: "chat", input: "h", missed: 0, open: open.map(({ epoch: of, seq }) => `${of}#${seq}`), attempt: 1 };
  }
  send(claim: object | string, headers: Record<string, string> = waits): Promise<Said> { return this.#place.ask(this.machine, "POST", "/forkex/claim", claim, headers); }
  /** Claims, moves to an epoch of its own when it is told that it is in a copy, and gives what was granted. */
  async claim(headers: Record<string, string> = waits): Promise<Operation> { return this.granted(await this.send(this.written(), headers), headers); }
  async granted({ status, text, json }: Said, headers: Record<string, string> = waits): Promise<Operation> {
    assert.equal(status, 200, text);
    if (json.forked) {
      this.came = { epoch: json.forked.parent, last: this.memory.last };
      Object.assign(this.memory, { epoch: json.forked.epoch, last: 0 });
      return this.claim(headers);
    }
    assert.ok(json.granted, `no grant: ${text}`);
    const { epoch, seq } = json.granted as Operation;
    Object.assign(this.memory, { epoch, last: seq });
    this.memory.open.push({ epoch, seq });
    return { epoch, seq };
  }
  settle({ epoch, seq }: Operation, response: string | null): Promise<Said> {
    this.memory.open = this.memory.open.filter((one) => one.epoch !== epoch || one.seq !== seq);
    return this.#place.ask(this.machine, "POST", "/forkex/settle", { run: this.run, epoch, seq, current: this.memory.epoch, last: this.memory.last, nonce: nonce(), outcome: response === null ? "error" : "ok", response });
  }
  async call(response: string, headers: Record<string, string> = waits): Promise<Operation> {
    const operation = await this.claim(headers);
    assert.equal((await this.settle(operation, response)).status, 200);
    return operation;
  }
  present(): Promise<Said> {
    const { epoch, last, open } = this.memory;
    return this.#place.ask(this.machine, "POST", "/forkex/present", { run: this.run, epoch, last, nonce: nonce(), missed: 0, open: open.map(({ epoch: of, seq }) => `${of}#${seq}`), came: this.came });
  }
}
/** What the memory of a machine holds of the run, by what its relay has passed on to it. */
export function memoryOf(place: Place, machine: string): Memory {
  const memory = structuredClone(neverRan);
  for (const { from, path, body, text } of place.seen) {
    if (from !== machine) continue;
    if (path === "/forkex/claim" && text !== undefined) {
      const { granted } = JSON.parse(text) as { granted?: Operation };
      if (!granted) continue;
      Object.assign(memory, { epoch: granted.epoch, last: granted.seq });
      memory.open.push({ epoch: granted.epoch, seq: granted.seq });
    }
    if (path === "/forkex/settle") {
      const { epoch, seq } = JSON.parse(body) as Operation;
      memory.open = memory.open.filter((one) => one.epoch !== epoch || one.seq !== seq);
    }
  }
  return memory;
}

/** A cluster in memory, with as much of Virtax as saving a point, a fork and a rollback need. */
export class Cluster {
  readonly machines = new Map<string, OciMachine>();
  readonly points = new Map<string, OciPoint>();
  readonly disks = new Set<string>();
  /** Runs while the point is saved, before it is ready. */
  onCapture: (machine: string) => unknown = () => {};
  failCapture: Error | undefined;
  readonly #log: string[];
  #ids = 0;
  constructor(place: Place) { this.#log = place.log; }

  add(id = `mch_${++this.#ids}`, over: Partial<OciMachine> = {}): OciMachine {
    const machine = {
      id, kind: "oci", command: ["node"], args: [], env: {}, services: [], cpus: 1, memory: 2 ** 30, on: "worker-1", phase: "running", wanted: "running",
      needs: { architecture: "x86-64" }, shape: { kind: "oci", cpus: 1, memory: 2 ** 30, devices: [] }, devices: [{ kind: "block", name: "boot", disk: `dsk_of_${id}`, boot: true }], ...over,
    } as unknown as OciMachine;
    this.machines.set(id, machine);
    this.disks.add(`dsk_of_${id}`);
    return machine;
  }
  #machine(ref: string | { id: string }): OciMachine {
    return this.machines.get(typeof ref === "string" ? ref : ref.id) ?? assert.fail("no such machine");
  }
  readonly client = {
    machine: {
      get: async (ref: string | { id: string }) => this.#machine(ref),
      list: async () => [],
      until: async (ref: string | { id: string }) => this.#machine(ref),
      capture: async (ref: string | { id: string }, described: Described = {}, waiting?: Waiting) => {
        const { id: of, shape, needs } = this.#machine(ref), id = `pnt_${++this.#ids}`;
        this.#log.push("capture");
        if (this.failCapture) throw this.failCapture;
        const point = { ...described, id, kind: "oci", of, shape: { ...shape, devices: [{ kind: "block", name: "boot", disk: `dsk_of_${of}` }] }, disks: { boot: `dsk_of_${id}` }, ready: false, needs } as unknown as OciPoint;
        this.points.set(id, point);
        this.disks.add(`dsk_of_${id}`);
        const ready = (async () => {
          await this.onCapture(of);
          await pause(10);
          this.points.set(id, { ...point, ready: true } as OciPoint);
          this.#log.push("ready");
          return this.points.get(id)!;
        })();
        return waiting?.wait ? ready : point;
      },
      create: async ({ name, labels, on, from }: CreateMachine, waiting?: Waiting) => {
        this.#log.push("create");
        const machine = this.add(undefined, { name, labels, on, devices: [{ kind: "block", name: "boot", disk: from.disk, boot: true }] as DeviceState[] } as Partial<OciMachine>);
        return waiting?.wait ? { arrived: machine } : machine;
      },
      stop: async (ref: string | { id: string }, options?: Waiting) => {
        const machine = { ...this.#machine(ref), phase: "stopped", wanted: "stopped" } as OciMachine;
        this.machines.set(machine.id, machine);
        return options?.wait ? { arrived: machine } : { machine: machine.id, wanted: "stopped" };
      },
      remove: async (ref: string | { id: string }) => {
        const { id } = this.#machine(ref);
        this.machines.delete(id);
        return { removed: id, disks: [], left: [] };
      },
    },
    image: {
      point: async ({ id }: OciPoint, { disk }: { disk?: string | { id: string } } = {}) => ({ kind: "oci", disk: typeof disk === "object" ? disk.id : disk ?? `dsk_of_${id}`, point: id }),
    },
    point: {
      get: async (ref: string | { id: string }) => {
        const id = typeof ref === "string" ? ref : ref.id;
        while (this.points.get(id)?.ready === false) await pause(2);
        return this.points.get(id) ?? assert.fail("no such point");
      },
      remove: async (ref: string | { id: string }) => {
        this.#log.push("remove point");
        this.points.delete(typeof ref === "string" ? ref : ref.id);
      },
    },
    disk: {
      list: async () => [],
      copy: async (_: unknown, described: Described = {}) => {
        const id = `dsk_copy_${++this.#ids}`;
        this.disks.add(id);
        return { ...described, id, size: 1, ready: true, frozen: false };
      },
      remove: async (ref: string | { id: string }) => { this.disks.delete(typeof ref === "string" ? ref : ref.id); },
    },
  } as unknown as Pick<Client, "machine" | "image" | "point" | "disk">;
}

export interface Saved { point: OciPoint; at: number; quiet?: true }
type Quiet = { name?: string; quiet?: { within: number } };
/** `Run` with what a quiet point adds to it. */
export interface QuietRun extends Omit<Run, "point" | "fork"> {
  point(source: OciMachine, options?: Quiet): Promise<Saved>;
  fork(source: OciMachine, count: number, options?: Quiet): Promise<{ point: OciPoint; machines: OciMachine[] }>;
}
export const runOn = async (place: Place, cluster: Cluster, options: Partial<RunOptions> = {}): Promise<QuietRun> =>
  new Run(cluster.client, { run: "r", ...("collect" in options ? {} : { service: await place.relay(host) }), ...options }) as unknown as QuietRun;
