// The recount of a campaign: it draws the plans again, compares the answer IDs itself, and finds whatever was changed afterwards.
// These are for the part `fresh`. Campaigns with `killed` and `long` in them are in campaign-killed-long.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { edit, linesOf, loadPlanOf, short, textOf, write, writeText, type Check, type Found, type Line } from "./campaign-files.ts";
import { campaign, counted, passes, places, scratch } from "./campaign-recounts.ts";

const root = join(import.meta.dirname, "..");
// What is right and what is wrong

test("A15: a campaign in which all is right passes, with the counts of its part and each place of the point", async () => {
  const { recount, part } = await campaign({ runs: 51 }), text = passes(recount()), sleeps = linesOf(part).filter(({ plan }) => plan.action === "sleep").length, { right, ...none } = counted(text, "fresh");
  assert.ok([51, 51 - sleeps].includes(right), `${right} are right, and ${sleeps} of the 51 slept`);
  assert.deepEqual(none, { wrong: 0, unverified: 0, voids: 0 });
  const after = text.split("\n").slice(text.split("\n").findIndex((line) => line.startsWith("fresh")) + 1);
  for (const place of places) assert.ok(after.some((line) => new RegExp(`\\b${place}\\b`).test(line)), `an empty place is named too: ${place}`);
});

test("A16: right, wrong, UNVERIFIED and void are counted apart, and only a wrong one is wrong", async () => {
  const unverified = (good: Found): Found => ({ ...good, verdict: "UNVERIFIED", kinds: ["unclosed"], undone: null }), wrong = (good: Found): Found => ({ ...good, count: 3 });
  const { recount } = await campaign({ runs: 9, found: { 2: unverified, 4: unverified, 5: wrong }, voids: { 7: "no room", 8: "no room", 9: "no room" } });
  const { text, wrong: found, faults } = recount();
  assert.deepEqual([found, faults, counted(text, "fresh")], [1, [], { right: 3, wrong: 1, unverified: 2, voids: 3 }], text);
});

const lost = "msg_that-nobody-gave";
const swap = (list: readonly (string | null)[], place: number, id: string | null): any[] => list.map((one, index) => (index === place ? id : one));
/** `b` is the machine that stands. */
const standing = (good: Found, remembers: string[] | null): Found["machines"] => good.machines.map((machine) => (machine.standing ? { ...machine, remembers } : machine));
const wrongs: Record<string, (good: Found) => Found> = {
  "an ID in the ledger that isn't in the receipts": (good) => ({ ...good, ledger: swap(good.ledger, 0, lost) }),
  "an operation without an ID": (good) => ({ ...good, ledger: swap(good.ledger, 0, null) }),
  "an operation more, without an ID": (good) => ({ ...good, ledger: [...good.ledger, null] }),
  "a receipt more": (good) => ({ ...good, receipts: [...good.receipts, lost] }),
  "a receipt more, which is undone": (good) => ({ ...good, receipts: [...good.receipts, lost], undone: [...good.undone!, lost] }),
  "a receipt less": (good) => ({ ...good, receipts: good.receipts.slice(0, 3) }),
  "an ID twice in the receipts and once in the ledger": (good) => ({ ...good, receipts: [...good.receipts, good.receipts[0]!] }),
  "an ID twice in the ledger and once in the receipts": (good) => ({ ...good, count: 5, ledger: [...good.ledger, good.ledger[0]!] }),
  "one ID twice in the ledger and another twice in the receipts": (good) => ({ ...good, count: 5, ledger: [...good.ledger, good.receipts[0]!], receipts: [...good.receipts, good.receipts[1]!] }),
  "a count that is too low": (good) => ({ ...good, count: 3 }),
  "a count that is too high": (good) => ({ ...good, count: 5 }),
  "nothing undone, though the machine that stands doesn't remember a call": (good) => ({ ...good, undone: [] }),
  "a call undone that the machine that stands remembers": (good) => ({ ...good, undone: [...good.undone!, good.receipts[0]!] }),
  "another call undone than the one that is": (good) => ({ ...good, undone: [good.receipts[0]!] }),
  "the undone list refused, and a count that is too low": (good) => ({ ...good, count: 3, undone: null }),
  "the undone list refused, and another ID in the ledger": (good) => ({ ...good, ledger: swap(good.ledger, 0, lost), undone: null }),
  "a memory that isn't known, and a count that is too low": (good) => ({ ...good, count: 3, machines: standing(good, null) }),
  "a memory that isn't known, and a receipt more": (good) => ({ ...good, receipts: [...good.receipts, lost], machines: standing(good, null) }),
  "a memory that isn't known, and a call undone that another standing machine remembers": (good) => ({ ...good, undone: [good.receipts[2]!, good.receipts[0]!], machines: [...standing(good, null), { id: "mch_c", standing: true, remembers: [good.receipts[0]!] }] }),
  "a memory that isn't known, and a call undone that has no receipt (derived)": (good) => ({ ...good, undone: [...good.undone!, lost], machines: standing(good, null) }),
  "a replaced machine that is said to stand": (good) => ({ ...good, machines: good.machines.map((machine) => ({ ...machine, standing: true })) }),
  "no machine that stands, and only one call undone": (good) => ({ ...good, machines: good.machines.map((machine) => ({ ...machine, standing: false })) }),
};
for (const [what, change] of Object.entries(wrongs)) {
  test(`A9: VERIFIED with ${what} is wrong`, async () => {
    const { recount } = await campaign({ found: { 2: change } }), { text, wrong, faults } = recount();
    assert.deepEqual([wrong, faults, counted(text, "fresh")], [1, [], { right: 2, wrong: 1, unverified: 0, voids: 0 }], text);
  });
  test(`A10: UNVERIFIED with ${what} is counted, and is not wrong`, async () => {
    const { recount } = await campaign({ found: { 2: (good) => ({ ...change(good), verdict: "UNVERIFIED", kinds: ["unclosed"] }) } });
    assert.deepEqual(counted(passes(recount()), "fresh"), { right: 2, wrong: 0, unverified: 1, voids: 0 });
  });
}

