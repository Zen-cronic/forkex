// The orchestrator's side: forks machines through Virtax, and tells Forkex which came from which.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Client as VirtaxClient, Device, DeviceState, Disk, NetDevice, OciMachine, OciPoint } from "virtax";
import { ask, excerpt, forward, Refusal } from "./ask.ts";
import type { Expected, Forking, Report } from "./core/ledger.ts";
import { atLeast, memoryOf, undoneIn, type AtLeast, type Memory, type Undone } from "./core/memory.ts";
import type { OtlpTraces } from "./core/otlp.ts";
import { kindOf } from "./lineage/clean-text.ts";
import { bearer } from "./service/token.ts";

export interface RunOptions {
  run: string;
  /** Forkex's host service, as this worker reaches it. For a run that stays on this worker. */
  service?: string;
  /** Forkex's collector, instead of the service, for a run on several workers. */
  collect?: { url: string; token: string };
  fetch?: typeof fetch;
}
export interface ForkOptions { name?: string; labels?: Record<string, string> }
/** `on` is the worker to start on, by its name. Without it, that is the worker of the machine that is forked or replaced. */
export interface PlacedOptions extends ForkOptions { on?: string }
/** One worker for all copies, or a list with one for each. */
export interface PlacedForkOptions extends ForkOptions { on?: string | readonly string[] }
/** `node` is needed only to choose workers. */
export type RunClient = Pick<VirtaxClient, "machine" | "image" | "point" | "disk"> & Partial<Pick<VirtaxClient, "node">>;
/** A point, and when it was ready by the service's clock. Plain data: it may be kept as JSON and used by another process. */
export interface Saved { point: OciPoint; at: number }

/** All that decides what a machine may reach is what the one it comes from had. An address belongs to one machine. */
const netsOf = (devices: readonly (Device | DeviceState)[]): NetDevice[] =>
  devices.flatMap((device) => (device.kind === "net" ? [{ kind: device.kind, name: device.name, network: device.network, egress: device.egress, names: device.names }] : []));

/** What the replies named and what the listing found, each once. The listing came later, so its word stands. */
const once = <Thing extends { id: string }>(named: readonly Thing[], found: PromiseSettledResult<readonly Thing[]>): Thing[] =>
  [...new Map([...named, ...(found.status === "fulfilled" ? found.value : [])].map((thing) => [thing.id, thing])).values()];
/** Carried by all that one fork or rollback makes, with its announcement's id. */
const forkLabel = "forkex.fork";
const mostMachines = 1_000;

/**
 * Virtax refused or failed. What it said is left out, also from the properties, for it may repeat the key it was sent.
 * `kind` is the `class` of Virtax's own failures, such as "exhausted", and `code` is theirs too, such as "no-room".
 * Either is missing when Virtax gave none that is known.
 */
export class VirtaxFailure extends Error {
  /** What `Run` was doing, such as "saving the point". */
  readonly step: string;
  readonly kind: string | undefined;
  readonly code: string | undefined;
  constructor(step: string, { kind, code }: { kind?: string; code?: string } = {}) {
    super(`${step} failed${kind ? `: ${kind}${code ? `, ${code}` : ""}` : ", and Virtax did not say of what kind the failure is"}`);
    this.step = step;
    this.kind = kind;
    this.code = code;
  }
}
/** For all that is asked of Virtax and can end what `Run` does. */
async function doing<Given>(step: string, work: () => Promise<Given>): Promise<Given> {
  try {
    return await work();
  } catch (error) {
    let kind: ReturnType<typeof kindOf>;
    try { kind = kindOf(error); } catch { /* Whatever was thrown, it says nothing. */ }
    throw new VirtaxFailure(step, kind);
  }
}

export class Run {
  /** Give these to every machine of the run. One that has them may write into this run only. */
  readonly labels: { "forkex.run": string };
  readonly #client: RunClient;
  readonly #service: string;
  readonly #fetch: typeof fetch;
  /** For the collector. Traces that are forwarded go elsewhere, without it. */
  readonly #headers: Record<string, string>;
  readonly #token: string | undefined;
  readonly #declared = new Set<string>();

