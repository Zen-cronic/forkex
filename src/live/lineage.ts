// How many machines `forkex watch` can name on a real cluster: makes forks one after another, then as many again several
// at a time, and compares what the watch told with what was made. It exits 1 when an origin is wrong.
//   node src/live/lineage.ts [--forks 50] [--together 20] [--out runs/lineage]
import { appendFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { connect, type OciMachine, type OciPoint } from "virtax";
import { clean } from "../../scripts/clean.ts";
import { cleanText } from "../lineage/clean-text.ts";
import { connect as follow } from "../lineage/virtax.ts";
import { watch, type Cluster, type Origin } from "../lineage/watch.ts";
import { baseDisk } from "./experiment.ts";

const { values } = parseArgs({ options: { forks: { type: "string", default: "50" }, together: { type: "string", default: "20" }, out: { type: "string", default: "runs/lineage" } } });
const [forks, together] = [values.forks, values.together].map(Number) as [number, number];
if (![forks, together].every((given) => Number.isInteger(given) && given >= 1)) throw new Error("--forks and --together take a whole number, 1 or more");

const run = `lineage-${randomUUID().slice(0, 6)}`, labels = { "forkex.run": run }, directory = join(values.out, run);
mkdirSync(directory, { recursive: true });
const stop = new AbortController();
/** Why the watch ended before its time. Nothing it says of the machines counts then. */
let ended: string | undefined;
const giveUp = (why: string): void => { ended ??= why; stop.abort(); };
const stillWatched = (): void => { if (ended !== undefined) throw new Error(`the watch ended: ${ended}`); };
const keep = (what: string, value: object): void => {
  try {
    appendFileSync(join(directory, "raw.jsonl"), JSON.stringify({ ms: Math.round(performance.now()), what, ...value }) + "\n");
  } catch (error) {
    giveUp(cleanText(error));
  }
};
const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  for (const end = performance.now() + ms; !done() && performance.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
  return done();
};
const soon = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(120_000) });

interface Made { machine: string; from: string | null; point: string | null }
const neverBegan = (error: unknown): never => {
  console.error(`FAILED ${cleanText(error)}`);
  return process.exit(1);
};
const told = new Map<string, Origin>(), client = await connect().catch(neverBegan);
let following = false;
const { cluster, close } = await follow(process.env["VIRTAX_API_KEY"] ?? "", {
  log: (line) => { keep("log", { line }); console.error(line); following ||= line.startsWith("following"); },
  over: (why) => { keep("log", { line: `over: ${why}` }); giveUp(why); },
}).catch(neverBegan);
/** Keeps what the cluster said, and when. Its errors stay out, for they may hold the key. */
const kept: Cluster = {
  async *events(after, signal) {
    for await (const event of cluster.events(after, signal)) {
      keep("event", event);
      yield event;
    }
  },
  async machine(id) {
    keep("asked", { machine: id });
    const seen = await cluster.machine(id).catch((error: unknown) => {
      keep("no answer", { machine: id });
      throw error;
    });
    keep("answer", { machine: id, seen: seen ?? null });
    return seen;
  },
};
const watching = watch(kept, (origin) => { keep("told", origin); told.set(origin.machine, origin); }, { signal: stop.signal }).catch((error: unknown) => giveUp(cleanText(error)));
/** Virtax's own times, to see how long each machine could be asked about. */
const timing = (async () => {
  for await (const event of client.events.watch({ signal: stop.signal })) if (event.what === "machine-created" || event.what === "machine-phase") keep("virtax", event);
})().catch(() => keep("log", { line: "the times by Virtax ended early" }));