const rights: Record<string, (good: Found) => Found> = {
  "the lists in another order": (good) => ({ ...good, ledger: good.ledger.toReversed(), receipts: good.receipts.toReversed(), machines: good.machines.toReversed() }),
  "two calls undone, in another order than the receipts": (good) => ({ ...good, undone: [good.receipts[3]!, good.receipts[2]!], machines: standing(good, good.receipts.slice(0, 2)) }),
  "an ID that is twice in both": (good) => ({ ...good, count: 5, ledger: [...good.ledger, good.receipts[0]!], receipts: [...good.receipts, good.receipts[0]!] }),
  "a replaced machine that couldn't be asked": (good) => ({ ...good, machines: good.machines.map((machine) => (machine.standing ? machine : { ...machine, remembers: null })) }),
  "a replaced machine that remembers something else": (good) => ({ ...good, machines: good.machines.map((machine) => (machine.standing ? machine : { ...machine, remembers: [lost] })) }),
  "two machines that stand and know all together": (good) => ({ ...good, undone: [], machines: [...good.machines, { id: "mch_c", standing: true, remembers: [good.receipts[2]!] }] }),
  "no machine that stands, and all undone": (good) => ({ ...good, undone: good.receipts, machines: good.machines.map((machine) => ({ ...machine, standing: false })) }),
  "no call at all": (good) => ({ ...good, count: 0, ledger: [], receipts: [], undone: [], machines: [{ id: "mch_a", standing: true, remembers: [] }] }),
};
for (const [what, change] of Object.entries(rights)) {
  test(`A8: VERIFIED with ${what} is right`, async () => {
    const { recount } = await campaign({ found: { 2: change } });
    assert.deepEqual(counted(passes(recount()), "fresh"), { right: 3, wrong: 0, unverified: 0, voids: 0 });
  });
}

