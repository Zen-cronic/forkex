// The recount of a campaign: it draws the plans again, compares the answer IDs itself, and finds whatever was changed afterwards.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit, linesOf, loadPlanOf, loadRecount, rollbacks, short, textOf, write, writeText, written, type Check, type Found, type Line, type Part, type Shape } from "./campaign-files.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-recount-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
/** A campaign with one part in it, and what the recount says of it. */
async function campaign(shape: Shape = {}, keeps?: (number: number) => boolean) {
  const planOf = await loadPlanOf(), recount = await loadRecount(), folder = join(scratch, `${++made}`, "campaign"), part = written(folder, planOf, shape, keeps);
  return { folder, part, recount: (options?: { raw?: string }) => recount(folder, options) };
}
interface Counts { right: number; wrong: number; unverified: number; voids: number }
function counted(text: string, part: Part): Counts {
  const line = text.split("\n").find((one) => one.startsWith(part)) ?? assert.fail(`no line begins with ${part}: ${text.slice(0, 400)}`);
  const [, right, wrong, unverified, voids] = (/(\d[\d,]*) VERIFIED and right\b.*?(\d[\d,]*) wrong\b.*?(\d[\d,]*) UNVERIFIED\b.*?(\d[\d,]*) void\b/.exec(line) ?? assert.fail(`not the four counts in their order: ${line}`)).map((count) => Number(count.replaceAll(",", "")));
  return { right: right!, wrong: wrong!, unverified: unverified!, voids: voids! };
}
const passes = ({ text, wrong, faults }: { text: string; wrong: number; faults: string[] }): string => {
  assert.deepEqual([wrong, faults], [0, []], text.slice(0, 600));
  return text;
};

// What is right and what is wrong

test("A15: a campaign in which all is right passes, with the counts of its part and each place of the point", async () => {
  const { recount } = await campaign({ runs: 51 }), text = passes(recount());
  assert.deepEqual(counted(text, "fresh"), { right: 51, wrong: 0, unverified: 0, voids: 0 });
  const after = text.split("\n").slice(text.split("\n").findIndex((line) => line.startsWith("fresh")) + 1);
  for (const place of ["claim", "open", "settle", "between"]) assert.ok(after.some((line) => new RegExp(`\\b${place}\\b`).test(line)), `an empty place is named too: ${place}`);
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
  "the undone list refused, though each machine could be asked": (good) => ({ ...good, undone: null }),
  "a standing machine that couldn't be asked, and an undone list": (good) => ({ ...good, machines: standing(good, null) }),
  "a standing machine that couldn't be asked beside one that knows all": (good) => ({ ...good, undone: [], machines: [...standing(good, null), { id: "mch_c", standing: true, remembers: good.receipts }] }),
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
  "a standing machine that couldn't be asked, and the undone list refused": (good) => ({ ...good, undone: null, machines: standing(good, null) }),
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

// What was changed afterwards. Number 50 has a raw folder, and the others have none.

const checkOf = (lines: Line[], number: number): Check => lines[number - 1]!.checks![0]!;
/** Changes the lines of a good campaign of 51 runs, in which number 20 is UNVERIFIED. */
async function changed(change: (lines: Line[]) => Line[] | void, { part = "fresh" }: { part?: Part } = {}) {
  const all = await campaign({ part, runs: 51, found: { 20: (good) => ({ ...good, verdict: "UNVERIFIED", kinds: ["missed"], count: 3, ledger: good.ledger.slice(1), undone: null }) } });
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
  assert.ok(after.faults.length > 0, after.text);
});
test("A17: a verdict changed from UNVERIFIED to VERIFIED is found also when the lists are the same", async () => {
  const { recount, part } = await campaign({ runs: 4, found: { 3: (good) => ({ ...good, verdict: "UNVERIFIED", kinds: ["unclosed"] }) } }), lines = linesOf(part);
  passes(recount());
  checkOf(lines, 3).verdict = "VERIFIED";
  write(part, lines);
  const { wrong, faults } = recount();
  assert.ok(wrong > 0 || faults.length > 0);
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
  "a run without its check": (lines) => { lines[6]!.checks = []; },
  "a run with its check twice": (lines) => { lines[6]!.checks!.push(checkOf(lines, 7)); },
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
test("A15: with --raw the recordings of the archive are compared too", async () => {
  const { recount, folder, part } = await campaign({ runs: 5 }), all = await campaign({ runs: 5 }, () => true), archive = join(folder, "../archive");
  // The numbers of the part, either right in the folder or under the part's name.
  for (const place of ["", "fresh", "fresh/raw"]) cpSync(join(all.part, "raw"), join(archive, place), { recursive: true });
  passes(recount({ raw: archive }));
  for (const place of ["", "fresh", "fresh/raw"]) writeFileSync(join(archive, place, "4/receipts.jsonl"), "{}\n");
  passes(recount());
  assert.ok(recount({ raw: archive }).faults.length > 0);
  assert.ok(!existsSync(join(part, "raw/4")), "control: it is in the archive only");
});

// Parts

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
  lines[0]!.checks!.splice(6, 1);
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
  for (const place of ["", "fresh", "fresh/raw"]) {
    mkdirSync(join(archive, place, "2"), { recursive: true });
    for (const file of ["report.json", "receipts.jsonl"]) writeFileSync(join(archive, place, "2", file), "{}\n");
  }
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
