// A made-up world for the tests of a campaign, and the two tests that each of its parts has to pass.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kept, linesOf, loadCampaign, loadPlanOf, loadRecount, placesOf, right, rollbacks, type Check, type Found, type Part, type Plan, type World } from "./campaign-files.ts";

export const scratch = mkdtempSync(join(tmpdir(), "forkex-campaign-")), begun = Date.parse("2026-12-31T23:30:00.000Z");
after(() => rmSync(scratch, { recursive: true, force: true }));
export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Goes on at once when it is so. The 10 s are only for a campaign that never comes to it. */
export const until = async (what: string, done: () => boolean): Promise<void> => {
  for (const late = performance.now() + 10_000; !done() && performance.now() < late;) await turn();
  assert.ok(done(), `it never came to this: ${what}`);
};
export const ending = async <Thing>(work: Promise<Thing>): Promise<Thing> => {
  let over = false;
  work.then(() => { over = true; }, () => { over = true; });
  await until("the campaign ends", () => over);
  return work;
};
let made = 0;

/** A world that plays nothing: each run ends at once with what `found` makes of a right one, unless `held` keeps it. */
export class Made implements World {
  readonly commit = "c".repeat(40);
  readonly virtax = "0.1.26";
  readonly out = join(scratch, `campaign-${++made}`);
  time = begun;
  readonly started: number[] = [];
  readonly ended: number[] = [];
  readonly folders: string[] = [];
  readonly plans: Plan[] = [];
  under = 0;
  most = 0;
  found: (good: Found, plan: Plan, nth: number) => Found = (good) => good;
  before: (plan: Plan, folder: string) => unknown = () => {};
  /** After this check was handed over. */
  then: (plan: Plan, nth: number) => unknown = () => {};
  readonly #held = new Map<number, () => void>();
  holds = false;
  now = (): number => this.time;
  load = (): number => 3.25;
  play = async (plan: Plan, folder: string, check: (one: Check) => void): Promise<unknown> => {
    this.started.push(plan.number);
    this.folders.push(folder);
    this.plans.push(structuredClone(plan));
    this.most = Math.max(this.most, ++this.under);
    try {
      assert.deepEqual(readdirSync(folder), [], "the folder is there and empty");
      if (this.holds) await new Promise<void>((resolve) => this.#held.set(plan.number, resolve));
      await this.before(plan, folder);
      writeFileSync(join(folder, "manifest.json"), `${JSON.stringify({ number: plan.number })}\n`);
      const long = plan.part === "long";
      for (let nth = 1; nth <= (long ? rollbacks : 1); nth++) {
        check(kept(folder, this.found(right(plan, nth), plan, nth), long ? ["between"] : placesOf(plan), long ? nth : undefined));
        await this.then(plan, nth);
      }
      // What it gives back means nothing.
      return { checks: [] };
    } finally {
      this.under--;
      this.ended.push(plan.number);
    }
  };
  /** Lets this run end. */
  async end(number: number): Promise<void> {
    await until(`number ${number} is under way`, () => this.#held.has(number));
    this.#held.get(number)!();
    this.#held.delete(number);
    await until(`number ${number} has ended`, () => this.ended.includes(number));
  }
  async run(options: { part?: Part; runs?: number; until?: number; together?: number; seed?: string; only?: number; rest?: string; signal?: AbortSignal } = {}): Promise<string> {
    const campaign = await loadCampaign(), { part = "fresh" } = options;
    await campaign({ part, seed: "a seed", runs: 5, together: 1, out: this.out, lead: 40, ...options }, this);
    return join(this.out, part);
  }
  async passes(wrong = 0, raw?: string): Promise<void> {
    const { text, wrong: found, faults } = (await loadRecount())(this.out, raw === undefined ? {} : { raw });
    assert.deepEqual([found, faults], [wrong, []], text.slice(0, 600));
  }
}
export const read = (...path: string[]): any => JSON.parse(readFileSync(join(...path), "utf8"));
export const numbers = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
export const raws = (part: string): number[] => (existsSync(join(part, "raw")) ? readdirSync(join(part, "raw")).map(Number).sort((a, b) => a - b) : []);
/** All files under a folder, with what is in them. */
export const all = (folder: string): Record<string, string> => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => [join(one.parentPath, one.name), readFileSync(join(one.parentPath, one.name)).toString("base64")]));

export function playsItsPlans(part: Part): void {
  test(`A2: ${part}: it plays the plans of its seed in order, stops at N, and its files pass the recount`, async () => {
    const world = new Made(), planOf = await loadPlanOf(), folder = await world.run({ part, runs: 6 });
    assert.deepEqual(world.started, numbers(6));
    assert.deepEqual(world.plans, numbers(6).map((number) => planOf("a seed", part, number)));
    assert.equal(new Set(world.folders).size, 6, "each has a folder of its own");
    const lines = linesOf(folder);
    assert.deepEqual(lines.map(({ number, status, plan }) => [number, status, plan]), world.plans.map((plan) => [plan.number, "played", plan]));
    assert.deepEqual(lines.map(({ checks }) => checks.length), Array(6).fill(part === "long" ? rollbacks : 1));
    assert.deepEqual(read(folder, "end.json"), { ended: new Date(begun).toISOString(), by: "runs", played: 6 });
    await world.passes();
  });
}

export function playsOneAgain(part: Part): void {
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
