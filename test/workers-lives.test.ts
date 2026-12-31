// C8, S1 to S3: one machine that lives twice, written out by hand with the real client. In one history nobody can know of a
// call, since one life that lost an answer sends the same bytes. What would show the second life is tried right beside it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answers, assertUnverified, assertVerified, brief, Cluster, detailsOf, kinds, loadCollector, loadStation, Workers, type Reported, type StationClass } from "./workers.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-lives-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Two workers whose journals have the same ids in every history, so that two histories can be compared byte by byte. */
let copies = 0;
async function sameWorkers(): Promise<Workers> {
  const Station = await loadStation(), Collector = await loadCollector(), empty = (name: string): string => join(scratch, `${name}.sqlite`);
  if (copies === 0) for (const name of ["one", "two"]) new Station(empty(name), { worker: name }).close();
  const Copied = class {
    constructor(_: string, options: { worker: string }) {
      const file = join(scratch, `${++copies}-${options.worker}.sqlite`);
      copyFileSync(empty(options.worker), file);
      return new Station(file, options);
    }
  } as unknown as StationClass;
  return new Workers(new Cluster({ Station: Copied, Collector }, ["one", "two"]), "one");
}

/** What was on its way, of other work, when the point was taken. */
type Held = "a settlement" | "a claim";
/** What the first life does before it is gone. Nothing more than what both held, or one thing that shows it. */
type Shows = "nothing" | "a new claim" | "a close" | "the same attempt" | "a settlement of the call";
interface Told { report: Reported; /** The calls that the provider received. */ calls: string[]; journals: object[] }

/**
 * The machine did one call on the first worker, and has been granted another that it has not sent. A request of other work is
 * on its way there. With one life it arrives, its answer is lost as the machine moves to the second worker, and the machine
 * goes on. With two, all this happens to a first life that also makes the call. The second starts from the point.
 */
async function history(lives: 1 | 2, held: Held, shows: Shows = "nothing"): Promise<Told> {
  const world = await sameWorkers(), calls: string[] = [], call = (answer: string): string => { calls.push(answer); return answer; };
  const is = (path: string) => ({ kind, path: to, reached }: { kind: string; path: string; reached?: unknown }): boolean => kind === "send" && to.endsWith(path) && !reached;
  const only = (machine: number[]): number => { assert.equal(machine.length, 1, "control: one of them"); return machine[0]!; };
  const early = await world.begin("A"), granted = await world.begin("A");
  await world.end("A", early, call("early"), held === "a claim");
  const path = held === "a claim" ? "/claim" : "/settle", request = held === "a claim" ? await world.claim("A") : only(world.waiting("A", is(path)));
  const { memory } = await world.point("A");
  // With "the same attempt" the request had not left the machine, and each life sends it as it was written.
  if (shows === "the same attempt") memory.pending.get(request)!.dead = false;

  if (lives === 2) call("the call, of the first life");
  world.reach("A", request);
  if (shows === "a new claim") world.reach("A", await world.claim("A"));
  if (shows === "a settlement of the call") {
    await world.end("A", granted, calls.at(-1)!, false);
    world.reach("A", world.waiting("A", is("/settle")).at(-1)!);
  }
  if (shows === "a close") {
    // The client closes only once its calls are settled, and that would show it already. So this close is written by hand: it
    // says that the call is still open, as the ledger allows.
    const { epoch, last, seen } = world.sent.at(-1)!.body, { at } = world.sent.at(-1)!.answer, before = held === "a claim" ? { ...seen, [at.journal]: at.n } : seen;
    const seq = held === "a claim" ? 3 : 2, open = Array.from({ length: seq - 1 }, (_, index) => `${epoch}#${index + 2}`);
    world.cluster.tell("one", "A", "/forkex/present", JSON.stringify({ run: "r", epoch, last: Math.max(last ?? 0, seq), nonce: "close-of-the-first-life", came: null, missed: 0, open, seen: before, attempt: 1, closes: 1, granted: { [epoch]: seq } }));
  }

  if (lives === 1) world.move("A", "two");
  else {
    world.processes.set("A", memory);
    world.on.set("A", "two");
  }
  await world.run("A");
  await world.end("A", granted, call("the call"));
  if (held === "a claim") await world.finish("A", call("late"));
  await world.close("A");
  const report = world.report(), journals = world.cluster.all();
  world.cluster.collector.close();
  for (const station of world.cluster.stations.values()) station.close();
  return { report, calls, journals };
}

for (const held of ["a settlement", "a claim"] as const) {
  const real = held === "a claim" ? 3 : 2;
  test(`C8: ${real} calls of one life and ${real + 1} of two send the same bytes when ${held} was on its way at the point, so nobody can tell`, async () => {
    const one = await history(1, held), two = await history(2, held);
    assert.deepEqual([one.calls.length, two.calls.length], [real, real + 1]);
    assert.deepEqual(two.journals, one.journals, "each worker was told the same, in the same order and at the same time");
    // The machine that only lost an answer is right to be vouched for. The other cannot be told from it.
    assertVerified(one.report, real);
    assert.deepEqual(answers(one.report), [...one.calls].sort());
    assert.deepEqual(two.report, one.report);
  });

  for (const [shows, kind] of [["a new claim", "twice"], ["a close", undefined], ["the same attempt", "twice"], ["a settlement of the call", undefined]] as const) {
    test(`S1 to S3: the same with ${shows} from the first life is UNVERIFIED, when ${held} was on its way at the point`, async () => {
      const { report, calls } = await history(2, held, shows);
      assert.equal(calls.length, real + 1, "control");
      assertUnverified(report);
      if (kind) assert.ok(kinds(report).includes(kind) && detailsOf(report, kind).some((detail) => /\bA\b/.test(detail)), brief(report));
    });
  }
}
