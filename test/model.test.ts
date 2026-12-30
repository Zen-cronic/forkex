// The promise, tried at random: a run that is VERIFIED has exactly the operations the provider received.
//
// The real client runs here. Everything it takes from outside its memory comes through `Outside`, so a process can be
// copied at any await, as a Point copies it: a new client is given the same inputs up to that instant, and goes its own
// way after. Messages are lost, repeated and late; processes hang, die and start anew. Machines are rolled back to
// points taken at any time, and sleep and wake. An answer that had arrived when a machine was captured, and that nobody had
// read yet, is read by the copy, perhaps long after it has learned its own epoch. What a machine remembers is read from
// these processes, never from the ledger, and `memoryOf` and `undoneIn` have to say the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadMemoryOf, loadUndoneIn } from "./memory-of.ts";
import { play, type Played } from "./play.ts";

const runs = Number(process.env["FORKEX_RUNS"] ?? 3_000), first = Number(process.env["FORKEX_SEED"] ?? 1);
const memoryOf = loadMemoryOf(), undoneIn = loadUndoneIn();
for (const loading of [memoryOf, undoneIn]) loading.catch(() => {});
// Each mode has a file of its own, so that they run side by side: model-harsh.test.ts loads this one.
for (const harsh of [process.env["FORKEX_HARSH"] === "yes"]) {
  const how = harsh ? "with messages lost and late, and processes dying" : "with nothing lost";
  // Played whatever the range is, since few seeds have these histories (L1b). In 11825 a machine reads the answer to its
  // source's repeated claim, and in 17469 one reads a grant that its source lost.
  const fixed = harsh ? 17469 : 11825;
  const seeds = [...new Set([...Array.from({ length: runs }, (_, index) => first + index), fixed])];
  let playing: Promise<Played[]> | undefined;
  // Played once, for all three tests.
  const all = (): Promise<Played[]> => playing ??= (async () => {
    const judges = [await memoryOf.catch(() => undefined), await undoneIn.catch(() => undefined)] as const;
    const played: Played[] = [];
    for (const seed of seeds) played.push(await play(seed, harsh, ...judges));
    return played;
  })();

  test(`no run in ${runs} is vouched for wrongly, ${how}`, { concurrency: true }, async () => {
    const played = await all();
    // Nothing was lost, so nothing may stand in the way.
    if (!harsh) for (const [index, { problems }] of played.entries()) assert.deepEqual(problems, [], `seed ${seeds[index]} lost nothing and is UNVERIFIED`);
    // The test must not pass by never vouching for anything.
    for (const what of ["forks", "rollbacks"] as const) {
      const verified = played.filter((one) => one.verified && one[what] > 0).length;
      assert.ok(runs < 1_000 || verified > runs * (harsh ? 0.02 : 0.5), `only ${verified} runs with ${what} were verified`);
    }
  });

  test(`G11: in every VERIFIED run in ${runs}, what memoryOf is sure of is what the machines remember, ${how}`, { concurrency: true }, async () => {
    await memoryOf;
    const played = await all();
    const wrong = played.flatMap(({ mistakes }) => mistakes);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
    const verified = played.filter((one) => one.verified);
    // L7: at every VERIFIED checkpoint, and not only at the last.
    if (!harsh) assert.deepEqual(played.flatMap(({ unsure }) => unsure).slice(0, 5), [], "with nothing lost it is always sure");
    // The test must not pass by never being sure, or by never undoing anything.
    const telling = verified.filter(({ sure, undone }) => sure > 0 && undone > 0).length;
    assert.ok(runs < 1_000 || telling > runs * (harsh ? 0.005 : 0.3), `only ${telling} runs had a call undone`);
    // L7: and not by never playing the histories of L1.
    const late = verified.filter(({ sure, late: grants }) => sure > 0 && grants > 0).length;
    assert.ok(runs < 1_000 || late > runs * (harsh ? 0.002 : 0.05), `only ${late} runs had a late grant`);
  });

  test(`K1: in every VERIFIED run in ${runs}, what undoneIn is sure of is what no standing machine remembers, ${how}`, { concurrency: true }, async () => {
    await undoneIn;
    const played = await all();
    const wrong = played.flatMap(({ run }) => run.mistakes);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
    const verified = played.filter((one) => one.verified);
    if (!harsh) assert.deepEqual(played.flatMap(({ run }) => run.unsure).slice(0, 5), [], "with nothing lost it is always sure");
    // The test must not pass by never being sure, by never undoing anything, or by undoing all that a replaced machine did.
    for (const what of ["undone", "kept"] as const) {
      const telling = verified.filter(({ run }) => run.sure && run[what] > 0).length;
      assert.ok(runs < 1_000 || telling > runs * (harsh ? 0.005 : 0.3), `only ${telling} runs had a call ${what}`);
    }
  });
}
