// A campaign: many live runs with a fork, a rollback or a sleep at a random moment, one part at a time. It writes down what
// each run found, and scripts/recount.ts says what is right.
//   node src/live/campaign.ts --part fresh --seed TEXT --runs N --out CAMPAIGN-FOLDER
//       [--until ISO-TIME] [--together 3] [--lead MS] [--rest FOLDER]
//                                 --lead is how long before the moment it wants a point is asked for. --rest gets the recordings
//                                 that aren't kept in the campaign's folder. SIGINT or SIGTERM lets the runs under way end.
//   node src/live/campaign.ts --part ... --only NUMBER --out CAMPAIGN-FOLDER      plays one number again beside the campaign
//   node src/live/campaign.ts --part ... --finish --out CAMPAIGN-FOLDER           ends the files of a part whose command died
//   node src/live/campaign.ts --pack --rest FOLDER                                makes one archive of the rest
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { connect, type Client, type OciMachine } from "virtax";
import { clean } from "../../scripts/clean.ts";
import { judge } from "../../scripts/recount.ts";
import type { Report } from "../core/ledger.ts";
import { undoneIn } from "../core/memory.ts";
import type { Step } from "../guest/workload.ts";
import { cleanText } from "../lineage/clean-text.ts";
import { Run, VirtaxFailure, type Saved } from "../virtax.ts";
import { source as copy } from "./commit.ts";
import { arrived, ask, baseDisk, bootMachine, evidence, killService, receipts, service, sleep, text, untilPhase, type GuestState } from "./experiment.ts";
import { lengthOf, parts, places, planOf, type Check, type Line, type Part, type Place, type Plan } from "./plan.ts";

export interface Options {
  part: Part; seed: string; runs: number; together: number; out: string; only?: number;
  /** In ms. No run starts from then on, nor once `signal` is aborted. Those under way end. */
  until?: number; signal?: AbortSignal;
  /** Gets the recordings that aren't kept, as PART/NUMBER. Without it they are deleted. */
  rest?: string;
  /** How long before the moment it wants the runner asks for a point, in ms. Only written down here. */
  lead?: number;
}
export interface World {
  /** Hands each check to `check` as soon as it has it, so that none is lost when the run fails later. */
  play(plan: Plan, folder: string, check: Hand): Promise<unknown>;
  now(): number; load(): number; commit: string; virtax: string;
}
/** With `helper`, Forkex's own helper failed before this check, and what there was is judged. */
export type Hand = (one: Check, how?: { helper: "failed" }) => void;
class HelperFailed extends Error {}
/** The run can't go on as planned, and nothing failed. What there is is judged. */
export class CutShort extends Error {}

const sha256 = (what: string | Buffer): string => createHash("sha256").update(what).digest("hex");
const iso = (ms: number): string => new Date(ms).toISOString();
const saidBy = (error: unknown): string => (typeof error === "string" ? error : cleanText(error)) || "it failed and did not say why";

async function lineOf(plan: Plan, folder: string, world: World): Promise<Line> {
  const began = world.now(), checks: Check[] = [], it: { number: number; plan: Plan; helper?: "failed" } = { number: plan.number, plan };
  let isOwn = false;
  const took = (): { seconds: number; load: number } => ({ seconds: Math.round((world.now() - began) / 100) / 10, load: world.load() });
  try {
    mkdirSync(dirname(folder), { recursive: true });
    // It fails when the folder is there, so nothing that this run did not record is ever moved or removed.
    mkdirSync(folder);
    isOwn = true;
    await world.play(plan, folder, (one, how) => {
      checks.push(one);
      if (how?.helper !== undefined) it.helper = how.helper;
    });
    return { ...it, status: "played", ...took(), checks };
  } catch (error) {
    const reason = saidBy(error), judged = checks.length;
    // Git keeps no empty folder, and the recount wants to see one. The number shows a check that was lost from the line.
    if (isOwn) writeFileSync(join(folder, "void.json"), `${JSON.stringify({ reason, judged })}\n`);
    return { ...it, status: "void", reason, ...(judged > 0 ? { judged } : {}), ...took(), checks: [...checks] };
  }
}
function move(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    // It is on another disk.
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true });
  }
}
/** Packs the lines, and says how it ended. */
function end(folder: string, ending: { ended: string; by: "runs" | "time" | "asked" | "broken"; played: number }): void {
  const lines = join(folder, "runs.jsonl");
  writeFileSync(`${lines}.gz`, gzipSync(readFileSync(lines)));
  writeFileSync(join(folder, "end.json"), `${JSON.stringify(ending)}\n`);
  rmSync(lines);
}

const isThere = (folder: string): boolean => existsSync(folder) && readdirSync(folder).length > 0;

