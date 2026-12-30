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
import { verify, wrong } from "../src/verify.ts";

const kills = join(import.meta.dirname, "../evidence/2026-12-29-kills");
const scratch = mkdtempSync(join(tmpdir(), "forktallie-kills-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface Run { manifest: { machines: { id: string; from: string | null; done: { lost?: string } }[] }; ledger: Report; deliveries: Delivery[]; receipts: string }
const names = readdirSync(kills).filter((name) => name.includes("-kill-service-") && load(name).ledger.verdict === "VERIFIED");
function load(name: string): Run {
  const file = (file: string): string => readFileSync(join(kills, name, file), "utf8");
  return { manifest: JSON.parse(file("manifest.json")), ledger: JSON.parse(file("ledger.json")), deliveries: JSON.parse(file("deliveries.json")), receipts: file("receipts.jsonl") };
}
let made = 0;
/** What is wrong with each run after this change. traces.json is made again, so that only the change can be noticed. */
const judged = (change: (run: Run) => void): (string | undefined)[] => {
  assert.equal(names.length, 4, "control: there are runs to change");
  return names.map((name) => {
    const run = load(name), directory = join(scratch, String(++made));
    change(run);
    mkdirSync(directory);
    const lineage = new Map(run.manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])));
    for (const [file, content] of Object.entries({ manifest: run.manifest, ledger: run.ledger, deliveries: run.deliveries, traces: toOtlp(repair(run.deliveries, lineage)) })) writeFileSync(join(directory, `${file}.json`), JSON.stringify(content));
    writeFileSync(join(directory, "receipts.jsonl"), run.receipts);
    return wrong(verify(directory));
  });
};
const right = (change: (run: Run) => void): void => assert.deepEqual(judged(change), names.map(() => undefined));
const unexplained = (count: number, change: (run: Run) => void): void => {
  for (const why of judged(change)) assert.match(why ?? "judged right", new RegExp(`does not explain ${count} call`));
};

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
  test(`the last call of machine ${index} is not in the ledger: wrong, whatever it says it lost`, () => unexplained(1, (run) => {
    cut(run, index);
    say(run, index);
    const gone = lastOf(run, index);
    run.ledger.operations = run.ledger.operations.filter((operation) => operation !== gone);
    run.ledger.count--;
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
