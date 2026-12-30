// What a killed service excuses: the last call of a machine whose last export was lost, and nothing else. The runs are
// the recorded ones, cut down to what a live run left when the service was killed after the source's first batch.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operation, Report } from "../src/core/ledger.ts";
import type { Delivery, OtlpSpan } from "../src/core/otlp.ts";
import { repair, toOtlp } from "../src/core/repair.ts";
import { verify, wrong, type Checked } from "../src/verify.ts";

const kills = join(import.meta.dirname, "../evidence/2026-12-30-kills");
const scratch = mkdtempSync(join(tmpdir(), "forkallie-kills-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface Run { manifest: { machines: { id: string; from: string | null; done: { lost?: string; answers?: string[] } }[] }; ledger: Report; deliveries: Delivery[]; receipts: string }
const names = readdirSync(kills).filter((name) => name.includes("-kill-service-") && load(name).ledger.verdict === "VERIFIED" && load(name).manifest.machines.every(({ done }) => done.lost === undefined));
function load(name: string): Run {
  const file = (file: string): string => readFileSync(join(kills, name, file), "utf8");
  return { manifest: JSON.parse(file("manifest.json")), ledger: JSON.parse(file("ledger.json")), deliveries: JSON.parse(file("deliveries.json")), receipts: file("receipts.jsonl") };
}
let made = 0;
/** What the checker finds in each run after this change. traces.json is made again, so that only the change can be noticed. */
const checked = (change: (run: Run) => void): Checked[] => {
  assert.equal(names.length, 3, "control: there are runs to change");
  return names.map((name) => {
    const run = load(name), directory = join(scratch, String(++made));
    // What the machines remember is checked first, and would hide what is asked here. A test that needs it says it.
    for (const { done } of run.manifest.machines) delete done.answers;
    change(run);
    mkdirSync(directory);
    const lineage = new Map(run.manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])));
    for (const [file, content] of Object.entries({ manifest: run.manifest, ledger: run.ledger, deliveries: run.deliveries, traces: toOtlp(repair(run.deliveries, lineage)) })) writeFileSync(join(directory, `${file}.json`), JSON.stringify(content));
    writeFileSync(join(directory, "receipts.jsonl"), run.receipts);
    return verify(directory);
  });
};
const judged = (change: (run: Run) => void): (string | undefined)[] => checked(change).map(wrong);
const right = (change: (run: Run) => void): void => assert.deepEqual(judged(change), names.map(() => undefined));
const unexplained = (count: number, change: (run: Run) => void): void => {
  for (const why of judged(change)) assert.match(why ?? "judged right", new RegExp(`does not explain ${count} call`));
};

/** The same by the count alone, for a change that some other rule notices first. */
const counted = (count: number, change: (run: Run) => void): void =>
  assert.deepEqual(checked(change).map((row) => [row.unexplained, wrong(row) === undefined]), names.map(() => [count, false]));

const idOf = ({ manifest }: Run, index: number): string => manifest.machines[index]!.id;
const operationsOf = (run: Run, index: number): Operation[] => run.ledger.operations.filter(({ machine }) => machine === idOf(run, index)).sort((a, b) => a.seq - b.seq);
const lastOf = (run: Run, index: number): Operation => operationsOf(run, index).at(-1)!;
const keep = (run: Run, index: number, wanted: (span: OtlpSpan) => boolean): void => {
  for (const { machine, otlp } of run.deliveries) if (machine === idOf(run, index)) for (const { scopeSpans } of otlp.resourceSpans) for (const scope of scopeSpans) scope.spans = scope.spans.filter(wanted);
};
const answers = (span: OtlpSpan, id: string | null): boolean => span.attributes?.some(({ key, value }) => key === "gen_ai.response.id" && value["stringValue"] === id) ?? false;
const say = (run: Run, index: number): void => void (run.manifest.machines[index]!.done.lost = "Error: connect ECONNREFUSED 10.64.255.201:4318");
/** The machine's first batch came: `plan` and its call. The last one did not. */
const cut = (run: Run, index: number): void => {
  const { response } = lastOf(run, index);
  keep(run, index, (span) => span.name === "plan" || (span.name === "chat" && !answers(span, response)));
  assert.ok(run.deliveries.some(({ machine, otlp }) => machine === idOf(run, index) && otlp.resourceSpans[0]!.scopeSpans[0]!.spans.length === 2), "control: the first batch is there");
};
const each = [0, 1, 2];

for (const index of each) {
  test(`machine ${index} sent its first batch and says that it lost the last one: its last call is excused`, () => right((run) => { cut(run, index); say(run, index); }));
  test(`machine ${index} sent nothing at all and says so: its last call is excused, as before`, () => right((run) => { keep(run, index, () => false); say(run, index); }));
  test(`machine ${index} lost its last batch and does not say so: wrong`, () => unexplained(1, (run) => cut(run, index)));
  test(`machine ${index} lost its last batch and another one says it did: wrong`, () => unexplained(1, (run) => { cut(run, index); say(run, (index + 1) % 3); }));
  test(`machine ${index} says that it lost its last batch, and its root span came: wrong`, () => unexplained(1, (run) => {
    const { response } = lastOf(run, index);
    keep(run, index, (span) => !answers(span, response));
    say(run, index);
  }));
}

