// How a campaign plays its numbers, against a made-up world: when it starts and stops, what it writes down, and which recordings it keeps.
// These are for the part `fresh`. What `killed` and `long` have beside it is in campaign-killed-long.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { edit, kept, linesOf, right, type Found, type Line, type Plan } from "./campaign-files.ts";
import { all, begun, ending, Made, numbers, playsItsPlans, playsOneAgain, raws, read, scratch, turn, until } from "./campaign-world.ts";

playsItsPlans("fresh");
playsOneAgain("fresh");

test("A13: plan.json is there before the first run and stays as it was, and runs.jsonl grows until it is packed at the end", async () => {
  const world = new Made(), seen: string[] = [], had: number[] = [], folder = join(world.out, "fresh");
  world.before = () => {
    seen.push(readFileSync(join(folder, "plan.json"), "utf8"));
    had.push(existsSync(join(folder, "runs.jsonl")) ? readFileSync(join(folder, "runs.jsonl"), "utf8").split("\n").filter(Boolean).length : 0);
    assert.ok(!existsSync(join(folder, "end.json")) && !existsSync(join(folder, "runs.jsonl.gz")), "it hasn't ended");
    world.time += 4_500;
  };
  await world.run({ runs: 4, until: begun + 3_600_000 });
  assert.equal(new Set([...seen, readFileSync(join(folder, "plan.json"), "utf8")]).size, 1);
  assert.deepEqual(JSON.parse(seen[0]!), { seed: "a seed", part: "fresh", runs: 4, until: new Date(begun + 3_600_000).toISOString(), commit: world.commit, virtax: "0.1.26", started: new Date(begun).toISOString(), lead: 40 });
  assert.deepEqual(had, [0, 1, 2, 3], "each line is on the disk before the next run starts");
  assert.deepEqual([existsSync(join(folder, "runs.jsonl")), existsSync(join(folder, "runs.jsonl.gz"))], [false, true]);
  assert.deepEqual(linesOf(folder).map(({ seconds, load }) => [seconds, load]), Array(4).fill([4.5, 3.25]));
  assert.equal(read(folder, "end.json").ended, new Date(begun + 18_000).toISOString());
});
test("A13: without a time to stop at, plan.json says null", async () => {
  assert.equal(read(await new Made().run({ runs: 1 }), "plan.json").until, null);
});

// When it stops

test("A2: it starts no run once the time is reached, and says so", async () => {
  const world = new Made();
  world.before = () => { world.time += 1_000; };
  const folder = await world.run({ runs: 10, until: begun + 3_000 });
  assert.deepEqual(world.started, [1, 2, 3], "at exactly the time none starts any more");
  assert.deepEqual([read(folder, "end.json").by, read(folder, "end.json").played, linesOf(folder).length, read(folder, "plan.json").runs], ["time", 3, 3, 10]);
  await world.passes();
});
test("A2: when the time is reached, the runs under way still end and are written down", async () => {
  const world = new Made();
  world.holds = true;
  const over = world.run({ runs: 10, until: begun + 1_000, together: 3 });
  await until("three are under way", () => world.started.length === 3);
  world.time = begun + 60_000;
  let ended = false;
  void over.then(() => { ended = true; }, () => { ended = true; });
  for (const number of [2, 3]) await world.end(number);
  for (let n = 0; n < 50; n++) await turn();
  assert.ok(!ended, "it waits for number 1");
  await world.end(1);
  const folder = await ending(over);
  assert.deepEqual([world.started, linesOf(folder).map(({ number }) => number), read(folder, "end.json").by, read(folder, "end.json").played], [[1, 2, 3], [1, 2, 3], "time", 3]);
  await world.passes();
});
test("A2: when all are played, it stopped for that and not for the time that has passed since", async () => {
  const world = new Made();
  world.before = ({ number }) => { if (number === 3) world.time += 60_000; };
  const folder = await world.run({ runs: 3, until: begun + 1_000 });
  assert.deepEqual([read(folder, "end.json").by, read(folder, "end.json").played], ["runs", 3]);
});
test("A2 (derived): a time that is past already ends it with nothing played, in files that say so", async () => {
  const world = new Made(), folder = await world.run({ until: begun });
  assert.deepEqual([world.started, read(folder, "end.json").by, read(folder, "end.json").played, linesOf(folder)], [[], "time", 0, []]);
});