export async function campaign({ part, seed, runs, until, signal, together, out, only, rest, lead = 0 }: Options, world: World): Promise<void> {
  const isStopped = (): boolean => signal?.aborted === true || (until !== undefined && world.now() >= until);
  if (only !== undefined) {
    const folder = join(out, `again-${only}`);
    if (isStopped()) return;
    if (existsSync(folder)) throw new Error(`${folder} is there already: move it away to play number ${only} again`);
    const line = await lineOf(planOf(seed, part, only), folder, world);
    writeFileSync(join(folder, "run.json"), `${JSON.stringify(line)}\n`);
    return;
  }
  const folder = join(out, part), lines = join(folder, "runs.jsonl");
  if (existsSync(join(folder, "plan.json"))) throw new Error(`${folder} has a plan.json, so this part was begun already: give another folder`);
  if (isThere(folder)) throw new Error(`${folder} has files in it already: give another folder`);
  if (rest !== undefined && existsSync(join(rest, part))) throw new Error(`${join(rest, part)} is there already, with the recordings of another campaign`);
  mkdirSync(join(folder, "raw"), { recursive: true });
  writeFileSync(join(folder, "plan.json"), `${JSON.stringify({ seed, part, runs, until: until === undefined ? null : iso(until), lead, commit: world.commit, virtax: world.virtax, started: iso(world.now()) })}\n`, { flag: "wx" });
  writeFileSync(lines, "");

  let next = 1, written = 0;
  const waiting = new Map<number, Line>();
  const isOver = (): boolean => next > runs || isStopped();
  await Promise.all(Array.from({ length: part === "killed" ? 1 : Math.min(together, runs) }, async () => {
    while (!isOver()) {
      const number = next++, recording = join(folder, "raw", String(number)), line = await lineOf(planOf(seed, part, number), recording, world);
      const isKept = number % 50 === 0 || line.status === "void" || line.checks.some((check) => judge(check) === "wrong");
      if (!isKept && rest !== undefined) move(recording, join(rest, part, String(number)));
      else if (!isKept) rmSync(recording, { recursive: true });
      waiting.set(number, line);
      for (let its = waiting.get(written + 1); its; its = waiting.get(written + 1)) {
        appendFileSync(lines, `${JSON.stringify(its)}\n`);
        waiting.delete(++written);
      }
    }
  }));
  end(folder, { ended: iso(world.now()), by: signal?.aborted ? "asked" : next > runs ? "runs" : "time", played: written });
}

/** Ends the files of a part whose command died. The runs that were under way have no line, and their recordings stay in raw. */
export function finish(folder: string, now = Date.now()): void {
  const lines = join(folder, "runs.jsonl");
  if (existsSync(join(folder, "end.json"))) throw new Error(`${folder} has an end.json, so it ended by itself`);
  const text = readFileSync(lines, "utf8"), whole = text.slice(0, text.lastIndexOf("\n") + 1);
  if (whole !== text) writeFileSync(lines, whole);
  end(folder, { ended: iso(now), by: "broken", played: whole.split("\n").length - 1 });
}
/** Makes one archive of the rest, with archive.json beside it. */
export async function pack(rest: string): Promise<{ name: string; sha256: string }> {
  const path = resolve(rest), name = `${basename(path)}.tar.gz`, file = join(dirname(path), name), hash = createHash("sha256");
  execFileSync("tar", ["-czf", file, "-C", dirname(path), "--", basename(path)]);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  const archive = { name, sha256: hash.digest("hex") };
  writeFileSync(join(dirname(path), "archive.json"), `${JSON.stringify(archive)}\n`);
  return archive;
}

// The live world

/** What an agent told the recorder before it closed. */
interface Told { from: string; answers: string[]; steps: Step[] }
interface Machine { machine: OciMachine; address: string; from: string | null; replaces: string | null; isReplaced: boolean; /** Its kill was asked for. */ isStruck: boolean; /** And it is sure. */ isKilled: boolean; /** As it was once it had closed, if it has not gone on since. */ done?: (GuestState & { steps: Step[] }) | undefined; told?: Told }
/** What it notes of a point: the machine it was saved of, and those that came from it. */
interface Point { id: string | null; of: Machine; to: Machine[]; aimed: number; askedAt: number; tookMs: number }
/** Told this much ahead, so that a point can be asked for at the very first call and no `exec` is under way by then. */
const ahead = 1_000;
/** What a call takes beside the provider's time, in ms, as measured on a cluster of one computer. Only for aiming. */
const ownTime = 45;

/** What the machine was at after these steps, when `calls` calls are planned. */
export function placeAfter(steps: readonly Step[], calls: number): Place {
  const at = new Map<string, Place>();
  let ended = 0, last: Step["step"] | undefined;
  for (const { step, call = "" } of steps) {
    if (step === "returned") { at.delete(call); ended++; }
    else if (step === "asks" || step === "entered" || step === "read") at.set(call, ({ asks: "claim", entered: "open", read: "settle" } as const)[step]);
    if (step !== "frozen") last = step;
  }
  const now = new Set(at.values());
  return places.find((place) => now.has(place)) ?? (last === "closing" ? "closing" : ended >= calls ? "after" : "between");
}
/**
 * Where a point fell, from what the machine it was saved of and one that came from it both have in memory. The marks are
 * random, so what they share is what had happened at the moment of the point. That is as the agent's own program saw it: an
 * answer may have been on its way, or unread in the kernel. So a point near the edge of two places can be one step
 * further than this says. It never decides whether a run is right.
 */
