// For the tests of what a campaign draws: the tests that the plans of more than one part have to pass, and what they measure with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { loadPlanOf, sha256, type Part, type Plan } from "./campaign-files.ts";

const many = 6_000;
export const first = async (part: Part, count = many, seed = "a seed"): Promise<Plan[]> => {
  const planOf = await loadPlanOf();
  return Array.from({ length: count }, (_, index) => planOf(seed, part, index + 1));
};
export const share = <Thing>(all: readonly Thing[], is: (one: Thing) => boolean): number => all.filter(is).length / all.length;
export const within = (what: string, value: number, low: number, high: number): void => assert.ok(value >= low && value <= high, `${what}: ${value.toFixed(3)}, and not from ${low} to ${high}`);
/** Names the first few plans for which it doesn't hold. */
export const every = (plans: readonly Plan[], what: string, holds: (plan: Plan) => boolean): void => {
  const wrong = plans.filter((plan) => !holds(plan));
  assert.equal(wrong.length, 0, `${what}: not so in ${wrong.length} plans, such as ${JSON.stringify(wrong[0])?.slice(0, 700)}`);
};
/** When each call starts and ends, from the start of the first. */
function times({ calls }: Plan): { start: number; end: number }[] {
  const all: { start: number; end: number }[] = [];
  for (const { after, takes, beside } of calls) {
    const before = all.at(-1), start = before === undefined ? 0 : (beside ? before.start : before.end) + after;
    all.push({ start, end: start + takes });
  }
  return all;
}
/** No call takes any time. */
export const quick = ({ calls }: Plan): boolean => calls.every(({ takes }) => takes === 0);
const most = (plan: Plan): number => {
  const all = times(plan);
  return Math.max(...all.map(({ start }) => Math.max(1, all.filter((one) => one.start <= start && start < one.end).length)));
};

/** What the plans of every part have to be. */
export function drawsPlans(part: Part): void {
  test(`A1: ${part}: a seed and a number give the same plan again, in any order, with no clock and no other chance`, async (context) => {
    const planOf = await loadPlanOf(), numbers = Array.from({ length: 200 }, (_, index) => index + 1);
    const before = numbers.map((number) => planOf("a seed", part, number));
    const never = (): never => assert.fail("it asked a clock or for a random number");
    context.mock.method(Math, "random", never);
    context.mock.method(Date, "now", never);
    context.mock.method(performance, "now", never);
    context.mock.method(crypto, "getRandomValues", never);
    context.mock.method(crypto, "randomUUID", never);
    assert.deepEqual(numbers.toReversed().map((number) => planOf("a seed", part, number)).toReversed(), before);
  });

  test(`A1: ${part}: a plan is the same after it was written down and read, and names its number and part`, async () => {
    for (const [index, plan] of (await first(part, 500)).entries()) {
      assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan);
      assert.deepEqual([plan.number, plan.part], [index + 1, part]);
      assert.deepEqual(Object.keys(plan).sort(), ["action", "bad", "calls", "close", "copies", "fault", "number", "part", "point"]);
    }
  });

  test(`A2: ${part}: more numbers never change the earlier ones, and a changed plan doesn't change the next that is drawn`, async () => {
    const planOf = await loadPlanOf(), alone = planOf("a seed", part, 777), few = structuredClone(await first(part, 100));
    const all = await first(part, 1_000);
    assert.deepEqual(all.slice(0, 100), few);
    assert.deepEqual(all[776], alone);
    all[0]!.calls.length = 0;
    assert.deepEqual(planOf("a seed", part, 1), few[0]);
  });

  test(`A1: ${part}: other seeds and other numbers give other plans`, async () => {
    const without = (plans: Plan[]): string[] => plans.map(({ number: _, ...plan }) => JSON.stringify(plan));
    const one = without(await first(part, 300)), other = without(await first(part, 300, "another seed"));
    assert.ok(share(one, (plan) => other.includes(plan)) < 0.02, "the seed changes next to nothing");
    assert.ok(new Set(one).size > 294, `${new Set(one).size} plans in 300 numbers`);
    // A seed that ends in a digit is not another seed's higher number.
    const planOf = await loadPlanOf(), { number: _, ...long } = planOf("s1", part, 1), { number: __, ...short } = planOf("s", part, 11);
    assert.notDeepEqual(long, short);
  });

  test(`A4: ${part}: calls, pauses and times are in their ranges, and never more than 3 calls at once`, async () => {
    const plans = await first(part, part === "long" ? 500 : many);
    const between = (value: unknown, most: number): boolean => typeof value === "number" && value >= 0 && value <= most;
    const [fewest, highest] = part === "long" ? [26, 40] : [2, 8];
    every(plans, `${fewest} to ${highest} calls`, ({ calls }) => calls.length >= fewest && calls.length <= highest);
    every(plans, "a pause of 0 to 1,000 ms", ({ calls }) => calls.every(({ after }) => between(after, 1_000)));
    every(plans, "a call of 0 to 3,000 ms", ({ calls }) => calls.every(({ takes }) => between(takes, 3_000)));
    every(plans, "`beside` is true or not there", ({ calls }) => calls.every((call) => !("beside" in call) || call.beside === true));
    every(plans, "nothing is beside the first call", ({ calls }) => calls[0]!.beside === undefined);
    every(plans, "what is beside a call starts while that is under way", (plan) => times(plan).every(({ start }, index, all) => plan.calls[index]!.beside === undefined || start < all[index - 1]!.end));
    every(plans, "at most 3 at once", (plan) => most(plan) <= 3);
  });

  test(`A1: ${part}: another process, in another time zone and language, draws the same plans`, async () => {
  const planOf = await loadPlanOf(), numbers = Array.from({ length: 300 }, (_, index) => index + 1), seed = "n\u00e4chte 2026";
  const program = `const { planOf } = await import(${JSON.stringify(new URL("../src/live/plan.ts", import.meta.url).href)});
    process.stdout.write(JSON.stringify(${JSON.stringify(numbers)}.map((number) => planOf(${JSON.stringify(seed)}, ${JSON.stringify(part)}, number))));`;
  const said = execFileSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", maxBuffer: 2 ** 28, env: { PATH: process.env["PATH"], TZ: "Asia/Tokyo", LANG: "tr_TR.UTF-8" } });
  assert.equal(sha256(said), sha256(JSON.stringify(numbers.map((number) => planOf(seed, part, number)))));
});
}

