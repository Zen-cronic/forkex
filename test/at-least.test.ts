// E1 to E8: which calls are certainly undone after a crash, in histories played with the real client and ledger. What the
// machines in place remember is read from their clients. The few reports that no ledger gives are real ones with a part changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Carried, Operation, Report } from "../src/core/ledger.ts";
import { Crashes, held, loadAtLeast, wrongly, type AtLeast } from "./at-least-of.ts";
import { loadUndoneIn, named } from "./memory-of.ts";

const report = (w: Crashes): Report => w.ledger.report("r");
const kinds = ({ problems }: Report): string[] => [...new Set(problems.map(({ kind }) => kind))].sort();
/** The calls by machine and number: B1 is the first in B's epoch. */
const names = (operations: Operation[]): string => operations.map(({ machine, seq }) => `${machine}${seq}`).join(" ");
type Sure = Extract<AtLeast, { sure: true }>;
/** The answer, which has to be sure, and to keep the report's order and its operations as they stand there. */
async function sure(said: Report): Promise<Sure> {
  const answer = (await loadAtLeast())(said);
  assert.ok(answer.sure, answer.sure ? "" : `not sure: ${answer.why}`);
  const { undone, open } = answer, listed = new Set([...undone, ...open].map(named));
  assert.equal(listed.size, undone.length + open.length, "no operation is listed twice");
  for (const list of [undone, open]) {
    const own = new Set(list.map(named));
    assert.deepEqual(list, said.operations.filter((one) => own.has(named(one))), "in the report's order, and as they stand there");
  }
  return answer;
}
async function unsure(said: Report): Promise<string> {
  const answer = (await loadAtLeast())(said);
  assert.ok(!answer.sure, `it is sure: ${answer.sure ? names([...answer.undone, ...answer.open]) : ""}`);
  assert.deepEqual(Object.keys(answer).sort(), ["sure", "why"]);
  assert.match(answer.why, /\S/);
  return answer.why;
}
/** The answer for the run as it is, which must not name what the machines in place hold. */
async function certain(w: Crashes, standing: string, undone: string, open = ""): Promise<void> {
  const answer = await sure(report(w));
  assert.deepEqual(wrongly(answer, standing.split(" ").map((id) => w.processes.get(id)!)), { undone: [], open: [] }, "named, though a machine in place remembers it");
  assert.deepEqual([names(answer.undone), names(answer.open)], [undone, open]);
}
const holds = (w: Crashes, machine: string, answer: string): boolean => held([w.processes.get(machine)!]).answers.has(answer);
/** The report of a run with parts of it changed. Nothing of the first is touched. */
const changed = (said: Report, parts: Partial<Report>): Report => structuredClone({ ...said, ...parts });
/** What is said today of the same run, if it were VERIFIED. */
async function today(said: Report): Promise<string> {
  const answer = (await loadUndoneIn())(changed(said, { verdict: "VERIFIED", problems: [] }));
  assert.ok(!answer.sure, "control: today it is not sure");
  return answer.why;
}

/** A does a1 and a2, with a point between them, and crashes. B takes its place from there, does b1 and closes. */
async function crashed(): Promise<Crashes> {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.made(p, "B", "A");
  await w.work("B", "b1");
  await w.close("B");
  return w;
}

// E1

test("E1: in a VERIFIED run the same calls are undone as today, and none is open", async () => {
  const w = await crashed();
  await w.close("A");
  const said = report(w), plain = (await loadUndoneIn())(said);
  assert.equal(said.verdict, "VERIFIED");
  assert.ok(plain.sure);
  assert.equal(names(plain.undone), "A2");
  assert.deepEqual(await sure(said), { sure: true, undone: plain.undone, open: [] });
});
test("E1: a call whose answer had no id is undone in a VERIFIED run, as today, and not open", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.begin("A");
  await w.ends("A", null);
  await w.run("A");
  await w.made(p, "B", "A");
  await w.close("A", "B");
  const said = report(w), plain = (await loadUndoneIn())(said);
  assert.equal(said.verdict, "VERIFIED");
  assert.ok(plain.sure);
  assert.equal(names(plain.undone), "A2");
  assert.deepEqual(await sure(said), { sure: true, undone: plain.undone, open: [] });
});
test("E1: a VERIFIED run without a rollback has nothing undone", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  await w.close("A");
  assert.deepEqual(await sure(report(w)), { sure: true, undone: [], open: [] });
});
test("E1: a call under way at the point that got another answer is undone in a VERIFIED run, as today", async () => {
  const w = new Crashes();
  await w.begin("A");
  const p = await w.saved("A");
  await w.finish("A", "x");
  await w.made(p, "B", "A");
  await w.finish("B", "y");
  await w.close("A", "B");
  assert.equal(report(w).verdict, "VERIFIED");
  assert.equal(names((await sure(report(w))).undone), "A1");
});