test("C22: once it is told to stop no run starts, those under way end, and end.json says that it was asked", async () => {
  const world = new Made(), stop = new AbortController();
  world.holds = true;
  const over = world.run({ runs: 10, together: 3, signal: stop.signal });
  await until("three are under way", () => world.started.length === 3);
  await world.end(2);
  await until("number 4 is under way", () => world.started.length === 4);
  stop.abort();
  // If more were started all the same, they end by themselves.
  world.holds = false;
  for (const number of [4, 1, 3]) await world.end(number);
  const folder = await ending(over);
  assert.deepEqual([world.started, linesOf(folder).map(({ number, status }) => [number, status]), read(folder, "end.json").by, read(folder, "end.json").played], [numbers(4), numbers(4).map((number) => [number, "played"]), "asked", 4]);
  await world.passes();
});
test("C22 (derived): told to stop before it began, it plays nothing", async () => {
  const world = new Made(), folder = await world.run({ signal: AbortSignal.abort() });
  assert.deepEqual([world.started, read(folder, "end.json").by, read(folder, "end.json").played], [[], "asked", 0]);
});

const wrongs: Record<string, (good: Found) => Found> = {
  "an ID more in the receipts": (good) => ({ ...good, receipts: [...good.receipts, "msg_more"] }), "a wrong count": (good) => ({ ...good, count: 3 }), "a wrong undone list": (good) => ({ ...good, undone: [] }),
  "an operation without an ID": (good) => ({ ...good, ledger: [null, ...good.ledger.slice(1)] }), "a refused list and a wrong count": (good) => ({ ...good, count: 5, undone: null }),
};
for (const [what, change] of Object.entries(wrongs)) {
  test(`A2, A14: it goes on after a VERIFIED run with ${what}, and keeps that recording`, async () => {
    const world = new Made();
    world.found = (good, { number }) => (number === 2 ? change(good) : good);
    const folder = await world.run();
    assert.deepEqual([world.started, raws(folder), read(folder, "end.json").by], [numbers(5), [2], "runs"]);
    assert.equal(read(folder, "raw/2/manifest.json").number, 2, "all that was recorded is kept");
    assert.ok(existsSync(join(folder, "raw/2/report.json")) && existsSync(join(folder, "raw/2/receipts.jsonl")));
    await world.passes(1);
  });
}
for (const [what, fails, says] of [
  ["throws an error", () => { throw new Error("the machine did not start"); }, /the machine did not start/], ["is rejected later", async () => { await turn(); throw new Error("no answer in 60 s"); }, /no answer in 60 s/],
  ["throws a text (derived)", () => { throw "no room"; }, /no room/], ["throws nothing at all (derived)", () => { throw undefined; }, /./],
] as const) {
  test(`A11: a run that ${what} is void with its reason, its recording is kept, and it goes on`, async () => {
    const world = new Made();
    world.before = ({ number }, folder) => {
      if (number !== 3) return;
      writeFileSync(join(folder, "begun.json"), "{}\n");
      world.time += 2_500;
      return fails();
    };
    const folder = await world.run(), line = linesOf(folder)[2] as Line;
    assert.deepEqual([world.started, raws(folder)], [numbers(5), [3]]);
    assert.deepEqual({ ...line, plan: line.plan.number, reason: "" }, { number: 3, plan: 3, status: "void", reason: "", seconds: 2.5, load: 3.25, checks: [] });
    assert.match(line.reason!, says);
    assert.ok(existsSync(join(folder, "raw/3/begun.json")));
    await world.passes();
  });
}
test("A11 (derived): a void run that recorded nothing passes the recount too, and all can be void", async () => {
  const world = new Made();
  world.before = () => { throw new Error("no room"); };
  assert.deepEqual(raws(await world.run({ together: 3 })), numbers(5));
  assert.deepEqual(linesOf(join(world.out, "fresh")).map(({ status }) => status), Array(5).fill("void"));
  await world.passes();
});
test("C14: what a run had checked before it failed stays in its void line, and a wrong check there is wrong", async () => {
  for (const wrong of [0, 1]) {
    const world = new Made();
    world.found = (good, { number }) => (number === 2 ? { ...good, count: 4 + wrong } : good);
    world.then = ({ number }) => { if (number === 2) throw new Error("no room"); };
    const folder = await world.run(), { status, checks } = linesOf(folder)[1]!;
    assert.deepEqual([status, checks.map(({ count }) => count), world.started, raws(folder)], ["void", [4 + wrong], numbers(5), [2]]);
    await world.passes(wrong);
  }
});
// What it keeps

