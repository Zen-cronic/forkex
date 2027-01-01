// Pairs of live runs of one agent, with the same calls of 0.5 to 5 s in both. A point is asked for in the middle of a call, and
// a copy or a replacement is made from it. One run of a pair saves the point as it is asked for, the other a quiet one.
//   node src/live/quiet.ts --pairs 100 --seed TEXT --out FOLDER [--together 3]
//                                 SIGINT or SIGTERM lets the runs under way end. The same command then plays those that are left.
//   node src/live/quiet.ts --refused --seed TEXT --out FOLDER
//                                 one run, for a service that was started with FORKEX_QUIET=0 in its environment
// src/live/quiet-check.ts says what the recordings show, and needs no cluster for it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { connect, type Client, type Network, type OciMachine } from "virtax";
import type { State } from "../guest/quiet.ts";
import { cleanText } from "../lineage/clean-text.ts";
import { Run, VirtaxFailure } from "../virtax.ts";
import { clean } from "../../scripts/clean.ts";
import { source as copy } from "./commit.ts";
import { arrived, ask, baseDisk, receipts, service, sleep, text, untilPhase } from "./experiment.ts";
import { aheadOf, check, checkAll, type Kind, type Machine, type Manifest } from "./quiet-check.ts";
import { planOf, taskOf } from "./quiet-plan.ts";
import { digests } from "./seal.ts";

/** For how long a quiet point waits for calls, in ms. Far longer than any takes, so a point that never gets quiet is seen. */
const within = 30_000;
/** So many runs that fail one after the other say that the cluster is at fault, and the rest is not played. */
const mostFailures = 5;
const root = join(import.meta.dirname, "../.."), built = join(root, "dist");
const soon = (): { wait: true; signal: AbortSignal } => ({ wait: true, signal: AbortSignal.timeout(60_000) });

async function boot(client: Client, network: Network, labels: Record<string, string>, name: string, files: Record<string, string>): Promise<OciMachine> {
  const disk = await client.disk.copy(await baseDisk(client), { labels }, soon());
  const machine = await client.machine.create({
    name, labels, from: await client.image.oci(disk), cpus: 1, memory: 512 * 1024 * 1024,
    command: ["sh", "-c", "mkdir -p /app /data; while [ ! -f /app/ready ]; do sleep 0.05; done; exec node /app/main.mjs"],
    devices: [client.machine.device.net({ name: "eth0", network })],
  });
  await client.machine.until(machine, "running", { signal: AbortSignal.timeout(60_000) });
  for (const [path, content] of Object.entries(files)) await client.machine.fs.write(machine, path, content);
  await client.machine.fs.write(machine, "/app/ready", "");
  return machine;
}
async function inProvider(client: Client, provider: OciMachine, script: string, seconds: number): Promise<string> {
  const ran = await client.machine.exec(provider, ["sh", "-c", script], { timeout: seconds });
  if (ran.code !== 0) throw new Error(`asking ${provider.name}: ${text(ran.errors).slice(0, 400) || `it ended with ${ran.code}`}`);
  return text(ran.output);
}
/** Waits for all, also after one fails: what is still under way would get in the way of the cleanup. */
async function all(work: readonly Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(work)) if (result.status === "rejected") throw result.reason;
}
/** What the helper itself says when it gives no point. A failure of Virtax is thrown. */
const words = (error: unknown): string => {
  if (error instanceof VirtaxFailure) throw error;
  return cleanText(error);
};

