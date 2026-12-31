// The parts `killed` and `long` of a campaign: their plans, how they are played, and what the recount says of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { edit, linesOf, loadPlanOf, rollbacks, write, written } from "./campaign-files.ts";
import { drawsPlans, drawsRuns, every, first, spread } from "./campaign-plans.ts";
import { campaign, counted, passes } from "./campaign-recounts.ts";
import { Made, numbers, playsItsPlans, playsOneAgain, raws, turn } from "./campaign-world.ts";

for (const part of ["killed", "long"] as const) {
  drawsPlans(part);
  playsItsPlans(part);
  playsOneAgain(part);
}
drawsRuns("killed");

// Plans

test("A3: killed: the service is killed in every run, at a random moment, and no answer is bad", async () => {
  const plans = await first("killed");
  every(plans, "the service is killed", ({ fault }) => fault?.what === "service" && fault.at >= 0 && fault.at <= 6_000);
  every(plans, "no bad answer", ({ bad }) => bad === null);
  spread(plans.map(({ fault }) => fault!));
});

test("A3, C1: long: 25 rollbacks, each after another call and before the next, one call at a time, with no fault and no bad answer", async () => {
  const plans = await first("long", 500);
  every(plans, "many rollbacks", ({ action, copies, fault, bad, close }) => action === "many" && copies === 0 && fault === null && bad === null && close === "told");
  every(plans, "one call at a time", ({ calls }) => calls.every(({ beside }) => beside === undefined));
  // Counted from 1 there are as many places as calls less one, and from 0 one less at the end.
  every(plans, "25 rising numbers of calls, and a call after the last", ({ point, calls }) => Array.isArray(point) && point.length === 25 && point.every((call, index) => Number.isInteger(call) && call > (index === 0 ? -1 : point[index - 1]!) && call < calls.length));
  assert.ok(new Set(plans.map(({ calls }) => calls.length)).size > 10, "the number of calls is drawn");
  assert.ok(new Set(plans.map(({ point }) => String(point))).size > 400, "the points are drawn");
});

// Runs

test("A3: killed plays one at a time, whatever is asked for", async () => {
  const world = new Made();
  world.before = turn;
  await world.run({ part: "killed", together: 3 });
  assert.deepEqual([world.most, world.started], [1, numbers(5)]);
});

test("A3: the three parts go into one campaign, one after the other, and pass the recount together", async () => {
  const world = new Made();
  for (const part of ["fresh", "killed", "long"] as const) await world.run({ part, runs: 2 });
  assert.deepEqual(readdirSync(world.out).sort(), ["fresh", "killed", "long"]);
  await world.passes();
});
test("C14: a long life that fails after 12 rollbacks keeps its 12 checks", async () => {
  const world = new Made();
  world.then = ({ number }, nth) => { if (number === 1 && nth === 12) throw new Error("no room"); };
  const [first, second] = linesOf(await world.run({ part: "long", runs: 2 }));
  assert.deepEqual([first!.status, first!.checks.length, second!.status, second!.checks.length], ["void", 12, "played", rollbacks]);
  await world.passes();
});

test("A14: a long life with one wrong check keeps all of its recording, and one that is right keeps none", async () => {
  const world = new Made();
  world.found = (good, { number }, nth) => (number === 2 && nth === 13 ? { ...good, count: 5 } : good);
  const folder = await world.run({ part: "long", runs: 3 });
  assert.deepEqual([raws(folder), readdirSync(join(folder, "raw/2")).filter((name) => /^(report|receipts)-\d+\./.test(name)).length], [[2], 2 * rollbacks]);
  await world.passes(1);
});

test("C18: a long life that isn't kept is moved to `rest`, and the recount compares it there", async () => {
  const world = new Made(), rest = `${world.out}-rest`;
  await world.run({ part: "long", runs: 2, rest });
  assert.deepEqual(readdirSync(join(rest, "long")).sort(), ["1", "2"]);
  await world.passes(0, rest);
  writeFileSync(join(rest, "long/2/report-25.json"), "{}\n");
  await assert.rejects(world.passes(0, rest));
});

// Recounts

test("C14: a long life that was void after some checks has these checks and no fault", async () => {
  const { recount, part } = await campaign({ part: "long", runs: 2, found: { 2: (good) => good }, voids: { 2: "no room" } });
  passes(recount());
  writeFileSync(join(part, "raw/2/report-1.json"), "{}\n");
  assert.ok(recount().faults.length > 0, "its recording is compared too");
});
test("A16: each part has its own counts, and a run played again beside them changes nothing", async () => {
  const { recount, folder } = await campaign({ runs: 3 }), planOf = await loadPlanOf();
  written(folder, planOf, { part: "killed", runs: 4, voids: { 2: "no room" } });
  written(folder, planOf, { part: "long", runs: 2 });
  mkdirSync(join(folder, "again-2"));
  writeFileSync(join(folder, "again-2/report.json"), "{}\n");
  const text = passes(recount());
  assert.deepEqual([counted(text, "fresh"), counted(text, "killed"), counted(text, "long")].map(({ right, voids }) => [right, voids]), [[3, 0], [3, 1], [2 * rollbacks, 0]]);
  assert.match(text, /checks/, "it says that these are checks, not runs");
});
test("A16: one check that is wrong in a long life is one wrong, and its other checks are right", async () => {
  const { recount } = await campaign({ part: "long", runs: 2, found: { 2: (good, nth) => (nth === 13 ? { ...good, count: 5 } : good) } }), { text, wrong, faults } = recount();
  assert.deepEqual([wrong, faults, counted(text, "long")], [1, [], { right: 2 * rollbacks - 1, wrong: 1, unverified: 0, voids: 0 }], text);
});
for (const file of ["report-7.json", "receipts-7.jsonl"]) {
  test(`A15: a ${file} that was changed in a long life is a fault`, async () => {
    const { recount, part } = await campaign({ part: "long", runs: 1 }, () => true);
    passes(recount());
    writeFileSync(join(part, "raw/1", file), "{}\n");
    assert.ok(recount().faults.length > 0);
  });
}
test("A15: a check that was removed from a long life is a fault", async () => {
  const { recount, part } = await campaign({ part: "long", runs: 1 }), lines = linesOf(part);
  lines[0]!.checks.splice(6, 1);
  write(part, lines);
  assert.ok(recount().faults.length > 0);
});
test("A16: a fault in one part is found whatever the others are", async () => {
  for (const part of ["fresh", "killed", "long"] as const) {
    const { recount, folder } = await campaign({ runs: 2 }), planOf = await loadPlanOf();
    for (const other of ["killed", "long"] as const) written(folder, planOf, { part: other, runs: 2 });
    passes(recount());
    edit(join(folder, part, "end.json"), (end) => { end.played = 3; });
    assert.ok(recount().faults.length > 0, part);
  }
});
