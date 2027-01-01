// What a campaign must not lose, and what the recount must not let pass: a comparison, a recording, a line, a number.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { recount } from "../scripts/recount.ts";
import { campaign, handOver, mostOf, type Hand } from "../src/live/campaign.ts";
import { planOf, playCalls, type Call, type Check, type Line, type Plan } from "../src/live/plan.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-safety-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/** A check of a run without a call. */
const good = ({ point }: Plan, over: Partial<Check> = {}): Check => ({
  where: typeof point === "number" ? ["between"] : point.map(() => "between"), verdict: "VERIFIED", count: 0, kinds: [], ledger: [], receipts: [], undone: [],
  machines: [{ id: "mch_a", standing: true, remembers: [] }], simple: { last: 0, spans: 0 }, sha256: { report: empty, receipts: empty }, ...over,
});
const record = (folder: string): void => { for (const file of ["report.json", "receipts.jsonl"]) writeFileSync(join(folder, file), ""); };
type Play = (plan: Plan, folder: string, check: Hand) => unknown;
const right: Play = (plan, folder, check) => { record(folder); check(good(plan)); };
async function played(play: Play, options: Partial<Parameters<typeof campaign>[0]> = {}): Promise<string> {
  const out = options.out ?? join(scratch, `${++made}`);
  await campaign({ part: "fresh", seed: "s", runs: 3, together: 1, out, ...options }, { play: async (...given) => play(...given), now: () => 1_000, load: () => 1, commit: "c", virtax: "0.1.26" });
  return out;
}
const linesOf = (out: string): Line[] => gunzipSync(readFileSync(join(out, "fresh/runs.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
const write = (out: string, lines: readonly Line[]): void => writeFileSync(join(out, "fresh/runs.jsonl.gz"), gzipSync(lines.map((line) => `${JSON.stringify(line)}\n`).join("")));

// The comparison

test("a check is handed over before the traces are read, and stays when they can't be", async () => {
  const handed: Check[] = [], one = good(planOf("s", "fresh", 1), { simple: { last: 0, spans: null } });
  const why = await handOver((check) => void handed.push(check), one, undefined, async () => { assert.equal(handed.length, 1); throw new Error("forkex answered 500"); });
  assert.match(why!, /answered 500/);
  assert.deepEqual([handed.length, handed[0]!.simple], [1, { last: 0, spans: null }]);
  assert.equal(await handOver(() => {}, one, undefined, async () => 4), undefined);
  assert.equal(one.simple.spans, 4);
});
test("a wrong check stays wrong when the run fails after it, and when its spans are not known", async () => {
  const out = await played((plan, folder, check) => { record(folder); check(good(plan, { count: 1, simple: { last: 0, spans: null } })); if (plan.number === 2) throw new Error("no traces"); });
  const { wrong, faults, text } = recount(out);
  assert.deepEqual([wrong, faults], [3, []], text);
  assert.match(text, /not known 2 times|not known 3 times/);
});
test("when Forkex's own helper failed, the line says so, whether the run was played or is void", async () => {
  const out = await played((plan, folder, check) => { record(folder); check(good(plan), plan.number === 1 ? undefined : { helper: "failed" }); if (plan.number === 3) throw new Error("it ended early"); });
  assert.deepEqual(linesOf(out).map(({ status, helper, checks }) => [status, helper, checks.length]), [["played", undefined, 1], ["played", "failed", 1], ["void", "failed", 1]]);
  assert.deepEqual(recount(out).faults, []);
});

// The files that the recount takes

for (const file of ["end.json", "plan.json"]) for (const text of ["null", "[]", "{}", '"text"', "7"]) {
  test(`${file} with ${text} in it is a fault, also with a line removed`, async () => {
    const out = await played(right);
    assert.deepEqual(recount(out).faults, []);
    write(out, linesOf(out).slice(0, -1));
    writeFileSync(join(out, "fresh", file), text);
    const { faults } = recount(out);
    assert.ok(faults.some((fault) => fault.includes(file)), faults.join("\n"));
  });
}
test("with --raw each recording has to be somewhere, and one of another number doesn't stand for it", async () => {
  const rest = join(scratch, `${++made}`), out = await played(right, { rest }), other = join(scratch, `${++made}`);
  assert.deepEqual(recount(out, { raw: rest }).faults, []);
  mkdirSync(join(other, "fresh/999"), { recursive: true });
  assert.equal(recount(out, { raw: other }).faults.length, 3);
  rmSync(join(rest, "fresh/2"), { recursive: true });
  assert.equal(recount(out, { raw: rest }).faults.length, 1);
});
test("each number is printed, for a void run beside its reason, and however many ended UNVERIFIED", async () => {
  const out = await played((plan, folder, check) => { if (plan.number > 57) throw new Error("no room"); record(folder); check(good(plan, { verdict: "UNVERIFIED", kinds: ["missed"], undone: null })); }, { runs: 60 }), { text } = recount(out);
  assert.match(text, /void 3, number 58, 59, 60: .*no room/);
  const plain = Array.from({ length: 57 }, (_, index) => index + 1).filter((number) => { const { fault, bad } = planOf("s", "fresh", number); return fault === null && bad === null; });
  assert.ok(plain.length > 30);
  assert.ok(text.includes(`no point during a call: number ${plain.join(", ")}\n`), text);
});

// Recordings that were there before

test("a folder with recordings of an earlier campaign is refused, and they stay", async () => {
  const out = join(scratch, `${++made}`), old = join(out, "fresh/raw/1/old.json");
  mkdirSync(join(out, "fresh/raw/1"), { recursive: true });
  writeFileSync(old, "{}\n");
  await assert.rejects(played(right, { out }), /has files in it already/);
  assert.equal(readFileSync(old, "utf8"), "{}\n");
});
test("a recording that turns up while the campaign plays is never written to, moved or removed", async () => {
  const out = join(scratch, `${++made}`), old = join(out, "fresh/raw/2");
  await played((plan, folder, check) => { right(plan, folder, check); if (plan.number === 1) { mkdirSync(old); writeFileSync(join(old, "old.json"), "{}\n"); } }, { out });
  assert.deepEqual([existsSync(join(old, "old.json")), existsSync(join(old, "void.json"))], [true, false]);
  assert.deepEqual(linesOf(out).map(({ status }) => status), ["played", "void", "played"]);
});

// When it stops

test("one number again is not played once it was asked to stop, or after its time", async () => {
  for (const options of [{ signal: AbortSignal.abort() }, { until: 1_000 }]) {
    const out = await played(() => assert.fail("it played"), { only: 1, ...options });
    assert.ok(!existsSync(out));
  }
});
test("asked to stop during the last runs, it says so, though all were played", async () => {
  const stop = new AbortController(), out = await played((...given) => { if (given[0].number === 3) stop.abort(); return right(...given); }, { signal: stop.signal });
  assert.deepEqual([JSON.parse(readFileSync(join(out, "fresh/end.json"), "utf8")), recount(out).faults], [{ ended: "1970-01-01T00:00:01.000Z", by: "asked", played: 3 }, []]);
});

test("the time of a run is one for all its machines, and long enough for what they do one after the other", () => {
  const plan = { fault: null, bad: null, copies: 0, calls: [] as Call[], number: 1, part: "fresh" as const, close: "told" as const };
  assert.equal(mostOf({ ...plan, action: "sleep", point: 0.5 }, 1_000), 61_000);
  assert.equal(mostOf({ ...plan, action: "once", point: 0.25 }, 1_000), 61_750);
  assert.equal(mostOf({ ...plan, action: "twice", point: [0.5, 0.5] }, 1_000), 61_750);
  assert.equal(mostOf({ ...plan, action: "once", point: 0, fault: { what: "copy", at: 6_000 } }, 1_000), 68_000);
});

// The agent's schedule, with a clock that a test sets

test("never more than three calls are under way, though each takes longer than was planned", async () => {
  let under = 0, most = 0, begun = 0;
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms / 10));
  const play = (calls: readonly Call[]): Promise<void> => playCalls(calls, { wait, before: async () => {}, call: async (nth) => { begun++; most = Math.max(most, ++under); await wait(calls[nth]!.takes + 60); under--; } });
  // Four begin within 22 ms in this one.
  const { calls } = planOf("s", "fresh", 50);
  await play(calls);
  await play([{ after: 0, takes: 20 }, ...Array.from({ length: 6 }, (): Call => ({ after: 1, takes: 20, beside: true }))]);
  assert.deepEqual([most, under, begun], [3, 0, calls.length + 7]);
});
test("a call that is beside none begins after the one before has ended, and each pause is kept", async () => {
  const said: string[] = [];
  await playCalls([{ after: 0, takes: 5 }, { after: 7, takes: 0, beside: true }, { after: 9, takes: 0 }], { wait: async (ms) => void said.push(`wait ${ms}`), before: async (nth) => void said.push(`before ${nth}`), call: async (nth) => { said.push(`call ${nth}`); await null; said.push(`end ${nth}`); } });
  assert.deepEqual(said.filter((one) => !one.startsWith("end 0")), ["before 0", "wait 0", "call 0", "before 1", "wait 7", "call 1", "end 1", "before 2", "wait 9", "call 2", "end 2"]);
});