/** `dist` has the programs that the machines run. */
export interface Playing { seed: string; number: number; kind: Kind; folder: string; dist?: string }
/** Plays one run and keeps its recording. It fails when Virtax or the runner does, and the recording then says so. */
export async function play({ seed, number, kind, folder, dist = built }: Playing): Promise<void> {
  // It fails when the folder is there, so no recording is ever written over.
  mkdirSync(folder);
  const plan = planOf(seed, number), run = `quiet-${kind}-${number}-${randomUUID().slice(0, 6)}`, began = Date.now(), machines: Machine[] = [];
  const manifest: Omit<Manifest, "files"> = {
    run, kind, seed, number, plan, within: kind === "without" ? null : within, startedAt: new Date(began).toISOString(),
    commit: copy().commit, virtax: process.env["VIRTAX_VERSION"] ?? "0.1.26", node: process.version, machines, outcome: "completed", elapsedMs: 0,
  };
  /** When the gate was asked about, by a clock that never goes back: since the closing, the first word that no call is open, the opening. */
  const gate: { closed?: number; quiet?: number; opened?: number } = {};
  const watching: typeof fetch = async (input, init) => {
    const answer = await fetch(input, init);
    if (!String(input).includes("/forkex/gate") || !answer.ok) return answer;
    if (init?.method === "POST") gate.closed ??= performance.now();
    if (init?.method === "DELETE") gate.opened ??= performance.now();
    if (init?.method === "GET" && gate.quiet === undefined && (await answer.clone().json() as { open?: number }).open === 0) gate.quiet = performance.now();
    return answer;
  };
  const client = await connect(), tracked = new Run(client, { run, service, fetch: watching }), { labels } = tracked;
  const write = (file: string, content: string): void => writeFileSync(join(folder, file), content);
  const enter = async (machine: OciMachine, from: string | null, replaces: string | null): Promise<Machine> => {
    const one: Machine = { id: machine.id, from, replaces };
    machines.push(one);
    await client.machine.until(machine, "running", { signal: AbortSignal.timeout(60_000) });
    return one;
  };
  const finish = async (one: Machine, machine: OciMachine): Promise<void> => { one.done = await untilPhase(client, machine, "done") as unknown as State; };

  try {
    const network = await client.network.create({ name: run, labels });
    const provider = await boot(client, network, labels, `${run}-provider`, { "/app/main.mjs": readFileSync(join(dist, "recorder.mjs"), "utf8") });
    const { ip } = await client.machine.net(provider, "eth0");
    const source = await boot(client, network, labels, `${run}-source`, {
      "/app/main.mjs": readFileSync(join(dist, "quiet.mjs"), "utf8"), "/app/config.json": JSON.stringify({ run, provider: `http://${ip}:9101/`, forkex: service, calls: plan.calls }),
    });
    await untilPhase(client, source, "ready");
    await tracked.expect(source);
    const agent = await enter(source, null, null), before = Date.now(), told = Number(await inProvider(client, provider, "date +%s%3N", 20));
    const clock = manifest.clock = { before, provider: told, after: Date.now() };

    await ask(client, source, "POST");
    // The provider says when it got the call. Nothing more is run in the agent's machine before its point.
    const got = JSON.parse(await inProvider(client, provider, `until grep -m 1 '"task":"${taskOf(plan.during)}"' ${receipts} 2>/dev/null; do sleep 0.02; done`, 60)) as { at: string };
    await sleep(Math.max(0, Date.parse(got.at) - aheadOf(clock) + plan.at - Date.now()));

    const options = kind === "without" ? {} : { quiet: { within } }, askedAt = Date.now(), from = performance.now(), name = `${run}-copy`;
    const answered = (point?: { id: string; of: string }): void => {
      const since = (to: number | undefined, start: number | undefined): number | undefined => (to === undefined || start === undefined ? undefined : Math.round(to - start));
      const waitedMs = since(gate.quiet, from), heldMs = since(gate.opened, gate.closed);
      manifest.point = { askedAt, ...(point ? { id: point.id, of: point.of } : {}), answeredMs: Math.round(performance.now() - from), ...(waitedMs === undefined ? {} : { waitedMs }), ...(heldMs === undefined ? {} : { heldMs }) };
    };
    if (kind === "refused") {
      const refusal = async (work: Promise<unknown>): Promise<string> => {
        const said = await work.then(() => undefined, words);
        if (said === undefined) throw new Error("the service saved a quiet point: start it with FORKEX_QUIET=0 in its environment");
        return said;
      };
      const point = await refusal(tracked.point(source, options)), fork = await refusal(tracked.fork(source, 1, { name, ...options }));
      answered();
      manifest.refused = { point, fork, points: (await client.point.list({ labels })).length, copies: (await client.machine.list({ labels })).length - 2 };
      await finish(agent, source);
    } else if (plan.action === "fork") {
      const forked = await tracked.fork(source, 1, { name, ...options }).catch((error: unknown) => { manifest.noPoint = words(error); });
      answered(forked?.point);
      const copies = forked?.machines ?? [];
      await all([finish(agent, source), ...copies.map(async (machine) => finish(await enter(machine, source.id, null), machine))]);
    } else {
      const saved = await tracked.point(source, options).catch((error: unknown) => { manifest.noPoint = words(error); });
      answered(saved?.point);
      // It goes on to its end and closes. Only then is it replaced, and all that it did since the point is undone.
      await finish(agent, source);
      if (saved) {
        const replacement = await tracked.rollback(source, saved, { name: `${run}-back` }), one = await enter(replacement, source.id, source.id);
        await arrived("the stop", client.machine.stop(source, soon()));
        await finish(one, replacement);
      }
    }
    // Forkex's answer is on disk before the receipts are read.
    write("ledger.json", `${JSON.stringify(await tracked.report(), null, 1)}\n`);
    write("receipts.jsonl", await client.machine.fs.readText(provider, receipts));
  } catch (error) {
    manifest.outcome = "failed";
    manifest.failure = cleanText(error);
    throw error;
  } finally {
    manifest.elapsedMs = Date.now() - began;
    // Only what carries this run's own label.
    const left = await clean(client, run).then(({ stays }) => stays, (error: unknown) => [cleanText(error)]);
    if (left.length > 0) manifest.cleanupFailures = left;
    for (const what of left) console.error(`${run}: stays: ${what}`);
    write("manifest.json", `${JSON.stringify({ ...manifest, files: digests(folder) }, null, 1)}\n`);
    await client.close();
  }
}