// E2

test("E2: a call after the point is undone when its machine crashed, and what the new one has is not", async () => {
  const w = await crashed();
  assert.deepEqual(kinds(report(w)), ["unclosed"]);
  await certain(w, "B", "A2");
});
test("E2: a call that the crashed machine registered, and of which nobody knows what came, is open", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.begin("A");
  await w.made(p, "B", "A");
  await w.close("B");
  assert.deepEqual(kinds(report(w)), ["unclosed", "unsettled"]);
  await certain(w, "B", "A2", "A3");
});
test("E2: a replacement that died before its first word leaves the list sure, and right", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "x");
  await w.made(p, "B", "A");
  await w.made(p, "C", "B");
  await w.close("C");
  assert.ok(kinds(report(w)).includes("silent"), "control: nobody heard B");
  assert.ok(!holds(w, "C", "x"));
  await certain(w, "C", "A2");
});
test("E2: a call both machines read the answer of, whose settlement was refused the new one, is not named", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  await w.begin("A");
  const p = await w.saved("A");
  await w.finish("A", "x");
  await w.made(p, "B", "A");
  await w.ends("B", "x");
  const [settlement] = w.waiting("B", ({ path }) => path.endsWith("/settle"));
  await w.processes.get("B")!.take({ end: settlement!, value: { status: 400, text: "refused" }, failed: false });
  await w.close("B");
  assert.ok(kinds(report(w)).includes("uncertain"), "control: B has not said what came of it");
  assert.ok(holds(w, "B", "x"));
  await certain(w, "B", "");
});
/** A's claim gets no answer, so it makes the call without a number. The ledger has the claim all the same, and A tells it later what came of it. */
for (const lost of [false, true]) {
  test(`E2: nothing is sure after a call that ran without a number and was claimed later${lost ? ", when the new machine's own claim is lost" : ""}`, async () => {
    const w = new Crashes();
    await w.work("A", "a1");
    await w.claim("A");
    for (let time = 0; time < 3; time++) {
      await w.send("A", "/claim", "lost");
      await w.waits("A");
    }
    await w.ends("A", "y");
    await w.made(await w.saved("A"), "B", "A");
    await w.close("A");
    if (lost) {
      await w.processes.get("B")!.take({ do: "close" });
      for (let time = 0; time < 3; time++) {
        await w.send("B", "/claim", "dropped");
        await w.waits("B");
      }
      await w.run("B");
    } else await w.close("B");
    const said = report(w);
    assert.deepEqual(kinds(said), ["missed"]);
    assert.ok(holds(w, "B", "y") && said.operations.some(({ response }) => response === "y"), "control: B holds the call, and the ledger has it from A");
    await unsure(said);
  });
}
const allowed = ["unclosed", "unsettled", "uncertain", "silent"] as const;
const forbidden = ["missed", "conflict", "gap", "unexpected", "undeclared", "forking", "restarted", "repeated", "more", "absent", "unheard", "twice"] as const;
const problem = (kind: string): Report["problems"][number] => ({ kind, detail: "a detail of this test" }) as Report["problems"][number];
test("E2: each kind of problem that leaves the list sure does so alone, and all of them together", async () => {
  const said = report(await crashed());
  for (const problems of [...allowed.map((kind) => [problem(kind)]), allowed.map(problem)]) {
    const answer = await sure(changed(said, { problems }));
    assert.deepEqual([names(answer.undone), names(answer.open)], ["A2", ""], problems.map(({ kind }) => kind).join(" "));
  }
});
for (const kind of forbidden) {
  test(`E2: nothing is sure with a problem of the kind ${kind}, alone or after others`, async () => {
    const said = report(await crashed());
    await unsure(changed(said, { problems: [problem(kind)] }));
    await unsure(changed(said, { problems: [...said.problems, problem(kind)] }));
  });
}
test("E2: the reason says which kind of problem it is", async () => {
  const said = report(await crashed()), why = new Map<string, string>();
  for (const kind of forbidden) why.set(kind, await unsure(changed(said, { problems: [...said.problems, problem(kind)] })));
  assert.equal(new Set(why.values()).size, forbidden.length, "each kind has a reason of its own");
  for (const one of why.values()) assert.notEqual(one, "the run is UNVERIFIED");
});
test("E2 (derived): nothing is sure with a problem of a kind that is not known yet", async () => {
  const said = report(await crashed());
  await unsure(changed(said, { problems: [...said.problems, problem("unheard-of")] }));
});