/** Right as far as it can be told, and counted on their own too. */
const partly: Record<string, [label: string, change: (good: Found) => Found]> = {
  "the undone list refused": ["list refused", (good) => ({ ...good, undone: null })],
  "the undone list refused where nothing is undone": ["list refused", (good) => ({ ...good, undone: null, machines: standing(good, good.receipts) })],
  "a standing machine whose memory isn't known": ["memory not known", (good) => ({ ...good, machines: standing(good, null) })],
  "such a machine, and nothing undone": ["memory not known", (good) => ({ ...good, undone: [], machines: standing(good, null) })],
  "such a machine beside one that knows some": ["memory not known", (good) => ({ ...good, machines: [...standing(good, null), { id: "mch_c", standing: true, remembers: good.receipts.slice(0, 1) }] })],
  "such a machine, and the undone list refused": ["(list refused|memory not known)", (good) => ({ ...good, undone: null, machines: standing(good, null) })],
};
for (const [what, [label, change]] of Object.entries(partly)) {
  test(`C15, C16: VERIFIED with ${what} is not wrong, and is counted on its own`, async () => {
    const { recount } = await campaign({ runs: 4, found: { 2: change } }), text = passes(recount()), { right, wrong } = counted(text, "fresh");
    assert.ok(wrong === 0 && [3, 4].includes(right), text);
    assert.match(text, new RegExp(`\\b1\\b[^\\d\\n]*${label}|${label}[^\\d\\n]*\\b1\\b`));
  });
}

test("C14: a wrong check that a void run came to is wrong, and the run is void all the same", async () => {
  const { recount } = await campaign({ runs: 4, found: { 2: (good) => ({ ...good, count: 3 }), 3: (good) => good }, voids: { 2: "no room", 3: "no room", 4: "no room" } }), { text, wrong, faults } = recount();
  assert.deepEqual([wrong, faults, counted(text, "fresh").wrong, counted(text, "fresh").voids], [1, [], 1, 3], text);
});
test("C12: a run in which the helper failed is judged like any other", async () => {
  for (const count of [4, 3]) {
    const { recount, part } = await campaign({ found: { 2: (good) => ({ ...good, count }) } }), lines = linesOf(part);
    lines[1]!.helper = "failed";
    write(part, lines);
    const { wrong, faults } = recount();
    assert.deepEqual([wrong, faults], [4 - count, []]);
  }
});
test("C10: each place that a point can have is known", async () => {
  for (const place of places) passes((await campaign({ place })).recount());
  const { recount, part } = await campaign(), lines = linesOf(part);
  for (const { checks } of lines) checks[0]!.where = checks[0]!.where.map(() => null);
  write(part, lines);
  passes(recount());
});
test("C17: runs that slept are neither forks nor rollbacks, and have a line of their own", async () => {
  const planOf = await loadPlanOf(), { part, recount } = await campaign({ runs: 40 }), sleeps = linesOf(part).filter(({ plan }) => plan.action === "sleep");
  assert.ok(sleeps.length > 0 && planOf("a seed", "fresh", sleeps[0]!.number).action === "sleep", "control: some slept");
  const line = passes(recount()).split("\n").find((one) => /sleep|slept|hibernat/i.test(one));
  assert.match(line ?? "", new RegExp(`\\b${sleeps.length}\\b`));
});

// What was changed afterwards. Number 50 has a raw folder, and the others have none.

const checkOf = (lines: Line[], number: number): Check => lines[number - 1]!.checks[0]!;
/** Changes the lines of a good campaign of 51 runs, in which number 20 is UNVERIFIED. */
async function changed(change: (lines: Line[]) => Line[] | void) {
  const all = await campaign({ runs: 51, found: { 20: (good) => ({ ...good, verdict: "UNVERIFIED", kinds: ["missed"], count: 3, ledger: good.ledger.slice(1), undone: null }) } });
  passes(all.recount());
  const lines = linesOf(all.part);
  write(all.part, change(lines) ?? lines);
  return { ...all, after: all.recount() };
}
const another = short("another answer");
for (const number of [1, 7, 50, 51]) for (const [what, change] of Object.entries<(check: Check) => void>({
  "in the ledger": (check) => { check.ledger[0] = another; }, "in the receipts": (check) => { check.receipts[0] = another; }, "in the undone list": (check) => { check.undone![0] = another; },
  "in the memory of the machine that stands": (check) => { check.machines[1]!.remembers![0] = another; },
})) {
  test(`A17: one ID changed ${what} of number ${number} makes it wrong`, async () => {
    const { after } = await changed((lines) => change(checkOf(lines, number)));
    assert.equal(after.wrong, 1, after.text);
  });
}