test("A14: it keeps every 50th recording, each wrong and each void one, and no other", async () => {
  const world = new Made();
  world.found = (good, { number }) => (number === 7 ? { ...good, count: 3 } : number === 8 ? { ...good, count: 3, verdict: "UNVERIFIED", kinds: ["missed"] } : good);
  world.before = ({ number }) => { if (number === 9) throw new Error("no room"); };
  const folder = await world.run({ runs: 101, together: 3 });
  assert.deepEqual(raws(folder), [7, 9, 50, 100]);
  await world.passes(1);
});
test("C15, C16: a run whose list was refused, or in which a memory isn't known, isn't wrong, and its recording isn't kept", async () => {
  const world = new Made();
  world.found = (good, { number }) => (number === 1 ? { ...good, undone: null } : number === 2 ? { ...good, machines: good.machines.map((machine) => (machine.standing ? { ...machine, remembers: null } : machine)) } : good);
  assert.deepEqual(raws(await world.run()), []);
  await world.passes();
});
test("C18: with `rest` the other recordings are moved there, by part and number, and the recount compares them too", async () => {
  const world = new Made(), rest = `${world.out}-rest`;
  world.found = (good, { number }) => (number === 7 ? { ...good, count: 3 } : good);
  world.before = ({ number }) => { if (number === 9) throw new Error("no room"); };
  const folder = await world.run({ runs: 52, together: 3, rest });
  const had = (part: string): number[] => readdirSync(join(rest, part)).map(Number).sort((a, b) => a - b);
  assert.deepEqual([raws(folder), had("fresh")], [[7, 9, 50], numbers(52).filter((number) => ![7, 9, 50].includes(number))]);
  assert.deepEqual([read(rest, "fresh/8/manifest.json").number, readdirSync(join(rest, "fresh/8")).sort()], [8, ["manifest.json", "receipts.jsonl", "report.json"]]);
  await world.passes(1, rest);
  writeFileSync(join(rest, "fresh/8/report.json"), "{}\n");
  await assert.rejects(world.passes(1, rest));
});

// Several at once

test("A13: with 3 at once and uneven times, the next starts when one ends, and the lines are in the order of the numbers", async () => {
  const world = new Made();
  world.holds = true;
  const over = world.run({ runs: 7, together: 3 });
  await until("three are under way", () => world.started.length === 3);
  for (let n = 0; n < 50; n++) await turn();
  assert.deepEqual(world.started, [1, 2, 3], "no more than 3 at once");
  for (const [ends, started] of [[3, 4], [2, 5], [5, 6], [6, 7], [1, 7], [7, 7], [4, 7]] as const) {
    await world.end(ends);
    await until(`${started} have started after number ${ends} ended`, () => world.started.length >= started);
    for (let n = 0; n < 20; n++) await turn();
    assert.deepEqual(world.started, numbers(started), `after number ${ends} ended`);
  }
  const folder = await ending(over);
  assert.deepEqual([world.most, linesOf(folder).map(({ number, plan }) => [number, plan.number])], [3, numbers(7).map((number) => [number, number])]);
  for (const { number, checks } of linesOf(folder)) assert.deepEqual(checks[0]!.receipts, kept(join(scratch, "aside"), right({ number, part: "fresh" } as Plan), [null]).receipts, `number ${number} has its own result`);
  await world.passes();
});
// A folder that was begun, and one number again