// E3

test("E3: nothing is sure while a machine in place has not closed: it may hold more than it has told", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  await w.claim("A");
  await w.claim("A");
  await w.send("A", "/claim");
  await w.ends("A", "x");
  await w.send("A", "/settle");
  // The other claim is still on its way. It was written before the call ended, and the copy sends it first.
  await w.made(await w.saved("A"), "B", "A");
  await w.send("B", "/claim");
  const before = report(w), own = before.epochs.find(({ machine }) => machine === "B")!;
  assert.deepEqual([own.at, own.closed], [1, 0], "control: the ledger doesn't know yet that B has the second call");
  assert.ok(holds(w, "B", "x"));
  assert.match(await unsure(before), /\bB\b/);
  await w.run("B");
  await w.finish("B", "y");
  await w.close("B");
  assert.equal(report(w).epochs.find(({ machine }) => machine === "B")!.at, 2, "control: now it does");
  await certain(w, "B", "");
});
test("E3: nothing is sure while a machine in place has said nothing, and the reason names it", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.made(p, "Quiet", "A");
  assert.ok(holds(w, "Quiet", "a1"));
  assert.match(await unsure(report(w)), /\bQuiet\b/);
});
test("E3: a plain fork that has not closed counts too, though the replacement has", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.made(await w.saved("A"), "Fork");
  await w.work("Fork", "f1");
  await w.made(p, "B", "A");
  await w.close("B");
  assert.match(await unsure(report(w)), /\bFork\b/);
  await w.close("Fork");
  await certain(w, "B Fork", "");
});
test("E3 (derived): a run with one machine that crashed and was not replaced is not sure", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  assert.match(await unsure(report(w)), /\bA\b/);
});

// E4 and E8

const machines = (...of: [string, string | null, string | null][]): Report["machines"] => of.map(([machine, from, replaces]) => ({ machine, from, replaces }));
for (const [what, list] of [
  ["whose line leads back to itself", machines(["A", null, "B"], ["B", "A", "A"])],
  ["that took its own place", machines(["A", null, null], ["B", "A", "A"], ["C", "A", "C"])],
] as const) {
  test(`E4: nothing is sure with a replaced machine ${what}, for the reason that is given today`, async () => {
    const said = changed(report(await crashed()), { machines: list as Report["machines"] });
    assert.equal(await unsure(said), await today(said));
  });
}
test("E4: of two machines that took one place, one that still stands is enough", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  const q = await w.saved("A");
  await w.work("A", "a3");
  await w.made(p, "B", "A");
  await w.work("B", "b1");
  await w.made(q, "C", "A");
  await w.close("B", "C");
  await certain(w, "B C", "A3");
});
const without = (said: Report, part: "machines" | "carried"): Report => {
  const { [part]: _, ...rest } = said;
  return rest as Report;
};
const epochs = (said: Report, change: (epoch: Report["epochs"][number]) => object): Report => changed(said, { epochs: said.epochs.map(change) as Report["epochs"] });
for (const [what, change] of [
  ["without machines", (said: Report) => without(said, "machines")],
  ["without what each machine carried", (said: Report) => without(said, "carried")],
  ["without what each epoch lacks", (said: Report) => epochs(said, ({ lacks: _, ...rest }) => rest)],
  ["in which an epoch has no beginning", (said: Report) => epochs(said, (epoch) => (epoch.machine === "B" ? { ...epoch, parent: "r/Z/none" } : epoch))],
] as const) {
  test(`E8: a report ${what} is not sure, for the reason that is given today`, async () => {
    const w = await crashed();
    const crash = change(report(w));
    assert.equal(await unsure(crash), await today(crash));
    await w.close("A");
    const verified = change(report(w));
    assert.equal(verified.verdict, "VERIFIED");
    assert.equal(await unsure(verified), await today(verified), "E1: and so when it is VERIFIED");
  });
}
test("E8: a machine in place that had more than one process is not sure, for the reason that is given today", async () => {
  const said = report(await crashed()), [first, own] = said.epochs, [one] = said.operations;
  // As two processes of A would have left it, had each gone on in B.
  const two = changed(said, {
    epochs: [first!, { ...first!, id: "r/A/second" }, own!, { ...own!, id: "r/B/second", parent: "r/A/second" }],
    operations: [...said.operations, { ...one!, epoch: "r/A/second", response: "second" }],
  });
  assert.equal(await unsure(two), await today(two));
});

