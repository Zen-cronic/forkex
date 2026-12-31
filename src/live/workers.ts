// One run over several workers: copies on other workers, a move in the middle of a call, or a worker that loses its power.
// It plays and records. Whether the recording is right, `src/verify.ts` says from the files alone.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { connect, type Client, type Network, type OciMachine } from "virtax";
import type { Report } from "../core/ledger.ts";
import { cleanError, cleanText } from "../lineage/clean-text.ts";
import { excerpt } from "../ask.ts";
import { bearer } from "../service/token.ts";
import { Run } from "../virtax.ts";
import { clean } from "../../scripts/clean.ts";
import { source as copy } from "./commit.ts";
import type { Collected, Kept, Reached } from "./entries.ts";
import { arrived, ask, baseDisk, receiptCount, receipts, service, sleep, untilPhase, type GuestState } from "./experiment.ts";
import { HelperFailed, runs, without } from "./helper.ts";
import { bearsOut, type Declared, type Stage } from "./replay.ts";
import { digests } from "./seal.ts";

export type Several = "spread" | "move" | "cut";
export interface Programs {
  /** What the collector's file has of a run. */
  entries: (run: string) => Promise<Collected>;
  /** These two take a worker's power away, and give it back. */
  cut?: string; restore?: string;
}
export interface SeveralOptions {
  what: Several; directory: string;
  /** Three workers, by the names that the cluster has for them. In what is printed and recorded they are worker-0 to worker-2. */
  nodes: readonly string[];
  collect: { url: string; token: string };
  programs: Programs;
  signal: AbortSignal;
}
/** `on` is every worker the machine was on, in that order. */
interface Machine { machine: OciMachine; called: string; on: number[]; from: string | null; replaces: string | null; last?: GuestState; done?: GuestState; again?: GuestState }

export const neutral = (index: number): string => `worker-${index}`;

