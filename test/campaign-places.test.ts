// Where a point fell, worked out from what two machines both remember, and the files that a campaign leaves beside its own.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Step } from "../src/guest/workload.ts";
import { campaign, finish, HelperFailed, pack, placeAfter, placeAtFreeze, placeOf } from "../src/live/campaign.ts";
import type { Check, Line } from "../src/live/plan.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-places-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let marks = 0;
/** "asks 1" is the call 1 asking. Each step gets a mark of its own. */
const steps = (...said: string[]): Step[] => said.map((one, at) => {
  const [step, call] = one.split(" ");
  return { mark: `${++marks}`, step: step as Step["step"], ...(call === undefined ? {} : { call }), at };
});
const whole = (call: number): string[] => ["asks", "entered", "read", "returned"].map((step) => `${step} ${call}`);

for (const [what, said, place] of [
  ["nothing has begun", [], "between"], ["a call asks for its number", ["asks 1"], "claim"], ["the provider has it", ["asks 1", "entered 1"], "open"], ["its end is being told", ["asks 1", "entered 1", "read 1"], "settle"],
  ["it has returned and another is to come", whole(1), "between"], ["all have returned", [...whole(1), ...whole(2)], "after"], ["the agent closes", [...whole(1), ...whole(2), "closing"], "closing"], ["it has closed", [...whole(1), ...whole(2), "closing", "closed"], "after"],
  ["one is told and another asks", ["asks 1", "entered 1", "asks 2", "read 1"], "settle"], ["one asks while the provider has another", ["asks 1", "entered 1", "asks 2"], "open"], ["it closed between two calls and went on", [...whole(1), "closing", "closed", "asks 2"], "claim"],
] as const) {
  test(`a point falls in "${place}" when ${what}`, () => { assert.equal(placeAfter(steps(...said), 2), place); });
}

test("what two machines share ends at the point, whatever each did later under the same names", () => {
  const before = steps("asks 1", "entered 1"), one = [...before, ...steps("read 1", "returned 1", ...whole(2))], other = [...before, ...steps("frozen", "read 1", "returned 1")];
  assert.equal(placeOf(one, other, 2), "open");
  assert.equal(placeOf(steps(...whole(1)), steps("frozen", ...whole(1)), 2), "between", "they share nothing, so the point is older than the first call");
  assert.deepEqual([placeOf(undefined, other, 2), placeOf(one, undefined, 2)], [null, null]);
});
test("a machine that slept says itself where it stood still, the last time that it did", () => {
  assert.equal(placeAtFreeze(steps("asks 1", "frozen", "entered 1", "read 1", "frozen", "returned 1"), 2), "settle");
  assert.equal(placeAtFreeze(steps("asks 1"), 2), null);
});

const good: Check = { where: ["between"], verdict: "VERIFIED", count: 0, kinds: [], ledger: [], receipts: [], undone: [], machines: [], simple: { last: 0, spans: 0 }, sha256: { report: "", receipts: "" } };
const world = (play: (number: number, check: (one: Check) => void) => void) => ({ play: async ({ number }: { number: number }, folder: string, check: (one: Check) => void) => { writeFileSync(join(folder, "manifest.json"), "{}\n"); play(number, check); }, now: () => 0, load: () => 1, commit: "c", virtax: "0.1.26" });
const linesIn = (folder: string): Line[] => gunzipSync(readFileSync(join(folder, "runs.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);

test("when Forkex's own helper fails, what was judged counts as played, and with nothing judged the run is void", async () => {
  const out = join(scratch, "helper");
  await campaign({ part: "fresh", seed: "s", runs: 2, together: 1, out }, world((number, check) => { if (number === 1) check(good); throw new HelperFailed("no answer"); }));
  assert.deepEqual(linesIn(join(out, "fresh")).map(({ status, helper, checks }) => [status, helper, checks.length]), [["played", "failed", 1], ["void", undefined, 0]]);
});
test("a part whose command died is ended from its whole lines", () => {
  const folder = join(scratch, "died/fresh");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "runs.jsonl"), '{"number":1}\n{"number":2}\n{"numb');
  finish(folder, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, "end.json"), "utf8")), { ended: "1970-01-01T00:00:00.000Z", by: "broken", played: 2 });
  assert.deepEqual([linesIn(folder).length, existsSync(join(folder, "runs.jsonl"))], [2, false]);
  assert.throws(() => finish(folder), /ended by itself/);
});
test("the rest is packed into one archive, with its SHA-256 beside it", async () => {
  const rest = join(scratch, "pack/rest");
  mkdirSync(join(rest, "fresh/1"), { recursive: true });
  writeFileSync(join(rest, "fresh/1/report.json"), "{}\n");
  const said = await pack(rest), file = join(scratch, "pack", said.name);
  assert.equal(said.sha256, createHash("sha256").update(readFileSync(file)).digest("hex"));
  assert.deepEqual(JSON.parse(readFileSync(join(scratch, "pack/archive.json"), "utf8")), said);
  assert.match(execFileSync("tar", ["-tzf", file], { encoding: "utf8" }), /rest\/fresh\/1\/report\.json/);
});