// E5

test("E5: a call under way at the point is kept when the machine in the middle crashed before it closed", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  await w.claim("A");
  await w.claim("A");
  await w.send("A", "/claim");
  await w.ends("A", "x");
  await w.send("A", "/settle");
  await w.made(await w.saved("A"), "B", "A");
  await w.send("B", "/claim");
  await w.send("B", "/claim");
  await w.ends("B", "y");
  await w.send("B", "/settle");
  await w.made(await w.saved("B"), "C", "B");
  await w.close("C");
  const middle = report(w).epochs.find(({ machine }) => machine === "B")!;
  assert.deepEqual([middle.at, middle.closed], [1, 0], "control: the ledger has B from before the second call, which B had");
  assert.ok(holds(w, "C", "x") && holds(w, "C", "y"));
  await certain(w, "C", "");
});
/** A point before a2, and one of B before b2, from which C is made. */
async function chain(): Promise<Crashes> {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.made(p, "B", "A");
  await w.work("B", "b1");
  const q = await w.saved("B");
  await w.work("B", "b2");
  await w.made(q, "C", "B");
  await w.work("C", "c1");
  await w.close("C");
  return w;
}
test("E5: with a crash in the middle the calls of that machine after its point are undone, and all above it count as remembered", async () => {
  const w = await chain();
  assert.ok(!holds(w, "C", "a2"), "a2 is undone in truth, and may be left out");
  await certain(w, "C", "B2");
});
test("E5: once the machine in the middle has closed, the calls above it are named too", async () => {
  const w = await chain();
  await w.close("B");
  assert.deepEqual(kinds(report(w)), ["unclosed"], "control: A crashed");
  await certain(w, "C", "A2 B2");
});
for (const [what, closes, states, undone] of [
  ["two machines up leaves every call above it out, and none below", ["C", "D"], "A0 B0 C1 D1", "B2 C2"],
  ["leaves out the calls of all the machines above, though the next one up has closed", ["B", "D"], "A0 B1 C0 D1", "C2"],
] as const) {
  test(`E5: a crash ${what}`, async () => {
    const w = new Crashes();
    for (const [machine, next] of [["A", "B"], ["B", "C"], ["C", "D"]] as const) {
      await w.work(machine, `${machine}-kept`);
      const p = await w.saved(machine);
      await w.work(machine, `${machine}-after`);
      await w.made(p, next, machine);
    }
    await w.work("D", "d1");
    await w.close(...closes);
    assert.equal(report(w).epochs.map(({ machine, closed }) => `${machine}${closed}`).sort().join(" "), states);
    await certain(w, "D", undone);
  });
}
test("E5: a call under way at the point that got another answer is left out, since it is in an epoch above, up to the point", async () => {
  const w = new Crashes();
  await w.begin("A");
  const p = await w.saved("A");
  await w.finish("A", "x");
  await w.made(p, "B", "A");
  await w.finish("B", "y");
  await w.close("B");
  await certain(w, "B", "");
});
test("E5: an answer that the machine carried from the one before is kept, though the call stands in that one's epoch", async () => {
  const w = new Crashes();
  await w.begin("A");
  const p = await w.saved("A");
  await w.finish("A", "x");
  await w.made(p, "B", "A");
  await w.finish("B", "y");
  const q = await w.saved("B");
  await w.work("B", "b2");
  await w.made(q, "C", "B");
  await w.close("C");
  assert.ok(holds(w, "C", "y"));
  await certain(w, "C", "B2");
});
test("E5: a line that was copied from a remembered call counts as remembered", async () => {
  const w = new Crashes();
  await w.begin("A");
  const p = await w.saved("A");
  await w.finish("A", "x");
  await w.made(p, "B", "A");
  await w.finish("B", "y");
  await w.made(p, "C", "B");
  await w.finish("C", "z");
  await w.close("C");
  const copy = report(w).operations.find(({ response }) => response === "y")!;
  assert.ok(copy.from !== null && !holds(w, "C", "y"), "y is undone in truth, and may be left out");
  await certain(w, "C", "");
});
/** A does a1, a point, and four more calls. B takes its place. A line about what was carried is then added by hand. */
async function carrying(add: (epoch: string) => Carried): Promise<Report> {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  for (const answer of ["a2", "a3", "a4", "a5"]) await w.work("A", answer);
  await w.made(p, "B", "A");
  await w.close("B");
  const said = report(w);
  assert.deepEqual(said.carried, []);
  return changed(said, { carried: [add(said.operations[0]!.epoch)] });
}
for (const [what, machine, origin, response, undone] of [
  ["every call up to the number of an entry that the machine carried is kept", "B", 3, "other", "A4 A5"],
  ["so is one up to the number of an entry of the machine that it was made from", "A", 3, "other", "A4 A5"],
  ["a call whose answer is in such an entry is kept, whatever its number", "B", 1, "a4", "A2 A3 A5"],
  ["and when the machine that it was made from carried it", "A", 1, "a4", "A2 A3 A5"],
] as const) {
  test(`E5: ${what}`, async () => {
    assert.equal(names((await sure(await carrying((epoch) => ({ machine, origin: `${epoch}#${origin}`, response })))).undone), undone);
  });
}
test("E5 (derived): what a machine further up the line carried counts too", async () => {
  const said = report(await chain()), epoch = said.operations.find(({ machine }) => machine === "B")!.epoch;
  const answer = await sure(changed(said, { carried: [{ machine: "A", origin: `${epoch}#2`, response: "other" }] }));
  assert.equal(names(answer.undone), "");
});