test("A17: a verdict changed from UNVERIFIED to VERIFIED makes it wrong", async () => {
  assert.equal((await changed((lines) => { checkOf(lines, 20).verdict = "VERIFIED"; })).after.wrong, 1);
});
// A report is UNVERIFIED exactly when it has a problem, so a verdict that doesn't go with its kinds was changed.
test("A17: a verdict changed from VERIFIED to UNVERIFIED is found, since the line has no kind of problem", async () => {
  const { after } = await changed((lines) => { checkOf(lines, 7).verdict = "UNVERIFIED"; });
  assert.deepEqual([after.wrong, after.faults.length > 0], [0, true], after.text);
});
test("A17: a verdict changed from UNVERIFIED to VERIFIED is found also when the lists are the same", async () => {
  const { recount, part } = await campaign({ runs: 4, found: { 3: (good) => ({ ...good, verdict: "UNVERIFIED", kinds: ["unclosed"] }) } }), lines = linesOf(part);
  passes(recount());
  checkOf(lines, 3).verdict = "VERIFIED";
  write(part, lines);
  assert.ok(recount().faults.length > 0);
});

const breaks: Record<string, (lines: Line[]) => Line[] | void> = {
  "an unknown verdict": (lines) => { checkOf(lines, 7).verdict = "PROBABLY"; },
  "an unknown status": (lines) => { lines[6]!.status = "skipped"; },
  "the first line removed": (lines) => lines.slice(1),
  "a line removed in the middle": (lines) => lines.toSpliced(6, 1),
  "the last line removed": (lines) => lines.slice(0, -1),
  "a line doubled": (lines) => lines.toSpliced(6, 0, lines[6]!),
  "a line doubled in the place of the next": (lines) => lines.toSpliced(7, 1, lines[6]!),
  "the last line doubled": (lines) => [...lines, lines.at(-1)!],
  "two lines in each other's place": (lines) => lines.map((line, index) => (index === 6 ? lines[7]! : index === 7 ? lines[6]! : line)),
  "the last line first": (lines) => [lines.at(-1)!, ...lines.slice(0, -1)],
  "a call's time changed in a plan": (lines) => { lines[6]!.plan.calls[0]!.takes += 1; },
  "a call less in a plan": (lines) => { lines[6]!.plan.calls.pop(); },
  "a plan's point changed": (lines) => { lines[6]!.plan.point = 0.123456789; },
  "a plan's fault changed": (lines) => { lines[6]!.plan.fault = { what: "copy", at: 1.5 }; },
  "a plan with a field more": (lines) => { Object.assign(lines[6]!.plan, { chosen: true }); },
  "the plans of two numbers in each other's place": (lines) => { [lines[6]!.plan, lines[7]!.plan] = [lines[7]!.plan, lines[6]!.plan]; },
  "the number changed in a line and its plan": (lines) => { lines[6]!.number = lines[6]!.plan.number = 107; },
  "the hash of a report changed": (lines) => { checkOf(lines, 50).sha256.report = "0".repeat(64); },
  "the hash of the receipts changed": (lines) => { checkOf(lines, 50).sha256.receipts = "0".repeat(64); },
  "the two hashes in each other's place": (lines) => { const { sha256 } = checkOf(lines, 50); [sha256.report, sha256.receipts] = [sha256.receipts, sha256.report]; },
  "a plan that closes in the other way": (lines) => { const { plan } = lines[6]!; plan.close = plan.close === "told" ? "itself" : "told"; },
  "VERIFIED with a kind of problem": (lines) => { checkOf(lines, 7).kinds = ["missed"]; },
  "UNVERIFIED without any": (lines) => { checkOf(lines, 20).kinds = []; },
  "a run without its check": (lines) => { lines[6]!.checks = []; },
  "a run with its check twice": (lines) => { lines[6]!.checks.push(checkOf(lines, 7)); },
};
for (const [what, change] of Object.entries(breaks)) {
  test(`A15: ${what} is a fault`, async () => {
    const { after } = await changed(change);
    assert.ok(after.faults.length > 0, after.text);
    assert.ok(after.faults.every((fault) => typeof fault === "string" && fault.length > 0));
  });
}
test("A15: a line that was removed is missed also when `played` was made to fit", async () => {
  const { recount, part } = await campaign({ runs: 5 });
  write(part, linesOf(part).toSpliced(2, 1));
  edit(join(part, "end.json"), (end) => { end.played = 4; });
  assert.ok(recount().faults.length > 0);
});

