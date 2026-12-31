// What a campaign draws for each number: the same plan every time and everywhere, within its ranges, and in the shares that were set.
// These are for the part `fresh`. The plans of `killed` and `long` are in campaign-killed-long.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Plan } from "./campaign-files.ts";
import { drawsPlans, drawsRuns, every, first, quick, share, spread, within } from "./campaign-plans.ts";

drawsPlans("fresh");
drawsRuns("fresh");

test("C3: a third of the fresh plans are fast: 8 calls of 0 ms, at most 50 ms after each other", async () => {
  const plans = await first("fresh"), fast = (plan: Plan): boolean => quick(plan) && plan.calls.length === 8 && plan.calls.every(({ after }) => after <= 50);
  within("fast plans", share(plans, fast), 0.29, 0.38);
  within("other plans in which no call takes time", share(plans, (plan) => quick(plan) && !fast(plan)), 0, 0.02);
  within("their pauses under 25 ms", share(plans.filter(fast).flatMap(({ calls }) => calls), ({ after }) => after < 25), 0.3, 0.8);
});

test("A4, C4: fresh: about 3 in 10 have a fault, of a copy or of the source and never of the service", async () => {
  const plans = await first("fresh"), faults = plans.flatMap(({ fault }) => fault ?? []);
  // It may be 3 in 10 of all, or of those that can have one.
  within("plans with a fault", faults.length / plans.length, 0.2, 0.35);
  for (const what of ["copy", "source"]) within(what, share(faults, (fault) => fault.what === what), 0.05, 0.95);
  every(plans, "null, or one of the two at 0 to 6,000 ms", ({ fault }) => fault === null || (["copy", "source"].includes(fault.what) && fault.at >= 0 && fault.at <= 6_000));
  every(plans, "a source is killed only in a fork or a fork of a fork", ({ action, fault }) => fault?.what !== "source" || ["fork", "nested"].includes(action));
  every(plans, "nothing is killed in a run that sleeps", ({ action, fault }) => action !== "sleep" || fault === null);
  for (const action of ["fork", "nested", "once", "twice"]) assert.ok(plans.some((plan) => plan.action === action && plan.fault?.what === "copy"), `a copy is killed in ${action}`);
  spread(faults);
});

test("A4: fresh: about 1 in 10 has one bad answer, an error or a dropped connection, to a call that is there", async () => {
  const plans = await first("fresh"), bad = plans.flatMap((plan) => (plan.bad ? [plan.bad] : []));
  within("plans with a bad answer", bad.length / plans.length, 0.07, 0.13);
  for (const how of ["error", "dropped"]) within(how, share(bad, (one) => one.how === how), 0.25, 0.75);
  every(plans, "null, or for one of its calls", (plan) => plan.bad === null || (["error", "dropped"].includes(plan.bad.how) && Number.isInteger(plan.bad.call) && plan.bad.call >= 0 && plan.bad.call < plan.calls.length));
  assert.ok(new Set(bad.map(({ call }) => call)).size >= 5, "it is not always the same call");
});