// E6 and E7

test("E6: a call that the crashed machine ended without an answer's id is open, and not undone", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.begin("A");
  await w.ends("A", null);
  await w.run("A");
  await w.work("A", "a3");
  await w.made(p, "B", "A");
  await w.close("B");
  await certain(w, "B", "A3", "A2");
});
test("E7: work of a machine that still stands is in neither list, also when its answer had no id", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.made(p, "B", "A");
  await w.work("B", "b1");
  await w.begin("B");
  await w.ends("B", null);
  await w.run("B");
  await w.close("B");
  await certain(w, "B", "A2");
});
test("E7: the lists keep the report's order over several machines", async () => {
  const w = new Crashes();
  await w.work("A", "a1");
  const p = await w.saved("A");
  await w.work("A", "a2");
  await w.begin("A");
  await w.made(p, "B", "A");
  await w.work("B", "b1");
  await w.begin("B");
  await w.made(p, "C", "B");
  await w.close("C");
  await certain(w, "C", "A2 B1", "A3 B2");
});
test("E7 (derived): the report is left as it was, and a second answer is the same", async () => {
  const atLeast = await loadAtLeast(), said = report(await chain()), before = JSON.stringify(said);
  const first = atLeast(said);
  assert.equal(JSON.stringify(said), before);
  assert.deepEqual(atLeast(said), first);
});
test("what is said today of an UNVERIFIED run stays as it is", async () => {
  const said = report(await crashed());
  await loadAtLeast();
  assert.deepEqual((await loadUndoneIn())(said), { sure: false, why: "the run is UNVERIFIED" });
});