async function playAndSay(what: Playing, began = Date.now()): Promise<boolean> {
  const failure = await play(what).then(() => undefined, cleanText), { verdict, kinds, wrong, waitedMs } = check(what.folder, what);
  const found = failure !== undefined ? `VOID ${failure}` : `${wrong === undefined ? "" : `WRONG ${wrong}, `}${verdict}${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}${waitedMs === undefined ? "" : `, waited ${waitedMs} ms`}`;
  // On stderr, because stdout is for results.
  console.error(`${new Date().toISOString()} ${what.number}-${what.kind}: ${found}, ${((Date.now() - began) / 1_000).toFixed(1)} s`);
  return failure === undefined;
}

/** Plays the pairs that the folder doesn't have yet. */
export async function playPairs({ pairs, seed, out, together = 3, signal, dist = built }: { pairs: number; seed: string; out: string; together?: number; signal?: AbortSignal; dist?: string }): Promise<void> {
  const plans = join(out, "plan.json");
  mkdirSync(out, { recursive: true });
  if (existsSync(plans)) {
    const had = JSON.parse(readFileSync(plans, "utf8")) as { seed: string; pairs: number };
    if (had.seed !== seed || had.pairs !== pairs) throw new Error(`${out} has ${had.pairs} pairs of the seed ${JSON.stringify(had.seed)}: give the same, or another folder`);
  } else writeFileSync(plans, `${JSON.stringify({ seed, pairs })}\n`);
  const waiting = Array.from({ length: pairs }, (_, nth) => (["without", "quiet"] as const).map((kind) => ({ seed, number: nth + 1, kind, dist, folder: join(out, `${nth + 1}-${kind}`) }))).flat().filter(({ folder }) => !existsSync(folder));
  let failures = 0;
  await Promise.all(Array.from({ length: together }, async () => {
    while (failures < mostFailures && signal?.aborted !== true) {
      const next = waiting.shift();
      if (!next) return;
      failures = (await playAndSay(next)) ? 0 : failures + 1;
    }
  }));
  if (failures >= mostFailures) throw new Error(`${failures} runs failed one after the other, so the rest was not played`);
}
export async function playRefused({ seed, out, dist = built }: { seed: string; out: string; dist?: string }): Promise<void> {
  mkdirSync(out, { recursive: true });
  await playAndSay({ seed, number: 1, kind: "refused", dist, folder: join(out, "refused") });
}

/** Built here, they can never be older than the source beside them. */
export async function build(dist = built): Promise<void> {
  const { buildSync } = await import("esbuild");
  buildSync({
    entryPoints: { quiet: join(root, "src/guest/quiet.ts"), recorder: join(root, "src/live/recorder.ts") }, outdir: dist, outExtension: { ".js": ".mjs" },
    bundle: true, platform: "node", target: "node24", format: "esm", logLevel: "warning", banner: { js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);" },
  });
}

async function command(): Promise<void> {
  const { values } = parseArgs({ options: { pairs: { type: "string" }, refused: { type: "boolean", default: false }, seed: { type: "string" }, out: { type: "string" }, together: { type: "string", default: "3" } } });
  const { seed, out, refused } = values, whole = (flag: string, given: string): number => {
    if (!/^[1-9]\d{0,3}$/.test(given)) throw new Error(`--${flag} takes a whole number, 1 or more`);
    return Number(given);
  };
  if (!seed || !out) throw new Error("--seed takes a text, and --out the folder for the recordings");
  if (refused === (values.pairs !== undefined)) throw new Error("give --pairs or --refused, and not both");
  const together = whole("together", values.together), pairs = refused ? 0 : whole("pairs", values.pairs!);
  if (refused && existsSync(join(out, "refused"))) throw new Error(`${join(out, "refused")} is there already: give another folder`);

  const { why } = copy();
  console.error(`building the programs that the machines will run${why === undefined ? "" : `. The recordings will name no commit: ${why}`}`);
  await build();
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { if (!stop.signal.aborted) console.error("no other run starts, and those under way end"); stop.abort(); });
  let failure: unknown;
  await (refused ? playRefused({ seed, out }) : playPairs({ pairs, seed, out, together, signal: stop.signal })).catch((error: unknown) => { failure = error; });
  const { text: shown, wrong } = checkAll(out);
  console.log(shown);
  if (failure !== undefined) throw failure;
  process.exitCode = wrong > 0 ? 1 : 0;
}
if (import.meta.main) await command().catch((error: unknown) => { console.error(`FAILED ${cleanText(error)}`); process.exitCode = 1; });