/** Prints how the watch did with these machines, and gives back how many it told wrong. */
async function judge(what: string, made: readonly Made[]): Promise<number> {
  await until(() => ended !== undefined || made.every(({ machine }) => told.has(machine)), 30_000);
  stillWatched();
  let right = 0;
  const wrong: string[] = [], unknown: string[] = [];
  for (const { machine, from, point } of made) {
    const origin = told.get(machine);
    keep("made", { machine, from, point });
    if (!origin) unknown.push("it was never told of");
    else if ("unknown" in origin) unknown.push(origin.unknown.replace(/\b[a-z]{3}_\w+/g, "ID"));
    else if (origin.from === from && (origin.from === null ? null : origin.point) === point) right++;
    else wrong.push(`${JSON.stringify(origin)}, but it was made from ${from} at ${point}`);
  }
  console.log(`${what}: ${made.length} made, ${right} told right, ${unknown.length} unknown, ${wrong.length} wrong`);
  for (const [reason, those] of Map.groupBy(unknown, (reason) => reason)) console.log(`  unknown ${those.length}: ${reason}`);
  for (const line of wrong) console.log(`  WRONG ${line}`);
  return wrong.length;
}

try {
  const begun = await until(() => following || ended !== undefined, 15_000);
  stillWatched();
  if (!begun) throw new Error("the watch did not begin");
  const copy = async (from: Parameters<typeof client.disk.copy>[0]) => client.disk.copy(from, { labels }, { wait: true, ...soon() });
  const base = await baseDisk(client), sources: OciMachine[] = [];
  for (const name of ["a", "b"]) {
    stillWatched();
    const from = await client.image.oci(await copy(base));
    stillWatched();
    const machine = await client.machine.create({ name: `${run}-${name}`, labels, from, cpus: 1, memory: 128 * 1024 * 1024, command: ["sh", "-c", "sleep infinity"] });
    sources.push(machine);
    await client.machine.until(machine, "running", soon());
  }
  // What has begun is waited for, as it could not be removed otherwise. So the watch is looked at between two steps.
  const capture = async (nth: number): Promise<OciPoint> => {
    stillWatched();
    return client.machine.capture(sources[nth % sources.length]!, { labels }, { wait: true, ...soon() });
  };
  const fork = async (point: OciPoint, name: string): Promise<Made> => {
    stillWatched();
    const from = await client.image.point(point, { disk: await copy(point.disks["boot"]!) });
    stillWatched();
    const machine = await client.machine.create({ name: `${run}-${name}`, labels, from });
    await client.machine.until(machine, "running", soon());
    return { machine: machine.id, from: point.of, point: point.id };
  };

  const single: Made[] = [];
  for (let nth = 0; nth < forks; nth++) single.push(await fork(await capture(nth), `single-${nth}`));
  const points = [await capture(0), await capture(1)], many: Made[] = [];
  let next = 0;
  // Every creation is waited for, even after one fails: a machine made later would miss the cleanup.
  const results = await Promise.allSettled(Array.from({ length: Math.min(together, forks) }, async () => {
    for (let nth = next++; nth < forks; nth = next++) many.push(await fork(points[nth % points.length]!, `many-${nth}`));
  }));

  const wrong = await judge("the machines forked", sources.map(({ id }) => ({ machine: id, from: null, point: null })))
    + await judge("one after another", single) + await judge(`${together} at a time`, many);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  stillWatched();
  if (wrong > 0) process.exitCode = 1;
} catch (error) {
  console.error(`FAILED ${cleanText(error)}`);
  process.exitCode = 1;
} finally {
  const before = ended;
  stop.abort();
  await Promise.all([watching, timing]);
  await close().catch(() => {});
  // What the watch says last may be what could not be kept.
  if (ended !== before) {
    console.error(`FAILED the watch ended: ${ended}`);
    process.exitCode = 1;
  }
  const { removed, stays } = await clean(client, run).catch((error: unknown) => ({ removed: 0, stays: [cleanText(error)] }));
  console.error(`${removed} thing(s) removed`);
  for (const what of stays) console.error(`stays: ${what}`);
  if (stays.length > 0) process.exitCode = 1;
  await client.close();
}
console.log(`raw lines in ${directory}`);