/** Three workers that can take machines now, each once. */
export async function threeWorkers(client: Client): Promise<string[]> {
  const nodes = (await client.node.list({ kind: "worker" })).filter(({ membership, health, placement }) => membership === "serving" && health === "alive" && placement !== "excluded");
  const names = [...new Set(nodes.map(({ name }) => name))].sort();
  if (names.length < 3) throw new Error(`--workers needs three workers that are alive and serving, and this cluster has ${names.length}. Nothing was made.`);
  return names.slice(0, 3);
}
/** As a path, so that a name such as "cut" is never the one of the system. */
export function program(flag: string, given: string): string {
  const path = resolve(given);
  if (!existsSync(path)) throw new Error(`${flag} takes the path of a program, and there is none at ${given}`);
  return path;
}
/** For a collector on another computer: the program prints what `node src/live/entries.ts DATABASE RUN` prints there. */
export const printedBy = (path: string, token: string) => async (run: string): Promise<Collected> => {
  const printed = await runs(path, run, { ms: 60_000, secrets: secretsOf(token), printed: true });
  // What the parser says of a text has a part of the text in it.
  try { return JSON.parse(printed) as Collected; } catch { throw new HelperFailed(basename(path), "did not print the JSON of src/live/entries.ts"); }
};
const secretsOf = (token: string): Map<string, string> => new Map([[token, "[token]"], [process.env["VIRTAX_API_KEY"] ?? "", "[key]"]]);
/** What went wrong, without the token, the collector's address or what the cluster calls its workers. */
function told(thrown: unknown, { nodes, collect: { url, token } }: SeveralOptions): string {
  const known = new Map([[url, "the collector"], [url.replace(/\/+$/, ""), "the collector"], ...nodes.map((name, index) => [name, neutral(index)] as const)]);
  const any = [...known.keys()].filter(Boolean).sort((one, other) => other.length - one.length).map((text) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|");
  return without(cleanText(thrown), secretsOf(token)).trim().replace(new RegExp(any, "g"), (text) => known.get(text)!);
}
/** What it throws can be printed as it is. */
export const playSeveral = (options: SeveralOptions): Promise<string> => play(options).catch((error: unknown) => { throw cleanError(told(error, options)); });

async function play(options: SeveralOptions): Promise<string> {
  const { what, directory: base, nodes, collect, programs, signal } = options;
  const client = await connect(), run = `forkex-between-workers-${what}-${randomUUID().slice(0, 6)}`, directory = join(base, run);
  mkdirSync(directory, { recursive: true });
  const declared: Declared[] = [];
  const tracked = new Run(client, { run, collect, fetch: async (url, init) => {
    const answer = await fetch(url, init), { pathname, searchParams } = new URL(String(url)), forking = searchParams.get("forking");
    if (init?.method === "POST" && answer.ok) {
      const said = JSON.parse(String(init.body));
      declared.push(pathname.endsWith("/expect") ? { expect: said, ...(forking === null ? {} : { forking }) } : { forking: said });
    }
    return answer;
  } });
  const { labels } = tracked, started = performance.now();
  // On stderr, because stdout is for results.
  const say = (step: string): void => console.error(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)}s  ${step}`);
  const machines: Machine[] = [], points: { id: string; of: string }[] = [];
  const manifest: Record<string, unknown> = {
    run, kind: "live", agent: "forkex", checkpoint: "between", flush: false, workers: { what, names: nodes.map((_, index) => neutral(index)), ...(what === "cut" ? { cut: neutral(1) } : {}) },
    startedAt: new Date().toISOString(), commit: copy().commit, virtax: process.env["VIRTAX_VERSION"] ?? "0.1.26", node: process.version, points,
  };
  const write = (file: string, value: unknown): void => writeFileSync(join(directory, file), JSON.stringify(value, null, 1) + "\n");
  const power = async (path: string): Promise<void> => void await runs(path, nodes[1]!, { ms: path === programs.cut ? 60_000 : 180_000, secrets: secretsOf(collect.token) });
  /** What a program printed is told here, and nowhere else. */
  const output = (error: unknown): void => { if (error instanceof HelperFailed && error.said !== "") say(`${error.program} said: ${told(error.said, options).replace(/\s+/g, " ")}`); };
  const go = (): void => { if (signal.aborted) throw new Error("it was stopped by whoever started it"); };
  /** Looks until there is something to go on with. */
  async function until<Found>(thing: string, ms: number, look: () => Promise<Found | undefined | false>): Promise<Found> {
    let why = "";
    for (const deadline = performance.now() + ms; performance.now() < deadline; await sleep(200)) {
      go();
      const found = await look().catch((error: unknown) => { why = `: ${cleanText(error).trim()}`; return undefined; });
      if (found) return found;
    }
    throw new Error(`${thing} did not happen within ${ms / 1000} s${why}`);
  }
  const limit = (ms: number): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  const evidence = async (path: string): Promise<unknown> => {
    const answer = await fetch(collect.url.replace(/\/+$/, "") + path, { headers: bearer(collect.token), signal: limit(60_000) });
    if (!answer.ok) throw new Error(`the collector answered ${answer.status} to ${path}: ${excerpt(await answer.text(), collect.token)}`);
    return answer.json();
  };

  let provider: OciMachine | undefined, url = "";
  /** `off` until the restore program has ended well, and `slow` until the worker has called again. */
  let struck: "off" | "slow" | undefined;
  const boot = async (name: string, on: number, network: Network, files: Record<string, string>): Promise<OciMachine> => {
    go();
    const disk = await client.disk.copy(await baseDisk(client), { labels }, { wait: true, signal: AbortSignal.timeout(60_000) });
    const machine = await client.machine.create({
      name: `${run}-${name}`, labels, on: nodes[on]!, from: await client.image.oci(disk), cpus: 1, memory: 512 * 1024 * 1024,
      command: ["sh", "-c", "mkdir -p /app /data; while [ ! -f /app/ready ]; do sleep 0.05; done; exec node /app/main.mjs"],
      devices: [client.machine.device.net({ name: "eth0", network })],
    });
    await client.machine.until(machine, "running", { signal: limit(60_000) });
    for (const [path, content] of Object.entries(files)) await client.machine.fs.write(machine, path, content);
    await client.machine.fs.write(machine, "/app/ready", "");
    return machine;
  };
  const where = async ({ id }: OciMachine): Promise<number> => nodes.indexOf((await client.machine.get(id)).on);
  /** Notes a machine once its agent answers. */
  const enter = async (machine: OciMachine, called: string, from: string | null = null, replaces: string | null = null): Promise<Machine> => {
    await client.machine.until(machine, "running", { signal: limit(60_000) });
    await untilPhase(client, machine, "running");
    const one: Machine = { machine, called, on: [await where(machine)], from, replaces };
    machines.push(one);
    say(`${called} runs on ${neutral(one.on[0]!)}`);
    return one;
  };
  const at = ({ called, on }: Machine): string => `${called} on ${neutral(on.at(-1)!)}`;
  let calls = 0;
  /** A call is under way once the test provider has it: it keeps its receipt at once and answers after `delay`. */
  const begin = async (one: Machine, delay = 0): Promise<string> => {
    const task = `call-${++calls}`;
    await ask(client, one.machine, "POST", `/call?task=${task}&delay=${delay}`);
    return task;
  };
  const answered = async (one: Machine, task: string, before = one.last?.answers?.length ?? 0): Promise<void> => {
    one.last = await until(`the answer to ${task}`, 60_000, async () => {
      const state = await ask(client, one.machine);
      return state.calling?.length === 0 && (state.answers?.length ?? 0) > before && state;
    });
    say(`${at(one)}: ${task} answered`);
  };
  const call = async (one: Machine): Promise<void> => answered(one, await begin(one));
  const underWay = async (one: Machine, task: string, count: number): Promise<void> => {
    await until(`${task} at the test provider`, 30_000, async () => (await receiptCount(client, provider!)) >= count);
    one.last = await ask(client, one.machine);
    if (!one.last.calling?.includes(task)) throw new Error(`${task} had ended before it could be used`);
    say(`${at(one)}: ${task} under way`);
  };
  const finish = async (one: Machine): Promise<void> => {
    await ask(client, one.machine, "POST", "/close");
    one.done = await untilPhase(client, one.machine, "done");
    say(`${at(one)}: closed, and remembers ${one.done.answers?.length ?? 0} calls`);
  };

  // Which worker a journal is of, by the machines that told it something. The collector may know the worker by another name.
  const workerOf = new Map<string, { worker: string; index: number }>();
  const collected = async (): Promise<Collected> => {
    const all = await programs.entries(run);
    const first = Map.groupBy([...all.entries].sort((one, other) => one.at - other.at), ({ machine }) => machine);
    for (const { journal, worker } of all.journals) if (nodes.includes(worker)) workerOf.set(journal, { worker, index: nodes.indexOf(worker) });
    for (const { machine: { id }, on } of machines) {
      [...new Set((first.get(id) ?? []).map(({ journal }) => journal))].forEach((journal, index) => {
        const worker = all.journals.find((one) => one.journal === journal)?.worker;
        if (!workerOf.has(journal) && worker !== undefined && on[index] !== undefined) workerOf.set(journal, { worker, index: on[index]! });
      });
    }
    return all;
  };
  const neutralReport = (report: Report): Report => {
    const renamed = <One extends { journal: string; worker: string | null }>(one: One): One => ({ ...one, worker: workerOf.has(one.journal) ? neutral(workerOf.get(one.journal)!.index) : one.worker === null ? null : "another worker" });
    return {
      ...report, workers: report.workers?.map(renamed) ?? [], quiet: report.quiet?.map(renamed) ?? [],
      problems: report.problems.map(({ kind, detail }) => ({ kind, detail: [...workerOf].reduce((text, [journal, { worker, index }]) => text.replace(`${worker}, journal ${journal.slice(0, 8)},`, `${neutral(index)}, journal ${journal.slice(0, 8)},`), detail) })),
    };
  };
  let entries: Kept[] = [];
  /** The report as the collector gives it, and the journals it rests on. */
  const stage = async (): Promise<Stage> => {
    let last: Stage | undefined;
    for (let looks = 0; looks < 20; looks++, await sleep(300)) {
      go();
      const said = await tracked.report(), all = await collected(), report = neutralReport(said);
      const journals = all.journals.filter(({ journal }) => said.workers?.some((one) => one.journal === journal)).map((one): Reached => ({ ...one, worker: neutral(workerOf.get(one.journal)?.index ?? -1) }));
      entries = all.entries;
      last = { journals, report };
      // The two were not read in one moment, so something may have come in between.
      if (bearsOut(run, { declared, entries }, last)) return last;
    }
    // It is kept as it is. The check of the recording says that the two do not agree.
    return last!;
  };
  const late = ({ kind }: { kind: string }): boolean => kind === "absent" || kind === "unheard";
  /** Every worker of the run has said that it has no more, and what was made and closed here has arrived. Until then a report can be of a part. */
  const heard = (ms: number): Promise<Report> => until("the word of every worker that it has no more", ms, async () => {
    const report = await tracked.report(), closed = new Set(report.epochs.filter((epoch) => epoch.closed === 1).map(({ machine }) => machine));
    return !report.problems.some(late) && report.count >= calls && machines.every(({ machine, done }) => !done || closed.has(machine.id)) && report;
  });
  const summary = ({ verdict, count }: Report): string => `Forkex says ${verdict}, ${count} calls`;

  const fork = async (source: Machine, on: readonly number[]): Promise<Machine[]> => {
    go();
    const name = `${run}-copy`;
    say(`${at(source)}: saving a point, starting ${on.length} copies from it`);
    const { point, machines: made } = await tracked.fork(source.machine, on.length, { name, on: on.map((index) => nodes[index]!) });
    points.push({ id: point.id, of: point.of });
    const copies: Machine[] = [];
    for (const [nth, machine] of made.entries()) copies.push(await enter(machine, `copy-${nth + 1}`, source.machine.id));
    return copies;
  };

  const cases: Record<Several, (source: Machine) => Promise<void>> = {
    async spread(source) {
      await call(source);
      const [one, two] = await fork(source, [1, 2]) as [Machine, Machine];
      go();
      const saved = await tracked.point(one.machine, { name: `${run}-saved` });
      points.push({ id: saved.point.id, of: saved.point.of });
      say(`${at(one)}: point saved, to go back to`);
      for (const each of [source, one, two]) await call(each);
      await finish(one);
      go();
      say(`${at(one)}: rolling back, the new machine starts on ${neutral(2)}`);
      const machine = await tracked.rollback(one.machine, saved, { name: `${run}-new`, on: nodes[2]! });
      const replacement = await enter(machine, "new machine", one.machine.id, one.machine.id);
      await call(replacement);
      for (const each of [replacement, two, source]) await finish(each);
    },
    async move(source) {
      await call(source);
      const task = await begin(source, 8_000);
      await underWay(source, task, 2);
      const from = source.on[0]!, to = 2;
      say(`${source.called} moves from ${neutral(from)} to ${neutral(to)}`);
      await arrived("the move", client.machine.move(source.machine, { to: nodes[to]!, wait: true, signal: limit(60_000) }));
      source.on.push(await where(source.machine));
      const there = await ask(client, source.machine);
      if (!there.calling?.includes(task)) throw new Error(`${task} had ended before the machine had moved`);
      manifest["moved"] = there;
      say(`${at(source)}: ${task} still under way`);
      await answered(source, task, 1);
      await call(source);
      await finish(source);
    },
    async cut(source) {
      await call(source);
      const copies = await fork(source, [0, 1, 2]), hit = copies[1]!, others = [source, copies[0]!, copies[2]!];
      for (const copy of copies) await call(copy);
      await underWay(hit, await begin(hit, 600_000), 5);
      await heard(60_000);
      const before = await stage(), journals = new Set([...workerOf].filter(([, { index }]) => index === 1).map(([journal]) => journal));
      write("before.json", before);
      say(`no agent has closed yet, so ${summary(before.report)}`);
      go();

      struck = "off";
      const cutAt = performance.now(), since = (): number => Math.round(performance.now() - cutAt);
      await power(programs.cut!);
      say(`${neutral(1)} lost its power`);
      await Promise.all(others.map(call));
      for (const each of others) await finish(each);
      // Right after a call the report waits for every worker. That it waits for this one alone tells of the cut.
      const namedMs = await until(`a report that waits for ${neutral(1)} alone`, 60_000, async () => {
        const { problems } = await tracked.report(), waiting = problems.filter(late);
        return waiting.length > 0 && waiting.every(({ detail }) => [...journals].some((journal) => detail.includes(`journal ${journal.slice(0, 8)},`))) && since();
      });
      const during = await stage();
      write("dark.json", during);
      say(`${summary(during.report)}: it waits for ${neutral(1)} alone, ${(namedMs / 1000).toFixed(1)} s after the cut`);

      await power(programs.restore!);
      struck = "slow";
      const restoredMs = since();
      say(`${neutral(1)} has its power back, and starts`);
      await heard(240_000);
      const backMs = since();
      struck = undefined;
      say(`${neutral(1)} is back`);
      manifest["cut"] = { namedMs, restoredMs, backMs };
      // The machine comes back by itself. Its programs start from the beginning, so its agent is another process.
      hit.again = await until(`${hit.called}, back on ${neutral(1)},`, 120_000, async () => {
        const state = await ask(client, hit.machine);
        return state.phase === "running" && state.marker !== hit.last!.marker && state;
      });
      say(`${at(hit)}: its program began anew, so it never closed`);
    },
  };

  try {
    say(`${what}: ${{ spread: "copies of one agent on other workers, and one of them rolled back", move: "an agent moves to another worker in the middle of a call", cut: "a worker loses its power in the middle of a call" }[what]}`);
    const network = await client.network.create({ name: run, labels });
    provider = await boot("provider", 0, network, { "/app/main.mjs": readFileSync("dist/recorder.mjs", "utf8") });
    url = `http://${(await client.machine.net(provider, "eth0")).ip}:9101/`;
    say(`the test provider runs on ${neutral(0)}`);
    const source = await boot("agent", what === "move" ? 1 : 0, network, {
      "/app/main.mjs": readFileSync("dist/guest.mjs", "utf8"),
      "/app/config.json": JSON.stringify({ run, agent: "forkex", checkpoint: "between", flush: false, provider: url, forkex: service, directed: true }),
    });
    const entered = await enter(source, "agent");
    await tracked.expect(source);
    await cases[what](entered);

    // What never arrives is a finding, so the report is kept as it is then.
    await heard(60_000).catch((error: unknown) => { go(); say(told(error, options)); });
    const final = await stage();
    // Forkex's answer is on disk before the receipts are read.
    write("ledger.json", final.report);
    write("entries.json", { declared, journals: final.journals, entries });
    write("deliveries.json", await evidence(`/forkex/deliveries?run=${run}`));
    write("traces.json", await evidence(`/forkex/traces?run=${run}`));
    const machineAt = new Map<string, string>();
    for (const { machine } of machines) machineAt.set((await client.machine.net(machine, "eth0")).ip, machine.id);
    const lines = (await client.machine.fs.readText(provider, receipts)).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { from?: string });
    // An address says nothing to a reader, and the machine that had it does.
    writeFileSync(join(directory, "receipts.jsonl"), lines.map(({ from, ...receipt }) => `${JSON.stringify({ ...receipt, machine: machineAt.get((from ?? "").replace(/^::ffff:/, "")) ?? null })}\n`).join(""));
    say(`${summary(final.report)}. The test provider has ${lines.length} receipts`);
    manifest["outcome"] = "completed";
  } catch (error) {
    manifest["outcome"] = "failed";
    const why = told(error, options).replace(/^Error: /, "");
    manifest["failure"] = why;
    say(`it failed: ${why}`);
    output(error);
    throw error;
  } finally {
    manifest["machines"] = machines.map(({ machine, on, called, ...rest }) => ({ id: machine.id, called, on: on.map(neutral), ...rest }));
    manifest["elapsedMs"] = Math.round(performance.now() - started);
    if (struck === "off") {
      say(`${neutral(1)} gets its power back before anything is removed`);
      await power(programs.restore!).catch((error: unknown) => { say(told(error, options)); output(error); });
    }
    const left = await removed(client, run, struck !== undefined);
    if (left.length > 0) {
      manifest["cleanupFailures"] = left.map((one) => told(one, options));
      for (const one of left) say(`stays: ${told(one, options)}`);
    }
    manifest["files"] = digests(directory);
    write("manifest.json", manifest);
    await client.close();
  }
  return directory;
}

/** Removes all that carries this run's label. A machine on a worker that has only just come back may take a while. */
async function removed(client: Client, run: string, struck: boolean): Promise<string[]> {
  let stays = ["what this run made: the removal did not end"];
  const deadline = performance.now() + (struck ? 240_000 : 120_000);
  const all = async (): Promise<void> => {
    for (;;) {
      stays = await clean(client, run).then((done) => done.stays, (error: unknown) => [cleanText(error)]);
      if (stays.length === 0 || performance.now() > deadline) return;
      await sleep(3_000);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([all(), new Promise<void>((end) => { timer = setTimeout(end, deadline - performance.now() + 10_000); })]);
  clearTimeout(timer);
  return stays;
}