test("all three lost their last batch and say so: one call each is excused", () => right((run) => each.forEach((index) => { cut(run, index); say(run, index); })));

test("a call that is not the last of its epoch is not excused", () => unexplained(1, (run) => {
  const [first] = operationsOf(run, 0);
  for (const index of each) keep(run, index, (span) => !answers(span, first!.response));
  keep(run, 0, ({ parentSpanId }) => Boolean(parentSpanId));
  say(run, 0);
}));

test("a second call of the same machine is not excused", () => unexplained(1, (run) => {
  const [first] = operationsOf(run, 0);
  cut(run, 0);
  say(run, 0);
  for (const index of each) keep(run, index, (span) => !answers(span, first!.response));
}));

test("a second call is not excused either when it is the last of another epoch of the same machine", () => unexplained(1, (run) => {
  // As if machine 2 were a second process of machine 1.
  const [one, two] = [idOf(run, 1), idOf(run, 2)];
  cut(run, 1);
  cut(run, 2);
  say(run, 1);
  for (const entry of [...run.ledger.operations, ...run.ledger.epochs]) if (entry.machine === two) entry.machine = one;
}));

test("a call that the ledger has under a machine that does not own its epoch is not excused", () => unexplained(1, (run) => {
  cut(run, 1);
  say(run, 1);
  run.ledger.epochs.find(({ id }) => id === lastOf(run, 1).epoch)!.machine = idOf(run, 2);
}));

// One outage in which a machine reached neither the ledger nor the collector: its last call is in neither.

const answersOf = (run: Run, index: number): string[] => run.manifest.machines[index]!.done.answers!;
const missedBy = (run: Run, index: number): void => void run.ledger.problems.push({ kind: "missed", detail: `1 operation(s) of ${epochOf(run, index)} ran with the ledger out of reach` });
const epochOf = (run: Run, index: number): string => run.ledger.epochs.find(({ machine }) => machine === idOf(run, index))!.id;
/** Takes the last call of these machines out of the ledger and their last batch out of the deliveries, as such an outage does. */
const outage = (run: Run, ...struck: number[]): void => {
  const plan = operationsOf(run, 0)[0]!.response!;
  for (const index of each) run.manifest.machines[index]!.done.answers = [plan, lastOf(run, index).response!];
  run.ledger.verdict = "UNVERIFIED";
  for (const index of struck) {
    cut(run, index);
    say(run, index);
    missedBy(run, index);
    const gone = lastOf(run, index);
    run.ledger.operations = run.ledger.operations.filter((operation) => operation !== gone);
    run.ledger.count--;
  }
};

test("every machine in the same outage is excused its own last call", () => right((run) => outage(run, ...each)));

for (const index of each) {
  const other = (index + 1) % 3;
  /** The outage with one thing changed, and nothing else that could be noticed first. */
  const but = (what: string, change: (run: Run) => void): void => {
    test(`machine ${index} missed the ledger and its last export, but ${what}: wrong`, () => counted(1, (run) => {
      outage(run, index);
      change(run);
    }));
  };
  test(`machine ${index} missed both the ledger and its last export, and all say so: its last call is excused`, () => right((run) => outage(run, index)));

  but("it does not say what it remembers", (run) => void delete run.manifest.machines[index]!.done.answers);
  but("no machine says what it remembers", (run) => { for (const { done } of run.manifest.machines) delete done.answers; });
  but("the call is not the last it remembers", (run) => void answersOf(run, index).reverse());
  but("it does not remember the call", (run) => void answersOf(run, index).pop());
  but("it does not say that it lost an export", (run) => void delete run.manifest.machines[index]!.done.lost);
  but("another machine says that it lost one", (run) => { delete run.manifest.machines[index]!.done.lost; say(run, other); });
  but("its root span came", (run) => {
    const all = run.deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans));
    const root = structuredClone(all.flatMap(({ spans }) => spans).find(({ parentSpanId }) => !parentSpanId)!);
    run.deliveries.find(({ machine }) => machine === idOf(run, index))!.otlp.resourceSpans[0]!.scopeSpans[0]!.spans.push({ ...root, spanId: "00000000000000aa" });
  });
  but("the missed call is of another machine's epoch", (run) => { run.ledger.problems = []; missedBy(run, other); });
  but("the ledger lists another kind of problem for its epoch", (run) => void (run.ledger.problems[0]!.kind = "unclosed"));
  but("the verdict is VERIFIED", (run) => void (run.ledger.verdict = "VERIFIED"));
}

for (const order of ["first", "last"]) test(`a machine that is excused a call the ledger never had is excused no other, with that call's receipt ${order}`, () => counted(1, (run) => {
  const { response } = operationsOf(run, 0)[0]!;
  outage(run, 0);
  // Now the first call is the last one of its epoch in the ledger, and no span of it came either.
  for (const index of each) keep(run, index, (span) => !answers(span, response));
  if (order === "first") run.receipts = `${run.receipts.trim().split("\n").reverse().join("\n")}\n`;
}));
