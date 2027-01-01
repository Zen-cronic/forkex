// The calls that are certainly undone, tried at random on machines that crash at any moment. Calls run side by side, many
// points are taken of replacements, and some claims are so slow that a point keeps one that says less than its machine
// has done since. What the machines in place remember is read from the clients themselves, never from the report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAtLeast } from "./at-least-of.ts";
import { crash, type Crashed } from "./at-least-play.ts";

const runs = Number(process.env["FORKEX_RUNS"] ?? 1_200), first = Number(process.env["FORKEX_SEED"] ?? 1);
let playing: Promise<Crashed[]> | undefined;
/** Played once, for all the tests. */
const all = (): Promise<Crashed[]> => playing ??= (async () => {
  const atLeast = await loadAtLeast(), played: Crashed[] = [];
  for (let seed = first; seed < first + runs; seed++) played.push(await crash(seed, atLeast));
  return played;
})();

test(`no call that is named undone in ${runs} histories with crashes is one that a machine in place remembers`, async () => {
  const wrong = (await all()).flatMap(({ mistakes }) => mistakes);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
});
test(`(derived) no call that is listed as open in ${runs} histories with crashes is one that a machine in place remembers`, async () => {
  const wrong = (await all()).flatMap(({ openMistakes }) => openMistakes);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
});
// The tests above must not pass by never being sure, by naming nothing, or by never playing what makes it hard.
test("the histories have many UNVERIFIED runs with a sure answer, calls undone, calls open, and crashes between two epochs", async () => {
  const played = await all();
  for (const [what, share] of [["unverified", 0.5], ["undone", 0.1], ["open", 0.2], ["kept", 0.5], ["middle", 0.25]] as const) {
    const telling = played.filter((one) => one[what] > 0).length;
    assert.ok(runs < 1_000 || telling > runs * share, `${what}: only ${telling} of ${runs} histories`);
  }
});