test("A2: it refuses a part that was begun, whether it ended or not, and changes nothing in it", async () => {
  for (const unended of [false, true]) {
    const world = new Made(), folder = await world.run();
    if (unended) rmSync(join(folder, "end.json"));
    const before = all(world.out);
    world.started.length = 0;
    await assert.rejects(world.run({ seed: "another seed" }), Error);
    assert.deepEqual([world.started, all(world.out)], [[], before]);
  }
});
test("Only (derived): it works where no campaign was played, and for a number above the last", async () => {
  const world = new Made();
  mkdirSync(world.out);
  await world.run({ only: 4_000 });
  assert.deepEqual([world.started, readdirSync(world.out)], [[4_000], ["again-4000"]]);
});

// A campaign whose command died

/** The command, which reaches nothing from here: no cluster, no service and no other program. */
const command = (...args: string[]): { status: number | null; said: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", "--import", join(import.meta.dirname, "only-fake.ts"), join(import.meta.dirname, "../src/live/campaign.ts"), ...args], { encoding: "utf8", timeout: 30_000, env: { PATH: scratch, HOME: scratch, VIRTAX_API: "control.invalid" } });
  return { status, said: (stdout + stderr).slice(0, 600) };
};
/** What is there when the command dies during number 5 of 9. */
async function died(end: string): Promise<{ world: Made; folder: string }> {
  const world = new Made(), folder = await world.run({ runs: 4 }), lines = linesOf(folder);
  edit(join(folder, "plan.json"), (plan) => { plan.runs = 9; });
  for (const name of ["end.json", "runs.jsonl.gz"]) rmSync(join(folder, name));
  writeFileSync(join(folder, "runs.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join("") + end);
  mkdirSync(join(folder, "raw/5"), { recursive: true });
  writeFileSync(join(folder, "raw/5/manifest.json"), "{}\n");
  return { world, folder };
}
for (const [what, end] of [["in the middle of a line", '{"number":5,"plan":{"num'], ["between two lines", ""]] as const) {
  test(`C19: --finish ends a part whose command died ${what}, with the lines that are whole`, async () => {
    const { world, folder } = await died(end), before = readFileSync(join(folder, "plan.json"), "utf8"), { status, said } = command("--finish", "--part", "fresh", "--out", world.out);
    assert.equal(status, 0, said);
    assert.deepEqual([read(folder, "end.json").by, read(folder, "end.json").played, linesOf(folder).map(({ number }) => number)], ["broken", 4, numbers(4)]);
    assert.ok(Number.isFinite(Date.parse(read(folder, "end.json").ended)));
    assert.deepEqual([readFileSync(join(folder, "plan.json"), "utf8"), existsSync(join(folder, "runs.jsonl"))], [before, false]);
    await world.passes();
  });
}
test("C19 (derived): --finish refuses a part that ended by itself, and one that isn't there, and changes nothing", async () => {
  const world = new Made();
  await world.run();
  const before = all(world.out), ended = command("--finish", "--part", "fresh", "--out", world.out), missing = command("--finish", "--part", "killed", "--out", world.out);
  assert.ok([ended, missing].every(({ status }) => status !== null && status !== 0), `${ended.status} ${missing.status}`);
  assert.deepEqual(all(world.out), before);
});