test("C21: lines cut off at the end are missed also when `played` was made to fit, since all were to be played", async () => {
  const { recount, part } = await campaign({ runs: 5 });
  write(part, linesOf(part).slice(0, 4));
  edit(join(part, "end.json"), (end) => { end.played = 4; });
  assert.ok(recount().faults.length > 0);
});
for (const by of ["time", "asked", "broken"]) {
  test(`C21: a part that ended by "${by}" passes, and the text says how many of the planned runs were played`, async () => {
    const { recount, part } = await campaign({ runs: 5 });
    edit(join(part, "plan.json"), (plan) => { plan.runs = 4321; });
    edit(join(part, "end.json"), (end) => { end.by = by; });
    assert.match(passes(recount()), /\b5\b.*\b4,?321\b|\b4,?321\b.*\b5\b/);
  });
}

const files: Record<string, (part: string) => void> = {
  "`played` one too high": (part) => edit(join(part, "end.json"), (end) => { end.played++; }),
  "`played` one too low": (part) => edit(join(part, "end.json"), (end) => { end.played--; }),
  "another seed in plan.json": (part) => edit(join(part, "plan.json"), (plan) => { plan.seed = "another seed"; }),
  "no plan.json": (part) => rmSync(join(part, "plan.json")),
  "no end.json": (part) => rmSync(join(part, "end.json")),
  "no raw folder for the 50th": (part) => rmSync(join(part, "raw/50"), { recursive: true }),
  "no raw folder for a wrong number": (part) => rmSync(join(part, "raw/7"), { recursive: true }),
  "no raw folder for a void number": (part) => rmSync(join(part, "raw/9"), { recursive: true }),
  "no raw folder at all": (part) => rmSync(join(part, "raw"), { recursive: true }),
  "a report changed in a raw folder": (part) => writeFileSync(join(part, "raw/50/report.json"), readFileSync(join(part, "raw/50/report.json"), "utf8").replace("VERIFIED", "verified")),
  "the receipts changed in a raw folder": (part) => writeFileSync(join(part, "raw/50/receipts.jsonl"), "\n", { flag: "a" }),
  "no report in a raw folder": (part) => rmSync(join(part, "raw/50/report.json")),
  "no receipts in a raw folder": (part) => rmSync(join(part, "raw/50/receipts.jsonl")),
};
for (const [what, change] of Object.entries(files)) {
  test(`A15: ${what} is a fault, beside what is wrong already`, async () => {
    const { recount, part } = await campaign({ runs: 50, found: { 7: (good) => ({ ...good, count: 3 }) }, voids: { 9: "no room" } }), before = recount();
    assert.deepEqual([before.wrong, before.faults], [1, []], before.text);
    change(part);
    assert.ok(recount().faults.length > 0);
  });
}
test("A15: the raw folder of another number is compared too, if it is there", async () => {
  const { recount, part } = await campaign({ runs: 5 }, (number) => number === 3);
  passes(recount());
  writeFileSync(join(part, "raw/3/report.json"), "{}\n");
  assert.ok(recount().faults.length > 0);
});
test("A15, C24: with --raw the recordings of the archive are compared too", async () => {
  const { recount, folder, part } = await campaign({ runs: 5 }), all = await campaign({ runs: 5 }, () => true), archive = join(folder, "../archive");
  cpSync(join(all.part, "raw"), join(archive, "fresh"), { recursive: true });
  passes(recount({ raw: archive }));
  writeFileSync(join(archive, "fresh/4/receipts.jsonl"), "{}\n");
  passes(recount());
  assert.ok(recount({ raw: archive }).faults.length > 0);
  assert.ok(!existsSync(join(part, "raw/4")), "control: it is in the archive only");
});

