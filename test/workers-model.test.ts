// P1 and C8: the random histories of model.test.ts over 2 to 5 workers. Forks, rollbacks and moves cross workers, journals
// arrive late, twice and in any order, workers go away for a while or for good, one machine may live twice, and a
// worker may have no room left.
// Every VERIFIED at any moment has to be what the provider received.
//   FORKEX_WORKER_RUNS=20000 FORKEX_SEED=1 node --test test/workers-model.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { play, type Played } from "./play.ts";
import { Spread, type Kind } from "./spread.ts";
import { loadCollector, loadStation } from "./workers.ts";

const runs = Number(process.env["FORKEX_WORKER_RUNS"] ?? 80), first = Number(process.env["FORKEX_SEED"] ?? 1);
/** So many of the seeds that went wrong are named, and all of them are counted. */
const most = 20;
interface Spreading extends Played { seed: number; moves: number; lives: number; crowded: boolean; excused: number; refusals: number }

/** Plays all of them, also after one went wrong, and then fails with the seeds that did. */
async function all(rough: boolean | "half", kind: Kind = {}, some = runs, seeds = Array.from({ length: some }, (_, index) => first + index)): Promise<Spreading[]> {
  const classes = { Station: await loadStation(), Collector: await loadCollector() }, played: Spreading[] = [], failed: { seed: number; error: Error }[] = [];
  for (const seed of seeds) {
    const harsh = rough === "half" ? seed % 2 === 0 : rough;
    let spread: Spread | undefined;
    try {
      const one = await play(seed, harsh, undefined, undefined, (random) => (spread = new Spread(random, harsh, classes, kind)));
      played.push({ ...one, seed, moves: spread!.moves, lives: spread!.lives, crowded: spread!.crowded, excused: spread!.excused, refusals: spread!.refusals });
    } catch (error) {
      failed.push({ seed, error: error as Error });
    }
  }
  if (failed.length > 0) {
    const named = failed.slice(0, most).map(({ seed, error }) => `  ${seed}: ${error.message.split("\n")[0]!.slice(0, 200)}`);
    throw new Error(`${failed.length} of ${seeds.length} went wrong. One of them again: FORKEX_WORKER_RUNS=1 FORKEX_SEED=${failed[0]!.seed}\n${named.join("\n")}`, { cause: failed[0]!.error });
  }
  return played;
}
/** Runs that lost nothing have nothing in the way. All that do are named. */
const clean = (played: Spreading[]): void => {
  const wrong = played.filter(({ problems }) => problems.length > 0).map(({ seed, problems }) => `seed ${seed}: ${problems[0]!.slice(0, 200)}`);
  assert.deepEqual(wrong.slice(0, most), [], `${wrong.length} of ${played.length} runs lost nothing and are UNVERIFIED`);
};
/** A test that never vouches for anything would pass as well. */
const telling = (played: Spreading[], least: number): void => {
  if (runs < 80) return;
  for (const what of ["forks", "rollbacks", "moves"] as const) {
    const verified = played.filter((one) => one.verified && one[what] > 0).length;
    assert.ok(verified > runs * least, `only ${verified} of ${runs} runs with ${what} were verified`);
  }
};

test(`P1: with nothing lost, ${runs} runs over several workers are VERIFIED and right`, async () => {
  const played = await all(false);
  // Derived from what one worker promises today: with nothing lost, nothing stands in the way. Only two claims in flight at
  // one move may, since neither worker knows which number the other gave to which.
  clean(played.filter(({ crowded }) => !crowded));
  telling(played, 0.3);
});

test(`P1, C8: with messages, processes and workers lost, no run in ${runs} is vouched for wrongly`, async () => telling(await all(true), 0.01));

test(`P1, S1 to S3: with machines that live twice, no run in ${runs} is vouched for wrongly`, async (context) => {
  const played = await all("half", { lives: true });
  // One call left out, since nothing that arrived shows it. About one history in 10,000: many more, and the rule for it is too wide.
  const excused = played.filter((one) => one.excused > 0).map(({ seed }) => seed), limit = 2 + Math.ceil(runs / 1_000);
  context.diagnostic(`${excused.length} of ${runs} histories have a call that only repeated requests could show${excused.length > 0 ? `: ${excused.slice(0, most).join(", ")}` : ""}`);
  assert.ok(excused.length <= limit, `${excused.length} of ${runs} histories were excused, and at most ${limit} are expected`);
  if (runs < 80) return;
  assert.ok(played.filter(({ lives }) => lives > 0).length > runs / 4, "few machines lived twice");
  assert.ok(played.some(({ problems }) => problems.some((problem) => problem.startsWith("twice"))), "none was found");
});

test(`P1, C4, S2: with machines that live twice and clocks that turn steps round, no run in ${runs} is vouched for wrongly`, async () => {
  const played = await all("half", { lives: true, near: true });
  if (runs >= 80) assert.ok(played.some(({ lives, verified }) => lives === 0 && verified), "none was verified");
});

// Found in 8,000 runs. In the first a close of one life doesn't know of the other's work, and in the second only the count differs.
for (const seed of [1_001_399, 2_000_917]) {
  test(`C4, S2: seed ${seed} has one verdict and one count, whichever clock is ahead`, async () => {
    await all("half", { lives: true, near: true }, 1, [seed]);
  });
}

for (const alone of [false, true]) {
  const some = alone ? Math.ceil(runs / 4) : runs;
  test(`P1, C8, C11: with too little room on ${alone ? "one worker without a collector" : "some workers"}, no run in ${some} is vouched for wrongly`, async () => {
    const played = await all("half", { full: true, alone }, some);
    if (runs < 80) return;
    const refused = played.filter(({ refusals }) => refusals > 0).length;
    assert.ok(refused > some / 10 && refused < some, `${refused} of ${some} had a refusal`);
    assert.ok(played.some(({ verified }) => verified), "none was verified");
  });
}

// Found in 40,000 runs. The first life made a call that both held, and then only sent on what both held.
for (const seed of [5_729, 11_947, 1_000_545, 1_013_631]) {
  test(`C8: seed ${seed} leaves out no more than the one call that nobody can know of`, async (context) => {
    const [one] = await all("half", { lives: true }, 1, [seed]);
    // What a client sends may change, and with it what a seed plays. workers-lives.test.ts has it written out.
    context.diagnostic(one!.excused > 0 ? "a call was left out" : "this seed no longer plays it");
  });
}

for (const harsh of [false, true]) {
  // As in model.test.ts, which plays 3,000 of them on the ledger itself.
  const some = Math.ceil(runs / 4);
  test(`P1, W7: no run in ${some} on one worker without a collector is vouched for wrongly, ${harsh ? "with much lost" : "with nothing lost"}`, async () => {
    const played = await all(harsh, { alone: true }, some);
    if (!harsh) clean(played);
  });
}
