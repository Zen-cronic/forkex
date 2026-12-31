// How a campaign plays its numbers, against a made-up world: when it starts and stops, what it writes down, and which recordings it keeps.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kept, linesOf, loadCampaign, loadPlanOf, loadRecount, placesOf, right, rollbacks, type Check, type Found, type Line, type Part, type Plan, type World } from "./campaign-files.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-campaign-")), begun = Date.parse("2026-12-31T23:30:00.000Z");
after(() => rmSync(scratch, { recursive: true, force: true }));
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const until = async (what: string, done: () => boolean): Promise<void> => {
  for (let n = 0; n < 20_000 && !done(); n++) await turn();
  assert.ok(done(), `it never came to this: ${what}`);
};
let made = 0;

/** A world that plays nothing: each run ends at once with what `found` makes of a right one, unless `held` keeps it. */
class Made implements World {
  readonly commit = "c".repeat(40);
  readonly virtax = "0.1.26";
  readonly out = join(scratch, `campaign-${++made}`);
  time = begun;
  readonly started: number[] = [];
  readonly folders: string[] = [];
  readonly plans: Plan[] = [];
  under = 0;
  most = 0;
  found: (good: Found, plan: Plan, nth: number) => Found = (good) => good;
  before: (plan: Plan, folder: string) => unknown = () => {};
  readonly #held = new Map<number, () => void>();
  holds = false;
  now = (): number => this.time;
  load = (): number => 3.25;
  play = async (plan: Plan, folder: string): Promise<{ checks: Check[] }> => {
    this.started.push(plan.number);
    this.folders.push(folder);
    this.plans.push(structuredClone(plan));
    this.most = Math.max(this.most, ++this.under);
    try {
      assert.deepEqual(readdirSync(folder), [], "the folder is there and empty");
      if (this.holds) await new Promise<void>((resolve) => this.#held.set(plan.number, resolve));
      await this.before(plan, folder);
      writeFileSync(join(folder, "manifest.json"), `${JSON.stringify({ number: plan.number })}\n`);
      if (plan.part !== "long") return { checks: [kept(folder, this.found(right(plan), plan, 1), placesOf(plan))] };
      return { checks: Array.from({ length: rollbacks }, (_, index) => kept(folder, this.found(right(plan, index + 1), plan, index + 1), ["between"], index + 1)) };
    } finally { this.under--; }
  };
  /** Lets this run end. */
  async end(number: number): Promise<void> {
    await until(`number ${number} is under way`, () => this.#held.has(number));
    const under = this.under;
    this.#held.get(number)!();
    this.#held.delete(number);
    await until(`number ${number} has ended`, () => this.under !== under || this.started.length > number);
    for (let n = 0; n < 20; n++) await turn();
  }
  async run(options: { part?: Part; runs?: number; until?: number; together?: number; seed?: string; only?: number } = {}): Promise<string> {
    const campaign = await loadCampaign(), { part = "fresh" } = options;
    await campaign({ part, seed: "a seed", runs: 5, together: 1, out: this.out, ...options }, this);
    return join(this.out, part);
  }
  async passes(wrong = 0): Promise<string> {
    const { text, wrong: found, faults } = (await loadRecount())(this.out);
    assert.deepEqual([found, faults], [wrong, []], text.slice(0, 600));
    return text;
  }
}
const read = (...path: string[]): any => JSON.parse(readFileSync(join(...path), "utf8"));
const numbers = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
const raws = (part: string): number[] => (existsSync(join(part, "raw")) ? readdirSync(join(part, "raw")).map(Number).sort((a, b) => a - b) : []);
/** All files under a folder, with what is in them. */
const all = (folder: string): Record<string, string> => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => [join(one.parentPath, one.name), readFileSync(join(one.parentPath, one.name)).toString("base64")]));

for (const part of ["fresh", "killed", "long"] as const) {
  test(`A2: ${part}: it plays the plans of its seed in order, stops at N, and its files pass the recount`, async () => {
    const world = new Made(), planOf = await loadPlanOf(), folder = await world.run({ part, runs: 6 });
    assert.deepEqual(world.started, numbers(6));
    assert.deepEqual(world.plans, numbers(6).map((number) => planOf("a seed", part, number)));
    assert.equal(new Set(world.folders).size, 6, "each has a folder of its own");
    const lines = linesOf(folder);
    assert.deepEqual(lines.map(({ number, status, plan }) => [number, status, plan]), world.plans.map((plan) => [plan.number, "played", plan]));
    assert.deepEqual(lines.map(({ checks }) => checks!.length), Array(6).fill(part === "long" ? rollbacks : 1));
    assert.deepEqual(read(folder, "end.json"), { ended: new Date(begun).toISOString(), by: "runs", played: 6, archive: read(folder, "end.json").archive });
    await world.passes();
  });
}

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
  assert.deepEqual(JSON.parse(seen[0]!), { seed: "a seed", part: "fresh", runs: 4, until: new Date(begun + 3_600_000).toISOString(), commit: world.commit, virtax: "0.1.26", started: new Date(begun).toISOString() });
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
  assert.ok(!ended, "it waits for number 1");
  await world.end(1);
  const folder = await over;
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