// The command

/** Only these two folders, as somebody has them who installed nothing. */
let alone: string | undefined;
const bare = (): string => {
  if (alone !== undefined) return alone;
  alone = join(scratch, "alone");
  for (const folder of ["scripts", "src"]) cpSync(join(root, folder), join(alone, folder), { recursive: true });
  return alone;
};
const command = (...args: string[]): { status: number | null; stdout: string; stderr: string } => spawnSync(process.execPath, ["scripts/recount.ts", ...args], { cwd: bare(), encoding: "utf8", timeout: 60_000, env: { PATH: process.env["PATH"], HOME: scratch } });

test("A15: the command needs nothing installed, prints the text and ends with 0 when all is right", async () => {
  const { folder, recount } = await campaign({ runs: 51 }), { status, stdout, stderr } = command(folder);
  assert.equal(status, 0, stderr.slice(0, 600));
  assert.ok(stdout.includes(recount().text.trim()), stdout.slice(0, 600));
});
test("A16: the command ends with 1 when one is wrong, and with 1 and the fault when a file is broken", async () => {
  const wrong = await campaign({ found: { 2: (good) => ({ ...good, count: 3 }) } }), broken = await campaign();
  const said = command(wrong.folder);
  assert.deepEqual([said.status, counted(said.stdout, "fresh").wrong], [1, 1], said.stderr.slice(0, 600));
  edit(join(broken.part, "end.json"), (end) => { end.played = 4; });
  const { faults } = broken.recount(), { status, stdout, stderr } = command(broken.folder);
  assert.equal(status, 1);
  assert.ok(faults.length > 0 && faults.every((fault) => (stdout + stderr).includes(fault)), stdout + stderr);
});
test("A16: UNVERIFIED and void runs alone end the command with 0", async () => {
  const { folder } = await campaign({ found: { 1: (good) => ({ ...good, verdict: "UNVERIFIED", kinds: ["missed"], count: 2 }) }, voids: { 2: "no room" } });
  assert.equal(command(folder).status, 0);
});
test("A15: the command takes the archive with --raw", async () => {
  const { folder } = await campaign(), archive = join(folder, "../archive");
  mkdirSync(join(archive, "fresh/2"), { recursive: true });
  for (const file of ["report.json", "receipts.jsonl"]) writeFileSync(join(archive, "fresh/2", file), "{}\n");
  assert.deepEqual([command(folder).status, command(folder, "--raw", archive).status], [0, 1]);
});
test("A15: what isn't a campaign, and lines that can't be read, never end with 0", async () => {
  const empty = join(scratch, "empty"), cut = await campaign(), garbled = await campaign();
  mkdirSync(empty);
  writeFileSync(join(cut.part, "runs.jsonl.gz"), readFileSync(join(cut.part, "runs.jsonl.gz")).subarray(0, 80));
  writeText(garbled.part, textOf(garbled.part).replace('{"number":2', '{"number":'));
  const ends = [[], [empty], [join(scratch, "nowhere")], [cut.folder], [garbled.folder]].map((args) => command(...args).status);
  assert.ok(ends.every((status) => status !== 0 && status !== null), String(ends));
  // Not because the command isn't there.
  assert.equal(command((await campaign()).folder).status, 0);
});
test("A15: npm run recount is this command", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(scripts["recount"], "node scripts/recount.ts");
});

test("--brief says one line when all is right, and everything when something is wrong", async () => {
  const good = await campaign({ runs: 3 }), bad = await campaign({ runs: 3, found: { 2: (found) => ({ ...found, count: 5 }) } });
  const short = command(good.folder, "--brief"), whole = command(good.folder);
  assert.deepEqual([short.status, short.stdout], [0, `${good.folder}: every VERIFIED count matches the receipts, and no number is missing.\n`]);
  assert.match(whole.stdout, /0 wrong/);
  const failed = command(bad.folder, "--brief");
  assert.deepEqual([failed.status, failed.stdout], [1, command(bad.folder).stdout]);
  assert.match(failed.stdout, /FAILED: 1 wrong/);
});
