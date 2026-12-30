// P1 and C8: the random histories of model.test.ts over 2 to 5 workers. Forks, rollbacks and moves cross workers, journals
// arrive late, twice and in any order, workers go away for a while or for good, and in one test a machine lives twice.
// Every VERIFIED at any moment has to be what the provider received.
//   FORKEX_WORKER_RUNS=20000 FORKEX_SEED=1 node --test test/workers-model.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { play, type Played } from "./play.ts";
import { Spread, type Kind } from "./spread.ts";
import { loadCollector, loadStation } from "./workers.ts";

const runs = Number(process.env["FORKEX_WORKER_RUNS"] ?? 80), first = Number(process.env["FORKEX_SEED"] ?? 1);
interface Spreading extends Played { seed: number; moves: number; lives: number; crowded: boolean }

async function all(rough: boolean | "half", kind: Kind = {}, some = runs): Promise<Spreading[]> {
  const classes = { Station: await loadStation(), Collector: await loadCollector() }, played: Spreading[] = [];
  for (let seed = first; seed < first + some; seed++) {
    const harsh = rough === "half" ? seed % 2 === 0 : rough;
    let spread: Spread | undefined;
    try {
      const one = await play(seed, harsh, undefined, undefined, (random) => (spread = new Spread(random, harsh, classes, kind)));
      played.push({ ...one, seed, moves: spread!.moves, lives: spread!.lives, crowded: spread!.crowded });
    } catch (error) {
      throw new Error(`seed ${seed}. Again with FORKEX_WORKER_RUNS=1 FORKEX_SEED=${seed}`, { cause: error });
    }
  }
  return played;
}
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
  for (const { seed, problems, crowded } of played) if (!crowded) assert.deepEqual(problems, [], `seed ${seed} lost nothing and is UNVERIFIED`);
  telling(played, 0.3);
});

test(`P1, C8: with messages, processes and workers lost, no run in ${runs} is vouched for wrongly`, async () => telling(await all(true), 0.01));

test(`P1, S1 to S3: with machines that live twice, no run in ${runs} is vouched for wrongly`, async () => {
  const played = await all("half", { lives: true });
  if (runs < 80) return;
  assert.ok(played.filter(({ lives }) => lives > 0).length > runs / 4, "few machines lived twice");
  assert.ok(played.some(({ problems }) => problems.some((problem) => problem.startsWith("twice"))), "none was found");
});

for (const harsh of [false, true]) {
  // As in model.test.ts, which plays 3,000 of them on the ledger itself.
  const some = Math.ceil(runs / 4);
  test(`P1, W7 (derived: with expect() on the station): no run in ${some} on one worker without a collector is vouched for wrongly, ${harsh ? "with much lost" : "with nothing lost"}`, async () => {
    const played = await all(harsh, { alone: true }, some);
    if (!harsh) for (const { seed, problems } of played) assert.deepEqual(problems, [], `seed ${seed} lost nothing and is UNVERIFIED`);
  });
}