const wrongs: Record<string, (good: Found) => Found> = {
  "an ID more in the receipts": (good) => ({ ...good, receipts: [...good.receipts, "msg_more"] }), "a wrong count": (good) => ({ ...good, count: 3 }), "a wrong undone list": (good) => ({ ...good, undone: [] }),
  "an operation without an ID": (good) => ({ ...good, ledger: [null, ...good.ledger.slice(1)] }), "a standing machine that couldn't be asked": (good) => ({ ...good, machines: good.machines.map((machine) => (machine.standing ? { ...machine, remembers: null } : machine)) }),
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
    assert.deepEqual({ ...line, plan: line.plan.number, reason: "" }, { number: 3, plan: 3, status: "void", reason: "", seconds: 2.5, load: 3.25 });
    assert.match(line.reason!, says);
    assert.ok(existsSync(join(folder, "raw/3/begun.json")));
    assert.match(await world.passes(), /\b1 void\b/);
  });
}
test("A11 (derived): a void run that recorded nothing passes the recount too, and all can be void", async () => {
  const world = new Made();
  world.before = () => { throw new Error("no room"); };
  assert.deepEqual(raws(await world.run({ together: 3 })), numbers(5));
  assert.match(await world.passes(), /\b5 void\b/);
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
test("A14: a long life with one wrong check keeps all of its recording, and one that is right keeps none", async () => {
  const world = new Made();
  world.found = (good, { number }, nth) => (number === 2 && nth === 13 ? { ...good, count: 5 } : good);
  const folder = await world.run({ part: "long", runs: 3 });
  assert.deepEqual([raws(folder), readdirSync(join(folder, "raw/2")).filter((name) => /^(report|receipts)-\d+\./.test(name)).length], [[2], 2 * rollbacks]);
  await world.passes(1);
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
    assert.deepEqual(world.started, numbers(started), `after number ${ends} ended`);
  }
  const folder = await over;
  assert.deepEqual([world.most, linesOf(folder).map(({ number, plan }) => [number, plan.number])], [3, numbers(7).map((number) => [number, number])]);
  for (const { number, checks } of linesOf(folder)) assert.deepEqual(checks![0]!.receipts, kept(join(scratch, "aside"), right({ number, part: "fresh" } as Plan), [null]).receipts, `number ${number} has its own result`);
  await world.passes();
});
test("A3: killed plays one at a time, whatever is asked for", async () => {
  const world = new Made();
  world.before = turn;
  await world.run({ part: "killed", together: 3 });
  assert.deepEqual([world.most, world.started], [1, numbers(5)]);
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
test("A3: the three parts go into one campaign, one after the other, and pass the recount together", async () => {
  const world = new Made();
  for (const part of ["fresh", "killed", "long"] as const) await world.run({ part, runs: 2 });
  assert.deepEqual(readdirSync(world.out).sort(), ["fresh", "killed", "long"]);
  await world.passes();
});
for (const part of ["fresh", "killed", "long"] as const) {
  test(`Only: one number of ${part} is played again beside the campaign, with the same plan, and nothing else changes`, async () => {
    const world = new Made(), planOf = await loadPlanOf();
    await world.run({ part, runs: 4 });
    const before = all(world.out);
    world.started.length = world.plans.length = 0;
    await world.run({ part, runs: 4, only: 3 });
    assert.deepEqual([world.started, world.plans], [[3], [planOf("a seed", part, 3)]]);
    const after = all(world.out), again = join(world.out, "again-3");
    assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([path]) => !path.startsWith(`${again}/`))), before);
    assert.ok(Object.keys(after).some((path) => path.startsWith(again) && path.endsWith("manifest.json")), "its recording is kept, though it is right");
    await world.passes();
  });
}
test("Only (derived): it works where no campaign was played, and for a number above the last", async () => {
  const world = new Made();
  mkdirSync(world.out);
  await world.run({ only: 4_000 });
  assert.deepEqual([world.started, readdirSync(world.out)], [[4_000], ["again-4000"]]);
});