/** What the plans of `fresh` and `killed` have in common. */
export function drawsRuns(part: "fresh" | "killed"): void {
  test(`A4: ${part}: each action is drawn, with its own copies and points`, async () => {
    const plans = await first(part);
    for (const action of ["fork", "nested", "once", "twice", "sleep"]) within(action, share(plans, (plan) => plan.action === action), 0.03, 0.8);
    every(plans, "no other action", ({ action }) => ["fork", "nested", "once", "twice", "sleep"].includes(action));
    every(plans, "1 to 3 copies in a fork, 1 in each generation, else 0", ({ action, copies }) => (action === "fork" ? [1, 2, 3].includes(copies) : copies === (action === "nested" ? 1 : 0)));
    for (const copies of [1, 2, 3]) within(`${copies} copies`, share(plans.filter(({ action }) => action === "fork"), (plan) => plan.copies === copies), 0.15, 0.6);
    const share01 = (value: unknown): boolean => typeof value === "number" && value >= 0 && value < 1;
    every(plans, "one point, or two for twice and nested", ({ action, point }) => (["twice", "nested"].includes(action) ? Array.isArray(point) && point.length === 2 && point.every(share01) : share01(point)));
  });

  test(`A4: ${part}: the numbers of calls, the calls at once and the times are spread over their ranges`, async () => {
    const plans = await first(part), slow = plans.filter((plan) => !quick(plan)), calls = slow.flatMap((plan) => plan.calls);
    for (let count = 2; count <= 8; count++) within(`${count} calls`, share(slow, (plan) => plan.calls.length === count), 0.04, 0.4);
    for (const count of [1, 2, 3]) within(`${count} at once`, share(slow, (plan) => most(plan) === count), 0.03, 0.9);
    // Evenly on a log scale: as many short ones as a long range has long ones.
    within("calls under 100 ms", share(calls, ({ takes }) => takes < 100), 0.1, 0.8);
    within("calls over 1,000 ms", share(calls, ({ takes }) => takes > 1_000), 0.05, 0.5);
    within("pauses under 250 ms", share(calls, ({ after }) => after < 250), 0.05, 0.8);
    within("pauses over 750 ms", share(calls, ({ after }) => after > 750), 0.05, 0.5);
  });

  test(`A4: ${part}: a single point falls evenly from the first call to the end of the last`, async () => {
    const points = (await first(part)).map(({ point }) => point).filter((point) => typeof point === "number");
    for (let tenth = 0; tenth < 10; tenth++) within(`from ${tenth / 10}`, share(points, (point) => Math.floor(point * 10) === tenth), 0.06, 0.14);
  });

  test(`C5: ${part}: in 9 of 10 plans the agent is told to close, and in the others it closes by itself`, async () => {
    const plans = await first(part);
    every(plans, "one of the two", ({ close }) => ["told", "itself"].includes(close));
    within("told", share(plans, ({ close }) => close === "told"), 0.87, 0.93);
  });
}

/** The moments of the faults are spread over 0 to 6,000 ms. */
export function spread(faults: readonly { at: number }[]): void {
  for (const from of [0, 1_500, 3_000, 4_500]) within(`faults from ${from} ms`, share(faults, ({ at }) => at >= from && at < from + 1_500), 0.12, 0.45);
}
