// The orchestrator's side: forks machines through Virtax, and tells ForkTallie which came from which.
import { randomUUID } from "node:crypto";
import type { Client as VirtaxClient, Disk, OciMachine, OciPoint } from "virtax";
import { ask, forward } from "./ask.ts";
import type { Expected, Forking, Report } from "./core/ledger.ts";
import type { OtlpTraces } from "./core/otlp.ts";

export interface RunOptions { run: string; /** ForkTallie's host service, as this worker reaches it. */ service?: string; fetch?: typeof fetch }
export interface ForkOptions { name?: string; labels?: Record<string, string> }

export class Run {
  /** Give these to every machine of the run. One that has them may write into this run only. */
  readonly labels: { "forktallie.run": string };
  readonly #client: Pick<VirtaxClient, "machine" | "image" | "point" | "disk">;
  readonly #service: string;
  readonly #fetch: typeof fetch;
  readonly #declared = new Set<string>();

  constructor(client: Pick<VirtaxClient, "machine" | "image" | "point" | "disk">, { run, service = "http://10.64.255.201:4318", fetch: send = fetch }: RunOptions) {
    this.labels = { "forktallie.run": run };
    this.#client = client;
    this.#service = service.replace(/\/+$/, "");
    this.#fetch = send;
  }

  async #ask<Answer>(route: string, init?: RequestInit, attempts?: number): Promise<Answer> {
    const answer = await ask(this.#fetch, this.#service + route, init, attempts);
    try {
      return JSON.parse(answer) as Answer;
    } catch (error) {
      throw new Error(`${this.#service}${route} did not answer in JSON: ${answer.slice(0, 400)}`, { cause: error });
    }
  }
  #of(route: string): string {
    return `${route}?run=${encodeURIComponent(this.labels["forktallie.run"])}`;
  }
  /** The service's own clock, which the ledger goes by. */
  async #now(): Promise<number> {
    const { now } = await this.#ask<{ now?: unknown }>("/healthz");
    if (typeof now !== "number") throw new Error(`${this.#service}/healthz does not say what time it is`);
    return now;
  }
  /** Tried three times. The service takes the same announcement or declaration twice, so a lost reply need not cost the forks. */
  #tell(route: string, body: unknown): Promise<unknown> {
    return this.#ask(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, 3);
  }
  /** Goes on only with the service's own word, which is the announced id. Whatever else answers 200 may have kept nothing. */
  async #announce(forking: Forking): Promise<void> {
    const route = this.#of("/forktallie/forking"), answer = await this.#tell(route, forking);
    const { forking: id, error } = (answer ?? {}) as { forking?: unknown; error?: unknown };
    if (id !== forking.id || (error ?? null) !== null) throw new Error(`${this.#service}${route} did not confirm the fork ${forking.id}: ${JSON.stringify(answer).slice(0, 400)}`);
  }
  async #declare(machines: Expected[], forking?: string): Promise<void> {
    await this.#tell(this.#of("/forktallie/expect") + (forking === undefined ? "" : `&forking=${encodeURIComponent(forking)}`), machines);
    for (const { machine } of machines) this.#declared.add(machine);
  }

  /** Declares a machine that was not forked from another one of the run. */
  expect(machine: OciMachine): Promise<void> {
    return this.#declare([{ machine: machine.id, from: null }]);
  }

  /**
   * Captures `source`, announces the fork, makes `count` machines from the point, and declares them. They may still be
   * starting when this answers. When anything fails, what was made is removed again and the first failure is thrown.
   * Three things can stay after a failure: a data disk that Virtax itself copied for a fork, and a point or a copy of the
   * boot disk that Virtax began to make and that never got ready. The last two carry the run's label.
   * After a failure that follows the announcement, the run stays UNVERIFIED for good, whatever was removed: a fork may
   * have worked before it was removed, and nobody can say what it did. That holds also when the service kept the
   * announcement and all its replies were lost. No machine was made then, so it is a false alarm, and an accepted one.
   * One case differs: the service kept the forks' declaration and only its replies were lost. The run then expects forks
   * that are gone, and stays UNVERIFIED unless each of them had said it was done, with all its work counted.
   */
  async fork(source: OciMachine, count: number, { name, labels }: ForkOptions = {}): Promise<{ point: OciPoint; machines: OciMachine[] }> {
    if (!Number.isInteger(count) || count < 1) throw new Error("count must be a whole number of at least 1");
    const { machine, image, point: points, disk: disks } = this.#client;
    const described = { labels: { ...labels, ...this.labels } };
    // Before the capture, so that a service out of reach costs no point.
    await this.#now();
    if (!this.#declared.has(source.id)) await this.expect(source);
    const point = await machine.capture(source, { ...described, ...(name ? { name } : {}) }, { wait: true });
    const copies: Disk[] = [], making: Promise<OciMachine>[] = [];
    try {
      // Read first, because an announcement that has to be repeated takes time.
      const at = await this.#now();
      const forking: Forking = { id: randomUUID(), source: point.of, count };
      await this.#announce(forking);
      const { on, devices } = await machine.get(source);
      // All that decides what a fork may reach is its source's. An address belongs to one machine.
      const nets = devices.flatMap((device) => (device.kind === "net" ? [{ kind: device.kind, name: device.name, network: device.network, egress: device.egress, names: device.names }] : []));
      for (let n = 1; n <= count; n++) {
        making.push((async () => {
          const disk = await disks.copy(point.disks["boot"]!, described, { wait: true });
          copies.push(disk);
          return machine.create({ ...described, ...(name ? { name: `${name}-${n}` } : {}), on, devices: nets, from: await image.point(point, { disk }) });
        })());
      }
      const machines = await Promise.all(making);
      await this.#declare(machines.map(({ id }) => ({ machine: id, from: point.of, at })), forking.id);
      return { point, machines };
    } catch (error) {
      // Every creation is waited for: a machine made later would miss this.
      const made = (await Promise.allSettled(making)).flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      await Promise.allSettled(made.map(async (fork) => {
        await machine.stop(fork, { force: true, wait: true });
        await machine.remove(fork);
      }));
      await Promise.allSettled(copies.map(async (disk) => disks.remove(disk)));
      await Promise.allSettled([points.remove(point)]);
      throw error;
    }
  }

  report(): Promise<Report> {
    return this.#ask(this.#of("/forktallie/report"));
  }
  /** The repaired spans of the run's declared machines. */
  traces(): Promise<OtlpTraces> {
    return this.#ask(this.#of("/forktallie/traces"));
  }
  /** Sends the repaired spans to an OTLP/HTTP collector. */
  async forward(url: string, headers?: Record<string, string>): Promise<void> {
    await forward(this.#fetch, await this.traces(), url, headers);
  }
}
