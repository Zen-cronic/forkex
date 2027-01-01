// What counts as played: a kill only when it is confirmed, a close only when it was seen after the machine last went on, and no
// step once the time of the run is over.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { recount } from "../scripts/recount.ts";
import * as live from "../src/live/campaign.ts";
import type { Check, Line } from "../src/live/plan.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-kills-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("a kill that Virtax refuses is no kill, and the run is void after its comparison, though the machine is stopped later", async () => {
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", struck: { isStruck: boolean; isKilled: boolean }[] = [];
  await live.campaign({ part: "fresh", seed: "s", runs: 2, together: 1, out: scratch }, {
    now: () => 0, load: () => 1, commit: "c", virtax: "0.1.26",
    play: async ({ number, point }, folder, check) => {
      const kills = new live.Kills(), one = { isStruck: false, isKilled: false, phase: "running" };
      struck.push(one);
      let isRefusing = number === 2;
      const stop = async (): Promise<void> => { if (isRefusing) throw new Error("the worker is busy"); one.phase = "stopped"; };
      await kills.kill(one, stop);
      isRefusing = false;
      await live.standStill({ list: async () => [{ id: "mch_a", phase: one.phase }], stop, isClosed: () => false, pause: 0 });
      for (const file of ["report.json", "receipts.jsonl"]) writeFileSync(join(folder, file), "");
      check({ where: typeof point === "number" ? ["between"] : ["between", "between"], verdict: "VERIFIED", count: 0, kinds: [], ledger: [], receipts: [], undone: [], machines: [], simple: { last: 0, spans: 0 }, sha256: { report: empty, receipts: empty } } satisfies Check);
      kills.confirm();
    },
  });
  const [first, second] = gunzipSync(readFileSync(join(scratch, "fresh/runs.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
  assert.deepEqual(struck.map(({ isStruck, isKilled }) => [isStruck, isKilled]), [[true, true], [true, false]]);
  assert.deepEqual([first!.status, second!.status, second!.checks.length, recount(scratch).faults], ["played", "void", 1, []]);
  assert.match((second as { reason: string }).reason, /kill was not confirmed.*the worker is busy/);
});

test("a machine that closes twice has closed the second time only when that was seen", async () => {
  const one: { done?: { phase: string; nth: number } } = {}, close = (states: string[], nth: number, isOver = (): boolean => false): Promise<boolean> => live.untilClosed(one, async () => ({ phase: states.shift() ?? "closing", nth }), isOver, 0);
  assert.equal(await close(["running", "closing", "done"], 1), true);
  await live.resume(one, async () => assert.equal(one.done, undefined, "forgotten before it goes on"));
  const second = ["closing", "closing", "done"];
  assert.equal(await close(second, 2), true);
  assert.deepEqual([second.length, one.done?.nth], [0, 2]);

  await live.resume(one, async () => {});
  let looks = 0;
  assert.equal(await close([], 3, () => ++looks > 3), false, "the first two closes say nothing of the third");
  assert.equal(one.done, undefined);
});

test("a point that is ready only after the time of the run is the last thing that was done", async () => {
  let now = 0;
  await assert.rejects(live.rollBackEach(0, 2, { onward: () => live.inTime(100, now), point: async () => { now = 101; return 0; }, close: async () => assert.fail("it was told to close"), replace: async () => assert.fail("it was replaced") }), live.CutShort);
});