  constructor(client: RunClient, { run, service, collect, fetch: send = fetch }: RunOptions) {
    if (service !== undefined && collect) throw new Error("a run asks the service or the collector, so give one of them");
    this.labels = { "forkex.run": run };
    this.#client = client;
    this.#service = (collect?.url ?? service ?? "http://10.64.255.201:4318").replace(/\/+$/, "");
    this.#fetch = send;
    this.#headers = collect ? bearer(collect.token) : {};
    this.#token = collect?.token;
  }

  async #ask<Answer>(route: string, { headers, ...init }: { method?: string; headers?: Record<string, string>; body?: string } = {}, attempts?: number): Promise<Answer> {
    const answer = await ask(this.#fetch, this.#service + route, { ...init, headers: { ...headers, ...this.#headers } }, attempts);
    try {
      return JSON.parse(answer) as Answer;
    } catch {
      throw new Error(`${this.#service}${route} did not answer in JSON: ${excerpt(answer, this.#token)}`);
    }
  }
  #of(route: string): string {
    return `${route}?run=${encodeURIComponent(this.labels["forkex.run"])}`;
  }
  /** The clock of the service or the collector, which the ledger goes by. */
  async #now(): Promise<number> {
    const now = (await this.#ask<{ now?: unknown } | null>("/healthz"))?.now;
    if (!Number.isSafeInteger(now) || (now as number) < 0) throw new Error(`${this.#service}/healthz does not say what time it is`);
    return now as number;
  }
  /**
   * Tried three times: the service takes the same announcement or declaration twice, so a lost reply need not cost the
   * forks. Goes on only with the service's own word, which is `kept`. Whatever else answers 200 may have kept nothing.
   */
  async #tell(route: string, body: unknown, kept: Record<string, unknown>): Promise<void> {
    const answer = await this.#ask(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, 3);
    const said = (answer ?? {}) as Record<string, unknown>;
    if ((said["error"] ?? null) !== null || !Object.entries(kept).every(([key, value]) => isDeepStrictEqual(said[key], value))) {
      throw new Error(`${this.#service}${route} did not confirm what it was told: ${excerpt(JSON.stringify(answer), this.#token)}`);
    }
  }
  #announce(forking: Forking): Promise<void> {
    return this.#tell(this.#of("/forkex/forking"), forking, { forking: forking.id });
  }
  async #declare(machines: Expected[], forking?: string): Promise<void> {
    const ids = machines.map(({ machine }) => machine);
    await this.#tell(this.#of("/forkex/expect") + (forking === undefined ? "" : `&forking=${encodeURIComponent(forking)}`), machines, { expected: ids });
    for (const id of ids) this.#declared.add(id);
  }
  async #isListed({ id }: OciMachine): Promise<boolean> {
    const { machines } = await this.report() as Partial<Report>;
    return machines?.some(({ machine }) => machine === id) ?? false;
  }
  /** Declares a machine that is about to be captured, unless it was declared: by this `Run`, or by another process, perhaps as a fork. */
  async #introduce(source: OciMachine): Promise<void> {
    if (this.#declared.has(source.id)) return;
    try {
      await this.expect(source);
    } catch (error) {
      if (!(error instanceof Refusal) || !(await this.#isListed(source))) throw error;
    }
  }
  /** Refuses a worker that can start no machine now, before anything is made. */
  async #serving(names: readonly string[]): Promise<void> {
    const { node } = this.#client;
    if (!node) throw new Error("to choose a worker with `on`, Run needs a Virtax client with `node`");
    const workers = await doing("looking for the workers", () => node.list({ kind: "worker" }));
    for (const name of new Set(names)) {
      const worker = workers.find((one) => one.name === name), is = worker?.membership !== "serving" ? worker?.membership : worker.health === "dead" ? worker.health : "serving";
      if (!worker) throw new Error(`${JSON.stringify(name)} is no worker of this cluster. It has ${workers.filter(({ membership, health }) => membership === "serving" && health !== "dead").map((one) => one.name).sort().join(", ") || "none that serves"}`);
      if (is !== "serving") throw new Error(`the worker ${JSON.stringify(name)} is ${is ?? "not serving yet"}, so no machine can start there`);
    }
  }
  #described({ name, labels }: ForkOptions): { name?: string; labels: Record<string, string> } {
    return { ...(name ? { name } : {}), labels: { ...labels, ...this.labels } };
  }

  /** Declares a machine that was not forked from another one of the run. */
  expect(machine: OciMachine): Promise<void> {
    return this.#declare([{ machine: machine.id, from: null }]);
  }

  /**
   * Announces a machine for each of `names`, makes them from the point and declares them. When anything fails, the
   * machines and their disks are removed again and the first failure is thrown. The point stays.
   */
  async #make({ point, at }: Saved, names: readonly (string | undefined)[], labels: Record<string, string>, place: () => Promise<{ on: string | readonly string[]; nets: NetDevice[] }>, replaces?: string): Promise<OciMachine[]> {
    const { machine, image, disk: disks } = this.#client;
    const forking: Forking = { id: randomUUID(), source: point.of, count: names.length };
    await this.#announce(forking);
    const its = { ...labels, [forkLabel]: forking.id };
    const copies: Disk[] = [], making: Promise<OciMachine>[] = [];
    try {
      const { on, nets } = await place();
      for (const [nth, name] of names.entries()) {
        making.push((async () => {
          const disk = await doing("copying the disk", () => disks.copy(point.disks["boot"]!, { labels: its }, { wait: true }));
          copies.push(disk);
          const from = await doing("looking at the point", () => image.point(point, { disk }));
          return doing("making the machine", () => machine.create({ labels: its, ...(name ? { name } : {}), on: typeof on === "string" ? on : on[nth]!, devices: nets, from }));
        })());
      }
      const machines = await Promise.all(making);
      await this.#declare(machines.map(({ id }) => ({ machine: id, from: point.of, at, ...(replaces === undefined ? {} : { replaces }) })), forking.id);
      return machines;
    } catch (error) {
      // Every creation is waited for: a machine made later would miss this.
      const made = (await Promise.allSettled(making)).flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      // Virtax may have made something and its reply got lost, so it is asked as well. A listing that fails takes nothing away,
      // also one that throws at once.
      const mine = { labels: { ...this.labels, [forkLabel]: forking.id } };
      const [machinesThere, disksThere] = await Promise.allSettled([(async () => machine.list(mine))(), (async () => disks.list(mine))()]);
      await Promise.allSettled(once(made, machinesThere).map(async (one) => {
        // One that is still starting is said to be stopped too, and wanted running.
        if (one.phase !== "stopped" || one.wanted !== "stopped") await machine.stop(one, { force: true, wait: true });
        await machine.remove(one);
      }));
      await Promise.allSettled(once(copies, disksThere).map(async (disk) => disks.remove(disk)));
      throw error;
    }
  }

  /**
   * Captures `source` and waits until the point is ready. The answer is what `rollback()` takes, now or later, here or in
   * another process, any number of times. When the service's clock cannot be read afterwards, the point is removed again
   * and that failure is thrown.
   */
  async point(source: OciMachine, options: ForkOptions = {}): Promise<Saved> {
    // Before the capture, so that a service out of reach costs no point.
    await this.#now();
    await this.#introduce(source);
    const point = await doing("saving the point", () => this.#client.machine.capture(source, this.#described(options), { wait: true }));
    try {
      return { point, at: await this.#now() };
    } catch (error) {
      await Promise.allSettled([(async () => this.#client.point.remove(point))()]);
      throw error;
    }
  }

  /**
   * Captures `source`, announces the fork, makes `count` machines from the point, and declares them. They may still be
   * starting when this answers. They start on the source's worker, or on those that `on` names. When anything fails, what was made is removed again and the first failure is thrown.
   * What was made is found by its label too, so a reply that got lost hides nothing. Three things can stay all the same: a
   * data disk that Virtax itself copied for a fork, a point that never got ready, and a machine or a disk that Virtax only
   * makes after it was asked what is there. The last two carry the run's label.
   * After a failure that follows the announcement, the run stays UNVERIFIED for good, whatever was removed: a fork may
   * have worked before it was removed, and nobody can say what it did. That holds also when the service kept the
   * announcement and all its replies were lost. No machine was made then, so it is a false alarm, and an accepted one.
   * One case differs: the service kept the forks' declaration and only its replies were lost. The run then expects forks
   * that are gone, and stays UNVERIFIED unless each of them had said it was done, with all its work counted.
   */
  async fork(source: OciMachine, count: number, options: PlacedForkOptions = {}): Promise<{ point: OciPoint; machines: OciMachine[] }> {
    if (!Number.isInteger(count) || count < 1 || count > mostMachines) throw new Error(`count must be a whole number from 1 to ${mostMachines}`);
    const { on: chosen } = options, many = typeof chosen === "string" || chosen === undefined ? undefined : chosen.length;
    if (many !== undefined && many !== count) throw new Error(`\`on\` names ${many} workers for ${count} copies: give one name, or one for each copy`);
    if (chosen !== undefined) await this.#serving(typeof chosen === "string" ? [chosen] : chosen);
    const saved = await this.point(source, options), { point } = saved, { name } = options;
    try {
      const names = Array.from({ length: count }, (_, index) => (name ? `${name}-${index + 1}` : undefined));
      const machines = await this.#make(saved, names, this.#described(options).labels, async () => {
        const { on, devices } = await doing("looking at the source machine", () => this.#client.machine.get(source));
        return { on: chosen ?? on, nets: netsOf(devices) };
      });
      return { point, machines };
    } catch (error) {
      await Promise.allSettled([(async () => this.#client.point.remove(point))()]);
      throw error;
    }
  }

  /**
   * Starts a replacement for `current` from a point that `point()` saved, and answers it. It may still be starting. It
   * has a new id and address and the network devices of the point. It starts on `current`'s worker, or on the one `on` names.
   * `current` is left running, and nothing is asked of it: it may be stopped or gone already. The caller moves the
   * traffic and then stops it. The run counts what `current` did too, so it stays UNVERIFIED until `current` has closed.
   * The point stays as well, whether this succeeds or fails.
   * A point of another run or with a data disk is refused, and so is a `current` that nobody declared, before anything is
   * announced. After a failure that follows the announcement, the replacement and its disk are removed, and the run stays
   * UNVERIFIED for good, with the one exception that `fork()` names. The same point can be rolled back to again.
   */
  async rollback(current: OciMachine, saved: Saved, { name, labels, on }: PlacedOptions = {}): Promise<OciMachine> {
    const { disks, shape, labels: its } = saved.point, run = this.labels["forkex.run"], other = its?.["forkex.run"];
    // Its agent goes on writing into the run it was saved in, where nobody would expect the replacement.
    if (other !== run) throw new Error(`the point ${saved.point.id} is of ${other === undefined ? "no run" : `the run ${other}`}, and cannot be rolled back to in the run ${run}`);
    const others = Object.keys(disks).filter((disk) => disk !== "boot");
    if (others.length > 0) throw new Error(`the point ${saved.point.id} has other disks than its boot disk (${others.join(", ")}), and rollback cannot copy those`);
    if (on !== undefined) await this.#serving([on]);
    await this.#now();
    if (!this.#declared.has(current.id) && !(await this.#isListed(current))) throw new Error(`${current.id} is not a declared machine of the run ${run}, so nothing can replace it`);
    const [replacement] = await this.#make(saved, [name], this.#described({ labels }).labels, async () => ({ on: on ?? current.on, nets: netsOf(shape.devices) }), current.id);
    return replacement!;
  }

  report(): Promise<Report> {
    return this.#ask(this.#of("/forkex/report"));
  }
  /** The calls this machine remembered when it closed, and those undone when it took another's place. Not sure while the run is UNVERIFIED. */
  async memory(machine: OciMachine | string): Promise<Memory> {
    return memoryOf(await this.report(), typeof machine === "string" ? machine : machine.id);
  }
  /** The calls of the run that no machine still standing remembers. Not sure while the run is UNVERIFIED. */
  async undone(): Promise<Undone> {
    return undoneIn(await this.report());
  }
  /** The calls that are certainly undone, also in a run that is UNVERIFIED because a machine crashed. There may be more. */
  async undoneAtLeast(): Promise<AtLeast> {
    return atLeast(await this.report());
  }
  /** The repaired spans of the run's declared machines, with `forkex.undone` on those of undone calls. */
  traces(): Promise<OtlpTraces> {
    return this.#ask(this.#of("/forkex/traces"));
  }
  /** Sends the repaired spans to an OTLP/HTTP collector. */
  async forward(url: string, headers?: Record<string, string>): Promise<void> {
    await forward(this.#fetch, await this.traces(), url, headers);
  }
}