export function placeOf(of: readonly Step[] | undefined, to: readonly Step[] | undefined, calls: number): Place | null {
  if (!of || !to) return null;
  let shared = 0;
  while (shared < of.length && of[shared]!.mark === to[shared]?.mark) shared++;
  return placeAfter(of.slice(0, shared), calls);
}
/** The same from one machine's memory: it stood still before each entry that says so. Good for a sleep, where there is no other machine. */
export function placeAtFreeze(steps: readonly Step[] | undefined, calls: number): Place | null {
  const at = steps?.findLastIndex(({ step }) => step === "frozen") ?? -1;
  return at < 0 ? null : placeAfter(steps!.slice(0, at), calls);
}
/** The ids of the call spans as the machines sent them, each once. */
function spansIn(deliveries: unknown): number {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    const { spanId, name } = value as { spanId?: unknown; name?: unknown };
    if (typeof spanId === "string" && name === "chat") found.add(spanId);
    for (const one of Object.values(value)) walk(one);
  };
  walk(deliveries);
  return found.size;
}

/**
 * Until when a run may take, in ms from its first call: what its machines have to do one after the other, and 60 s. A machine that
 * isn't done by then is judged as it is.
 */
export function mostOf({ action, point, fault }: Plan, length: number): number {
  const at = fault?.at ?? 0, spare = 60_000;
  // Every stretch between two points is played twice, and each of the 25 machines has to be made.
  if (action === "many") return 2 * length + (point as number[]).length * 10_000 + spare;
  const [first, second = 1] = typeof point === "number" ? [point] : point as [number, number], left = (1 - first) * length;
  if (action === "once") return length + left + at + spare;
  if (action === "twice") return length + left + (1 - second) * left + at + spare;
  return length + at + spare;
}
/** Throws when the time of the run is over. It is asked before each step that takes a plan further. */
export function inTime(deadline: number, now = Date.now()): void {
  if (now >= deadline) throw new CutShort("the time of the run was over");
}
/** One rollback after another, as many as there are. A machine is replaced only once it has closed, and nothing is begun after the time of the run. */
export async function rollBackEach<One, Kept>(source: One, times: number, { onward, point, close, replace }: {
  onward: () => void; point: (current: One, nth: number) => Promise<Kept>; /** Answers whether it has closed. */ close: (current: One) => Promise<boolean>; replace: (current: One, kept: Kept, nth: number) => Promise<One>;
}): Promise<One> {
  let current = source;
  for (let nth = 0; nth < times; nth++) {
    onward();
    const kept = await point(current, nth);
    onward();
    const isClosed = await close(current);
    onward();
    if (!isClosed) throw new CutShort("the machine has not closed, so nothing takes its place");
    current = await replace(current, kept, nth);
  }
  return current;
}
/** The kills of a run. Only one that is confirmed was played. */
export class Kills {
  readonly #refused: string[] = [];
  async kill(one: { isStruck: boolean; isKilled: boolean }, stop: () => Promise<unknown>): Promise<void> {
    one.isStruck = true;
    try {
      await stop();
      one.isKilled = true;
    } catch (error) { this.#refused.push(cleanText(error)); }
  }
  /** Asked after the comparison, so that a void run keeps it. */
  confirm(): void {
    if (this.#refused.length > 0) throw new Error(`the kill was not confirmed, so this is not the run that was planned: ${this.#refused.join("; ")}`);
  }
}
/** Lets a machine go on. Its last close says nothing any more. */
export async function resume(one: { done?: unknown }, go: () => Promise<unknown>): Promise<void> {
  one.done = undefined;
  await go();
}
/** Looks until the machine has closed, has failed or need not be waited for, and answers whether it has closed. */
export async function untilClosed<State extends { phase: string }>(one: { done?: State | undefined }, look: () => Promise<State | undefined>, isOver: () => boolean, pause = 200): Promise<boolean> {
  for (; !isOver(); await sleep(pause)) {
    const state = await look();
    if (state?.phase === "done") one.done = state;
    if (state?.phase === "done" || state?.phase === "failed") break;
  }
  return one.done !== undefined;
}
/**
 * Until every machine stands still for certain, by what the cluster says, or has closed: only then can nobody add a receipt. One that
 * doesn't stop is asked again. With `sparesClosed` a closed one is left running.
 */
export async function standStill<One extends { id: string; phase: string }>({ list, stop, isClosed, sparesClosed = false, pause = 1_000 }: {
  list: () => Promise<readonly One[]>; stop: (one: One) => Promise<unknown>; isClosed: (one: One) => boolean; sparesClosed?: boolean; pause?: number;
}): Promise<void> {
  let why = "";
  for (let attempt = 1; ; attempt++) {
    let moving: readonly One[] | undefined;
    try {
      moving = (await list()).filter((one) => one.phase !== "stopped" && one.phase !== "hibernated" && !(sparesClosed && isClosed(one)));
      if (moving.length === 0) return;
    } catch (error) { why = cleanText(error); }
    if (attempt > 3) {
      if (moving?.every(isClosed)) return;
      throw new Error(`nothing was compared, for it is not sure that every machine has stopped${why === "" ? "" : `: ${why}`}`);
    }
    for (const stopped of await Promise.allSettled((moving ?? []).map(stop))) if (stopped.status === "rejected") why = cleanText(stopped.reason);
    await sleep(moving === undefined || why !== "" ? pause : 0);
  }
}
/** Hands over a check at once, and counts its spans afterwards. What the traces can't tell must not take the comparison away. */
export async function handOver(check: Hand, one: Check, how: { helper: "failed" } | undefined, spans: () => Promise<number>): Promise<string | undefined> {
  check(one, how);
  try {
    one.simple.spans = await spans();
    return undefined;
  } catch (error) {
    return cleanText(error);
  }
}

interface Provider { client: Client; run: string; machine: OciMachine; network: Awaited<ReturnType<Client["network"]["create"]>>; ip: string; uses: number; users: number }

export class Live implements World {
  readonly commit = copy().commit ?? "none, for the source was changed";
  readonly virtax = process.env["VIRTAX_VERSION"] ?? "0.1.26";
  readonly now = Date.now;
  readonly load = (): number => Math.round(loadavg()[0]! * 100) / 100;
  #provider: Promise<Provider> | undefined;
  readonly #old = new Set<Provider>();
  /** Runs whose things could not all be removed. They are tried again. */
  readonly #left = new Set<string>();
  #failures = 0;
  readonly #lead: number;
  readonly #perProvider: number;
  constructor(lead: number, perProvider = 200) { [this.#lead, this.#perProvider] = [lead, perProvider]; }

  async #newProvider(): Promise<Provider> {
    const client = await connect(), run = `random-provider-${randomUUID().slice(0, 6)}`, labels = { "forkex.run": run };
    try {
      const network = await client.network.create({ name: run, labels });
      const machine = await bootMachine(client, { name: run, labels, network, files: { "/app/main.mjs": readFileSync("dist/recorder.mjs", "utf8") } });
      return { client, run, machine, network, ip: (await client.machine.net(machine, "eth0")).ip, uses: 0, users: 0 };
    } catch (error) {
      await this.#clean(client, run);
      await client.close();
      throw error;
    }
  }
  async #take(): Promise<Provider> {
    const making = (this.#provider ??= this.#newProvider());
    try {
      const provider = await making;
      provider.users++;
      if (++provider.uses >= this.#perProvider) this.#retire(provider);
      return provider;
    } catch (error) {
      if (this.#provider === making) this.#provider = undefined;
      throw error;
    }
  }
  #retire(provider: Provider): void {
    if (this.#old.has(provider)) return;
    this.#old.add(provider);
    this.#provider = undefined;
  }
  async #leave(provider: Provider): Promise<void> {
    provider.users--;
    if (provider.users > 0 || !this.#old.delete(provider)) return;
    await this.#clean(provider.client, provider.run);
    for (const run of [...this.#left]) await this.#clean(provider.client, run);
    await provider.client.close();
  }
  async #clean(client: Client, run: string): Promise<void> {
    const stays = await clean(client, run).then(({ stays }) => stays, (error: unknown) => [cleanText(error)]);
    if (stays.length === 0) this.#left.delete(run);
    else this.#left.add(run);
    for (const what of stays) console.error(`${run}: stays: ${what}`);
  }
  async close(): Promise<void> {
    const provider = await this.#provider?.catch(() => undefined);
    if (!provider) return;
    this.#retire(provider);
    provider.users++;
    await this.#leave(provider);
  }

  play = async (plan: Plan, folder: string, check: Hand): Promise<void> => {
    // When nothing works, the numbers must not all be used up in a minute.
    if (this.#failures >= 3) await sleep(Math.min(this.#failures * 10_000, 300_000));
    let provider: Provider | undefined;
    try {
      // Virtax's worker wants 20 GiB free beside its pool.
      const { bavail, bsize } = statfsSync("/"), free = Math.floor(bavail * bsize / 2 ** 30);
      if (free < 22) throw new Error(`only ${free} GiB are free on /`);
      provider = await this.#take();
      await this.#play(plan, folder, provider, check);
      this.#failures = 0;
    } catch (error) {
      this.#failures++;
      // It may be the provider that failed.
      if (provider && this.#failures > 1) this.#retire(provider);
      throw error;
    } finally {
      if (provider) await this.#leave(provider).catch((error: unknown) => console.error(cleanText(error)));
    }
  };

  async #play(plan: Plan, folder: string, provider: Provider, check: Hand): Promise<void> {
    const client = await connect(), run = `random-${plan.part}-${plan.number}-${randomUUID().slice(0, 6)}`, over = new AbortController();
    const played = new Played({ client, run, plan, folder, provider, check, over: over.signal, lead: this.#lead });
    // Far more than a run needs. A machine that never closes is judged before this, so only Virtax or the runner can reach it.
    const most = plan.part === "long" ? 3_600_000 : 300_000;
    const limit = setTimeout(() => over.abort(new Error(`the run took more than ${most / 60_000} minutes`)), most);
    const late = new Promise<never>((_, reject) => over.signal.addEventListener("abort", () => reject(over.signal.reason as Error)));
    late.catch(() => {});
    const playing = played.play();
    try {
      await Promise.race([playing, late]);
    } catch (error) {
      played.failure = cleanText(error);
      over.abort(error);
      // Whatever it still waits for has a limit of its own, and what is made meanwhile has to be removed too.
      await Promise.race([playing.catch(() => {}), sleep(70_000)]);
      played.isShut = true;
      throw error;
    } finally {
      clearTimeout(limit);
      played.write("manifest.json", played.manifest());
      await this.#clean(client, run);
      await client.close();
    }
  }
}

interface Setting { client: Client; run: string; plan: Plan; folder: string; provider: Provider; check: Hand; over: AbortSignal; lead: number }
/** One run under way. */
class Played {
  failure: string | undefined;
  /** Its line is being written, so a comparison would come too late. */
  isShut = false;
  readonly #it: Setting;
  readonly #tracked: Run;
  readonly #machines: Machine[] = [];
  readonly #points: Point[] = [];
  readonly #began = Date.now();
  readonly #length: number;
  /** Lines of the provider's memory.jsonl that were read. */
  #read = 0;
  /** One for the whole run, from when its first call is to start. */
  #deadline = Infinity;
  #helper: string | undefined;
  #cutShort: string | undefined;
  readonly #kills = new Kills();
  /** The checks that a long life has had. */
  #checked = 0;
  /** What could not be collected beside the comparison. */
  readonly #missing: string[] = [];

  constructor(it: Setting) {
    this.#it = it;
    this.#tracked = new Run(it.client, { run: it.run, service });
    this.#length = lengthOf(it.plan.calls.map((call) => ({ ...call, takes: call.takes + ownTime })));
  }
  write(file: string, value: unknown): string {
    const text = `${JSON.stringify(value, null, 1)}\n`;
    writeFileSync(join(this.#it.folder, file), text);
    return text;
  }
  manifest(): unknown {
    const { run, plan } = this.#it, idOf = ({ machine }: Machine): string => machine.id;
    return {
      run, kind: "live", agent: "forkex", plan, startedAt: iso(this.#began), commit: copy().commit, virtax: process.env["VIRTAX_VERSION"] ?? "0.1.26", node: process.version,
      points: this.#points.map((point) => ({ ...point, of: idOf(point.of), to: point.to.map(idOf), fell: this.#placeOf(point), byItself: placeAtFreeze(this.#stepsOf(point.to[0]), plan.calls.length) })),
      machines: this.#machines.map((one) => ({ id: idOf(one), from: one.from, replaces: one.replaces, struck: one.isStruck, killed: one.isKilled, done: one.done, told: one.told })),
      outcome: this.failure === undefined ? "completed" : "failed", failure: this.failure, helper: this.#helper, cutShort: this.#cutShort, missing: this.#missing, elapsedMs: Date.now() - this.#began,
    };
  }

  #go(): void { this.#it.over.throwIfAborted(); }
  #onward(): void {
    this.#go();
    inTime(this.#deadline);
  }
  #soon(): { wait: true; signal: AbortSignal } { return { wait: true, signal: AbortSignal.timeout(60_000) }; }
  async #enter(machine: OciMachine, from: string | null, replaced?: Machine): Promise<Machine> {
    const { client } = this.#it, one: Machine = { machine, address: "", from, replaces: replaced?.machine.id ?? null, isReplaced: false, isStruck: false, isKilled: false };
    if (replaced) replaced.isReplaced = true;
    this.#machines.push(one);
    await client.machine.until(machine, "running", { signal: AbortSignal.timeout(60_000) });
    one.address = (await client.machine.net(machine, "eth0")).ip;
    return one;
  }
  /** What Forkex's helper does. Virtax's failures make a run void, and the helper's own don't. */
  async #help<Given>(work: Promise<Given>): Promise<Given> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof VirtaxFailure) throw error;
      throw new HelperFailed(cleanText(error));
    }
  }

  async #boot(): Promise<Machine> {
    const { client, run, plan, provider } = this.#it, holds = [...(plan.action === "many" ? plan.point as number[] : []), ...(plan.close === "told" ? [plan.calls.length] : [])];
    const machine = await bootMachine(client, { name: `${run}-source`, labels: this.#tracked.labels, network: provider.network, files: {
      "/app/main.mjs": readFileSync("dist/guest.mjs", "utf8"),
      "/app/config.json": JSON.stringify({ run, agent: "forkex", checkpoint: "between", flush: false, provider: `http://${provider.ip}:9101/`, forkex: service, schedule: plan.calls, holds, bad: plan.bad ?? undefined }),
    } });
    const source = await this.#enter(machine, null);
    await untilPhase(client, machine, "ready");
    return source;
  }
  /** Begins the calls, and answers when the first of them starts, by this computer's clock. No other `exec` goes into the machine before its point. */
  async #start({ machine }: Machine): Promise<number> {
    this.#go();
    const before = Date.now(), { wall } = await ask(this.#it.client, machine, "POST", `/play?in=${ahead}`) as unknown as { wall: number }, now = Date.now();
    // The clocks are those of one computer. If they are not together, the answer has only just come.
    const start = (wall >= before && wall <= now ? wall : now) + ahead;
    this.#deadline = start + mostOf(this.#it.plan, this.#length);
    return start;
  }
  /** Tells a machine to go on or to close. One that is killed meanwhile need not hear it. */
  async #tell(one: Machine, what: "go" | "close"): Promise<void> {
    if (what === "close" && this.#it.plan.close === "itself") return;
    await ask(this.#it.client, one.machine, "POST", `/${what}`).catch((error: unknown) => { if (!one.isStruck) throw error; });
  }
  /** Until the machine has closed, or was killed, or the time of the run is over. Then it is judged as it is. */
  async #finish(one: Machine, isWinding = false): Promise<boolean> {
    return untilClosed(one, async () => {
      this.#go();
      const state = await ask(this.#it.client, one.machine).catch(() => undefined) as Machine["done"];
      // It waits at a point that will not be saved any more.
      if (isWinding && state?.phase === "held") await this.#tell(one, "close").catch(() => {});
      return state;
    }, () => Date.now() >= this.#deadline || one.isKilled);
  }
  async #kill(one: Machine, after: number): Promise<void> {
    await sleep(after);
    this.#go();
    await this.#kills.kill(one, () => this.#stop(one));
  }
  #stop({ machine }: Pick<Machine, "machine">): Promise<void> { return arrived("the stop", this.#it.client.machine.stop(machine, { force: true, wait: true, signal: AbortSignal.timeout(20_000) })); }

  /**
   * Asks for a point so that the machine stands still at this moment, by this computer's clock. It is only aimed at: Virtax takes
   * now more and now less time, and what counts is where the point then fell.
   */
  async #aim<Given>(of: Machine, aimed: number, at: number, save: () => Promise<{ id: string | null; given: Given }>): Promise<{ point: Point; given: Given }> {
    await sleep(Math.max(0, at - this.#it.lead - Date.now()));
    this.#onward();
    const askedAt = Date.now(), { id, given } = await save(), point: Point = { id, of, to: [], aimed, askedAt, tookMs: Date.now() - askedAt };
    this.#points.push(point);
    return { point, given };
  }
  async #fork(of: Machine, copies: number, name: string, aimed: number, at: number): Promise<Machine[]> {
    const { point, given } = await this.#aim(of, aimed, at, async () => {
      const { point: { id }, machines } = await this.#help(this.#tracked.fork(of.machine, copies, { name: `${this.#it.run}-${name}` }));
      return { id, given: machines };
    });
    // All are waited for, so that each can be removed.
    for (const made of await Promise.allSettled(given.map((machine) => this.#enter(machine, of.machine.id)))) {
      if (made.status === "rejected") throw made.reason;
      point.to.push(made.value);
    }
    return point.to;
  }
  async #point(of: Machine, aimed: number, at: number): Promise<{ point: Point; saved: Saved }> {
    const { point, given } = await this.#aim(of, aimed, at, async () => {
      const saved = await this.#help(this.#tracked.point(of.machine));
      return { id: saved.point.id, given: saved };
    });
    return { point, saved: given };
  }
  async #rollback(current: Machine, { point, saved }: { point: Point; saved: Saved }, name: string): Promise<Machine> {
    this.#onward();
    const replacement = await this.#enter(await this.#help(this.#tracked.rollback(current.machine, saved, { name: `${this.#it.run}-${name}` })), saved.point.of, current);
    point.to.push(replacement);
    return replacement;
  }

  async play(): Promise<void> {
    const { action, point } = this.#it.plan, source = await this.#boot();
    try {
      await this.#help(this.#tracked.expect(source.machine));
      await (action === "many" ? this.#playMany(source) : this.#playOnce(source));
    } catch (error) {
      if (error instanceof HelperFailed) this.#helper = error.message;
      else if (error instanceof CutShort) this.#cutShort = error.message;
      else throw error;
      if (this.#deadline === Infinity) await this.#start(source);
      // What there is goes on to its end, and is judged.
      const standing = this.#machines.filter(({ isKilled, isReplaced }) => !isKilled && !isReplaced);
      await Promise.all(standing.map(async (one) => { await this.#tell(one, "close").catch(() => {}); await this.#finish(one, true); }));
      if (action === "many") {
        const checked = this.#checked + 1;
        await this.#check(this.#machines.at(-1)!, 1, checked);
        throw new Error(`${error instanceof HelperFailed ? "Forkex's helper failed" : "it was cut short"} before check ${checked} was over: ${error.message}`);
      }
    }
    if (action !== "many") await this.#check(this.#machines.at(-1)!, typeof point === "number" ? 1 : point.length);
    this.#kills.confirm();
  }

  async #playOnce(source: Machine): Promise<void> {
    const { action, copies, point, fault } = this.#it.plan, length = this.#length, [first, second = 0] = typeof point === "number" ? [point] : point as [number, number];
    /** From when all machines run. Every one of these is waited for, even after one fails: what is still under way would get in the way of the cleanup. */
    const release = async (all: readonly Machine[], more: readonly Promise<unknown>[] = []): Promise<void> => {
      const struck = fault?.what === "copy" ? all.at(-1) : fault?.what === "source" ? source : undefined, work = [...more];
      if (struck) work.push(this.#kill(struck, fault!.at));
      if (fault?.what === "service") work.push(sleep(fault.at).then(killService));
      for (const one of all) work.push(this.#tell(one, "close").then(() => this.#finish(one)));
      for (const result of await Promise.allSettled(work)) if (result.status === "rejected") throw result.reason;
    };
    const start = await this.#start(source);
    if (action === "fork") return release([source, ...await this.#fork(source, copies, "copy", first, start + first * length)]);
    if (action === "nested") {
      const [child] = await this.#fork(source, 1, "copy", first, start + first * length);
      const [grandchild] = await this.#fork(child!, 1, "copy-of-copy", second, Date.now() + second * (1 - first) * length);
      return release([source, child!, grandchild!]);
    }
    if (action === "sleep") {
      const { point } = await this.#aim(source, first, start + first * length, async () => {
        await arrived("the hibernation", this.#it.client.machine.hibernate(source.machine, this.#soon()));
        return { id: null, given: undefined };
      });
      point.to.push(source);
      await arrived("the wake", this.#it.client.machine.wake(source.machine, this.#soon()));
      return release([source]);
    }

    let at = start + first * length;
    const stopping: Promise<unknown>[] = [], shares = action === "twice" ? [first, second] : [first];
    const last = await rollBackEach(source, shares.length, {
      onward: () => this.#onward(),
      point: (current, nth) => this.#point(current, shares[nth]!, at),
      // It goes on to its end and closes. Only then is it replaced.
      close: async (current) => { await this.#tell(current, "close"); return this.#finish(current); },
      replace: async (current, saved, nth) => {
        const replacement = await this.#rollback(current, saved, `back-${nth + 1}`);
        at = Date.now() + second * (1 - first) * length;
        // If it doesn't stop, it is asked again before anything is compared.
        stopping.push(this.#stop(current).catch(() => {}));
        return replacement;
      },
    });
    return release([last], stopping);
  }

  /**
   * A long life. Each machine works on from the point it came out of to the next one, a point is saved there, and it closes and
   * is compared. Then it works on to the point after that, closes, and is replaced from the one before.
   */
  async #playMany(source: Machine): Promise<void> {
    const { client, plan } = this.#it, held = (one: Machine): Promise<GuestState> => untilPhase(client, one.machine, "held");
    const on = async (one: Machine): Promise<void> => { await resume(one, () => this.#tell(one, "go")); await held(one); };
    const close = async (one: Machine): Promise<void> => {
      await this.#tell(one, "close");
      if (!(await this.#finish(one))) throw new CutShort(`${one.machine.id} has not closed`);
    };
    await this.#start(source);
    await held(source);
    const points = plan.point as number[];
    let current = source, saved = await this.#point(current, points[0]!, 0);
    for (const nth of points.keys()) {
      this.#go();
      await on(current);
      await close(current);
      const before = current, old = saved;
      current = await this.#rollback(before, old, `back-${nth + 1}`);
      await this.#stop(before);
      await on(current);
      if (nth + 1 < points.length) saved = await this.#point(current, points[nth + 1]!, 0);
      await close(current);
      await this.#check(current, 1, nth + 1);
      // 25 points with the memory of a machine each would fill the pool.
      await client.machine.remove(before.machine, { disks: "boot" });
      await client.point.remove(old.saved.point);
    }
  }

  #stepsOf(one: Machine | undefined): Step[] | undefined { return one?.done?.steps ?? one?.told?.steps; }
  #placeOf({ of, to }: Point): Place | null {
    const calls = this.#it.plan.calls.length, known = to.find((one) => this.#stepsOf(one));
    if (!known) return null;
    // Nothing but its own clock tells when a machine slept.
    return known === of || !this.#stepsOf(of) ? placeAtFreeze(this.#stepsOf(known), calls) : placeOf(this.#stepsOf(of), this.#stepsOf(known), calls);
  }
  /** The lines of one of the provider's files that are of this run. */
  async #served(file: string): Promise<string> {
    // A run without a line in it lets grep end with 1, and a file that nobody wrote yet with 2.
    const { code, output, errors } = await this.#it.client.machine.exec(this.#it.provider.machine, ["sh", "-c", `touch ${file} && grep -F '"run":"${this.#it.run}"' ${file}`], { timeout: 20 });
    if (code !== 0 && !(code === 1 && text(errors) === "")) throw new Error(`reading ${file}: ${text(errors).slice(0, 400)}`);
    return text(output);
  }

  /** Tried three times: without the receipts there is nothing to compare with. */
  async #receipts(): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.#served(receipts); } catch (error) { if (attempt === 3) throw error; }
      await sleep(1_000);
    }
  }
  async #check(last: Machine, points: number, nth?: number): Promise<void> {
    this.#go();
    const { run, folder, check } = this.#it, end = nth === undefined ? "" : `-${nth}`;
    // Forkex's answer is on disk before the receipts are read, and no machine works any more when they are. The cluster also lists one that only the helper knew.
    const report: Report = await this.#tracked.report(), reported = this.write(`report${end}.json`, report);
    const { client } = this.#it, closed = new Set(this.#machines.filter(({ done }) => done).map(({ machine }) => machine.id));
    await standStill({ list: () => client.machine.list({ labels: this.#tracked.labels }), stop: (machine) => this.#stop({ machine: machine as OciMachine }), isClosed: ({ id }) => closed.has(id), sparesClosed: nth !== undefined });
    const served = await this.#receipts();
    // From here on nothing may take the comparison away. What isn't there is null in it.
    try { await this.#readMemory(); } catch (error) { this.#missing.push(`what the machines remember: ${cleanText(error)}`); }

    const short = (id: string): string => sha256(id).slice(0, 12), orNull = ({ response }: { response: string | null }): string | null => (response === null ? null : short(response)), undone = undoneIn(report);
    // After the check of a long life the last point is one that nothing came from yet.
    const fell = this.#points.filter(({ to }) => to.length > 0).slice(-points).map((point) => this.#placeOf(point));
    if (this.isShut) throw new Error("the comparison came after the run was over");
    // At once with the comparison, so that receipts beside a report always mean that there was one.
    writeFileSync(join(folder, `receipts${end}.jsonl`), served);
    if (nth !== undefined) this.#checked = nth;
    const missing = await handOver(check, {
      where: [...fell, ...Array.from({ length: points - fell.length }, () => null)],
      verdict: report.verdict, count: report.count, kinds: [...new Set(report.problems.map(({ kind }) => kind))].sort(),
      ledger: report.operations.map(orNull), receipts: served.split("\n").filter(Boolean).map((line) => short((JSON.parse(line) as { id: string }).id)), undone: undone.sure ? undone.undone.map(orNull) : null,
      machines: this.#machines.map(({ machine: { id }, isReplaced, told }) => ({ id, standing: !isReplaced, remembers: told ? told.answers.map(short) : null })),
      simple: { last: last.told?.answers.length ?? null, spans: null }, sha256: { report: sha256(reported), receipts: sha256(served) },
    }, this.#helper === undefined ? undefined : { helper: "failed" }, async () => {
      const deliveries = await evidence(`/forkex/deliveries?run=${run}${this.#machines.map(({ machine }) => `&machine=${machine.id}`).join("")}`);
      this.write("deliveries.json", deliveries);
      this.write("traces.json", await evidence(`/forkex/traces?run=${run}`));
      return spansIn(deliveries);
    });
    if (missing !== undefined) this.#missing.push(`the traces: ${missing}`);
  }
  async #readMemory(): Promise<void> {
    const memory = await this.#served("/data/memory.jsonl"), told = memory.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Told);
    writeFileSync(join(this.#it.folder, "memory.jsonl"), memory);
    // Read after each close of a long life, for a later machine can have the address of one that was removed.
    for (const one of told.slice(this.#read)) {
      const its = this.#machines.findLast(({ address }) => one.from.replace(/^::ffff:/, "") === address);
      if (its) its.told = one;
    }
    this.#read = told.length;
  }
}

async function command(): Promise<void> {
  const { values } = parseArgs({ options: {
    part: { type: "string" }, seed: { type: "string" }, runs: { type: "string" }, until: { type: "string" }, together: { type: "string", default: "3" }, lead: { type: "string", default: "30" },
    out: { type: "string" }, rest: { type: "string" }, only: { type: "string" }, finish: { type: "boolean", default: false }, pack: { type: "boolean", default: false },
  } });
  const whole = (flag: string, given: string | undefined, least = 1): number => {
    if (given === undefined || !/^\d+$/.test(given) || Number(given) < least) throw new Error(`--${flag} takes a whole number, ${least} or more`);
    return Number(given);
  };
  if (values.pack) {
    if (values.rest === undefined) throw new Error("--pack takes --rest with the folder to pack");
    return console.log(JSON.stringify(await pack(values.rest)));
  }
  const part = parts.find((one) => one === values.part);
  if (part === undefined) throw new Error(`--part takes one of: ${parts.join(", ")}`);
  if (values.out === undefined) throw new Error("--out takes the campaign's folder");
  if (values.finish) return finish(join(values.out, part));
  if (part !== "fresh") throw new Error(`the part ${part} is not ready to be played yet: only fresh is`);
  const until = values.until === undefined ? undefined : Date.parse(values.until), only = values.only === undefined ? undefined : whole("only", values.only), lead = whole("lead", values.lead, 0);
  if (Number.isNaN(until)) throw new Error("--until takes a time such as 2027-01-01T13:30:00Z");
  const begun = join(values.out, part, "plan.json");
  const seed = values.seed ?? (only !== undefined && existsSync(begun) ? (JSON.parse(readFileSync(begun, "utf8")) as { seed: string }).seed : undefined);
  if (!seed) throw new Error("--seed takes a text");
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { if (!stop.signal.aborted) console.error("no other run starts, and those under way end"); stop.abort(); });
  // Something that fails where nobody waits for it must not end a night.
  process.on("unhandledRejection", (error) => console.error(`nobody waited for this: ${cleanText(error)}`));

  const { why } = copy();
  console.error(`building the programs that the machines will run${why === undefined ? "" : `. The recordings will name no commit: ${why}`}`);
  execFileSync("npm", ["run", "-s", "build"], { cwd: new URL("../..", import.meta.url), stdio: "inherit" });
  const live = new Live(lead), client = await connect();
  await baseDisk(client).finally(() => client.close());
  const play: World["play"] = async (plan, folder, check) => {
    const began = Date.now(), found: string[] = [];
    const say = (failure = ""): void => console.error(`${iso(Date.now())} ${plan.part} ${plan.number} ${plan.action}: ${[...found, failure].filter(Boolean).join("; ")}, ${((Date.now() - began) / 1_000).toFixed(1)} s, load ${live.load()}`);
    try {
      await live.play(plan, folder, (one, how) => {
        check(one, how);
        found.push(`${how?.helper === undefined ? "" : "HELPER FAILED, "}${judge(one) === "wrong" ? "WRONG " : ""}${one.verdict} at ${one.where.join(" and ")}${one.kinds.length > 0 ? ` (${one.kinds.join(", ")})` : ""}`);
      });
      say();
    } catch (error) {
      say(`VOID: ${saidBy(error)}`);
      throw error;
    }
  };
  try {
    await campaign({
      part, seed, runs: only ?? whole("runs", values.runs), together: whole("together", values.together), out: values.out, lead, signal: stop.signal,
      ...(until === undefined ? {} : { until }), ...(only === undefined ? {} : { only }), ...(values.rest === undefined ? {} : { rest: values.rest }),
    }, { play, now: live.now, load: live.load, commit: live.commit, virtax: live.virtax });
  } finally {
    await live.close();
  }
}
if (import.meta.main) {
  await command().catch((error: unknown) => { console.error(`FAILED ${cleanText(error)}`); process.exitCode = 1; });
  // A connection that is still open must not keep it here.
  process.exit();
}
