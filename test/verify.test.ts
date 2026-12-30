import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as verifier from "../src/verify.ts";
import type { Report } from "../src/core/ledger.ts";
import { text, type Delivery, type OtlpSpan, type OtlpTraces } from "../src/core/otlp.ts";
import { repair, toOtlp } from "../src/core/repair.ts";

const root = join(import.meta.dirname, "..");
const evidence = join(root, "evidence/2026-12-30-local");
const scratch = mkdtempSync(join(tmpdir(), "forkallie-verify-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;
const fresh = (): string => {
  const directory = join(scratch, String(++made));
  mkdirSync(directory);
  return directory;
};

interface Machine { id: string; from: string | null; done: { lost?: string } }
interface Manifest { agent: "stock" | "forkallie"; checkpoint: string; flush: boolean; machines: Machine[] }
interface Receipt { id: string }
/** A recorded run in memory. `receiptsText` and `tracesText` replace what would be written for them; null leaves the file out. */
interface Run {
  name: string; manifest: Manifest; deliveries: Delivery[]; ledger: Report | null; receipts: Receipt[];
  receiptsText?: string | null; tracesText?: string | null;
}
type Change = (run: Run) => void;

const names = readdirSync(evidence).sort();
const json = <T>(run: string, file: string, directory = evidence): T => JSON.parse(readFileSync(join(directory, run, file), "utf8")) as T;
const load = (name: string, directory = evidence): Run => ({
  name,
  manifest: json(name, "manifest.json", directory),
  deliveries: json(name, "deliveries.json", directory),
  ledger: existsSync(join(directory, name, "ledger.json")) ? json(name, "ledger.json", directory) : null,
  receipts: readFileSync(join(directory, name, "receipts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Receipt),
});
const lines = (receipts: Receipt[]): string => receipts.map((receipt) => `${JSON.stringify(receipt)}\n`).join("");
/** As the runs were recorded: the traces of a stock run were repaired without a lineage, and those of a Forkallie run with it. */
const lineage = ({ manifest }: Run): Map<string, string> => new Map(manifest.agent === "stock" ? [] : manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])));
const repaired = (run: Run): OtlpTraces => toOtlp(repair(run.deliveries, lineage(run)));

/** Unless a change says otherwise, traces.json is made again from the deliveries, so that only the change itself can be noticed. */
function save(run: Run, parent = fresh()): string {
  const directory = join(parent, run.name);
  mkdirSync(directory);
  const put = (file: string, content: string | null): void => void (content === null || writeFileSync(join(directory, file), content));
  put("manifest.json", JSON.stringify(run.manifest, null, 1));
  put("deliveries.json", JSON.stringify(run.deliveries, null, 1));
  put("ledger.json", run.ledger && JSON.stringify(run.ledger, null, 1));
  put("receipts.jsonl", run.receiptsText === undefined ? lines(run.receipts) : run.receiptsText);
  put("traces.json", run.tracesText === undefined ? JSON.stringify(repaired(run), null, 1) : run.tracesText);
  return directory;
}
/** What is wrong with a directory, or undefined. Failing to read it counts. */
function judge(directory: string): string | undefined {
  let checked;
  try {
    checked = verifier.verify(directory);
  } catch (error) {
    return `unreadable: ${error instanceof Error ? error.message : "unknown"}`;
  }
  return verifier.wrong(checked);
}
function changed(name: string, change: Change, directory = evidence): string | undefined {
  const run = load(name, directory);
  const before = JSON.stringify(run);
  change(run);
  assert.notEqual(JSON.stringify(run), before, `the change did nothing to ${name}`);
  return judge(save(run));
}
const noticedIn = (runs: readonly string[], change: Change): void => {
  assert.ok(runs.length > 0, "no run to change");
  assert.deepEqual(runs.filter((name) => changed(name, change) === undefined), [], "judged right in spite of the change");
};
const excusedIn = (runs: readonly string[], change: Change): void => {
  assert.ok(runs.length > 0, "no run to change");
  assert.deepEqual(runs.map((name) => [name, changed(name, change)]).filter(([, why]) => why !== undefined), [], "judged wrong");
};

const where = (accept: (run: Run) => boolean): string[] => names.filter((name) => accept(load(name)));
const one = (prefix: string): string => {
  const found = names.filter((name) => name.startsWith(prefix));
  assert.equal(found.length, 1, `runs named ${prefix}`);
  return found[0]!;
};
const withLedger = where((run) => run.manifest.agent === "forkallie");
const verified = where((run) => run.ledger?.verdict === "VERIFIED");
const inflight = where((run) => run.manifest.checkpoint === "inflight");
const elsewhere = where((run) => run.manifest.checkpoint !== "inflight");
const stockFlush = where((run) => run.manifest.agent === "stock" && run.manifest.flush);
const strict = elsewhere.filter((name) => !stockFlush.includes(name));

const unknown = "msg_00000000-0000-4000-8000-000000000000";
const answerKey = "gen_ai.response.id";
const answer = (span: OtlpSpan): string | undefined => span.attributes?.find(({ key }) => key === answerKey)?.value["stringValue"] as string | undefined;
const scopes = (run: Run) => run.deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans));
const spans = (run: Run): OtlpSpan[] => scopes(run).flatMap((scope) => scope.spans);
const answers = (run: Run): string[] => [...new Set(spans(run).flatMap((span) => answer(span) ?? []))];
const setAnswer = (span: OtlpSpan, id: string | null): void => {
  span.attributes = [...(span.attributes ?? []).filter(({ key }) => key !== answerKey), ...(id === null ? [] : [text(answerKey, id)])];
};
/** Changes the answer in every delivered copy of the span that carries it. */
const reanswer = (run: Run, from: string, to: string | null): void => spans(run).filter((span) => answer(span) === from).forEach((span) => setAnswer(span, to));
const dropSpan = (run: Run, id: string): void => scopes(run).forEach((scope) => void (scope.spans = scope.spans.filter((span) => answer(span) !== id)));
/** One more model call, delivered once. */
const addSpan = (run: Run, id: string | null): void => {
  const scope = scopes(run).find((candidate) => candidate.spans.some(answer))!;
  const span = structuredClone(scope.spans.find(answer)!);
  span.spanId = "00000000000000aa";
  span.attributes = span.attributes!.filter(({ key }) => key !== "forkallie.operation");
  setAnswer(span, id);
  scope.spans.push(span);
};
const uncertain = { kind: "uncertain", detail: "an operation was in flight at a capture" } as const;
/** No single machine was recorded with a call in flight, so this is the single machine's run under that name. */
const alone = (change: Change = () => {}): string | undefined =>
  changed(one("forkallie-between-0-"), (run) => {
    run.manifest.checkpoint = "inflight";
    change(run);
  });

test("every recorded run is right (R6)", () => {
  assert.equal(names.length, 18);
  assert.deepEqual(names.map((name) => [name, judge(join(evidence, name))]).filter(([, why]) => why !== undefined), []);
});

test("every recorded run is still right after it is copied by these tests (B5)", () => {
  assert.deepEqual(names.map((name) => [name, judge(save(load(name)))]).filter(([, why]) => why !== undefined), []);
});

// The ledger against the receipts

test("an operation listed twice with the count unchanged is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void ledger!.operations.push(structuredClone(ledger!.operations[0]!)));
});

test("an operation listed twice and counted twice is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void (ledger!.count = ledger!.operations.push(structuredClone(ledger!.operations[0]!))));
});

test("a count one above the operations is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void ledger!.count++);
});

test("a count one below the operations is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void ledger!.count--);
});

test("an operation missing from the ledger is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => {
    ledger!.operations.pop();
    ledger!.count--;
  });
});

test("an operation without a response is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void (ledger!.operations[0]!.response = null));
});

test("an operation without a response is noticed when its receipt is missing too (B1)", () => {
  noticedIn(inflight.filter((name) => withLedger.includes(name)), (run) => {
    const id = run.ledger!.operations[0]!.response!;
    run.ledger!.operations[0]!.response = null;
    run.receipts = run.receipts.filter((receipt) => receipt.id !== id);
    reanswer(run, id, null);
  });
});

test("one response in place of another is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void (ledger!.operations[1]!.response = ledger!.operations[0]!.response));
});

test("a response no receipt has is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger }) => void (ledger!.operations[0]!.response = unknown));
});

test("a receipt listed twice is noticed (B1)", () => {
  noticedIn(withLedger, ({ receipts }) => void receipts.push(receipts[0]!));
});

test("a duplicate in both the ledger and the receipts is noticed (B1)", () => {
  noticedIn(withLedger, ({ ledger, receipts }) => {
    const operation = structuredClone(ledger!.operations[0]!);
    ledger!.count = ledger!.operations.push(operation);
    receipts.push(receipts.find(({ id }) => id === operation.response)!);
  });
});

// The verdict

for (const outcome of ["error", null] as const) {
  test(`VERIFIED with any operation's outcome ${outcome} is noticed (B2)`, () => {
    for (const index of [0, -1]) noticedIn(verified, ({ ledger }) => void (ledger!.operations.at(index)!.outcome = outcome));
  });
}

test("VERIFIED with a problem listed is noticed (B2)", () => {
  noticedIn(verified, ({ ledger }) => void ledger!.problems.push(uncertain));
});

test("VERIFIED with any epoch not closed is noticed (B2)", () => {
  for (const index of [0, -1]) noticedIn(verified, ({ ledger }) => void (ledger!.epochs.at(index)!.closed = 0));
});

test("a call in flight with forks must be UNVERIFIED (B6)", () => {
  noticedIn(withLedger.filter((name) => inflight.includes(name)), ({ ledger }) => Object.assign(ledger!, { verdict: "VERIFIED", problems: [] }));
});

test("a call in flight on a single machine is right when VERIFIED (B6)", () => {
  assert.equal(alone(), undefined);
});

test("a call in flight on a single machine must not be UNVERIFIED (B6)", () => {
  assert.notEqual(alone(({ ledger }) => Object.assign(ledger!, { verdict: "UNVERIFIED", problems: [uncertain] })), undefined);
});

test("UNVERIFIED at any other capture position is noticed (R6)", () => {
  noticedIn(verified, ({ ledger }) => Object.assign(ledger!, { verdict: "UNVERIFIED", problems: [uncertain] }));
});

test("a Forkallie run without its ledger is noticed (R6)", () => {
  noticedIn(withLedger, (run) => void (run.ledger = null));
});

// The spans against the receipts

test("a span whose answer id is changed to one no receipt has is noticed (B3)", () => {
  noticedIn(names, (run) => reanswer(run, answers(run)[0]!, unknown));
});

test("one more span with an answer id no receipt has is noticed (B3)", () => {
  noticedIn(names, (run) => addSpan(run, unknown));
});

test("an empty receipts file is noticed (B3)", () => {
  noticedIn(names, (run) => void (run.receiptsText = ""));
});

test("a missing receipts file is noticed (B3)", () => {
  noticedIn(names, (run) => void (run.receiptsText = null));
});

test("a receipts file cut off in its last line is noticed (B3)", () => {
  noticedIn(names, (run) => void (run.receiptsText = lines(run.receipts).slice(0, -40)));
});

test("a missing receipt is noticed, whichever answer it was for (B3)", () => {
  for (const pick of [0, -1]) {
    noticedIn(names, (run) => {
      const id = answers(run).at(pick);
      run.receipts = run.receipts.filter((receipt) => receipt.id !== id);
    });
  }
});

test("a call in flight may leave more spans without an answer (B4)", () => {
  excusedIn(inflight, (run) => addSpan(run, null));
});

test("a call in flight does not excuse a receipt that no span answers to (B4)", () => {
  noticedIn(inflight, (run) => reanswer(run, answers(run)[0]!, null));
  noticedIn(inflight, ({ receipts }) => void receipts.push({ ...receipts[0]!, id: unknown }));
});

test("a call in flight on a single machine excuses no span without an answer (B4)", () => {
  assert.notEqual(alone((run) => addSpan(run, null)), undefined);
});

test("one more span without an answer is noticed at every other position (B4)", () => {
  noticedIn(elsewhere, (run) => addSpan(run, null));
});

test("a span that loses its answer id is noticed at every other position (B4)", () => {
  noticedIn(elsewhere, (run) => reanswer(run, answers(run)[0]!, null));
});

test("a second span with the same answer is noticed at every other position (B4)", () => {
  noticedIn(elsewhere, (run) => addSpan(run, answers(run)[0]!));
});

test("one answer in place of another is noticed (B4)", () => {
  noticedIn(names, (run) => reanswer(run, answers(run)[0]!, answers(run)[1]!));
});

test("a missing span is noticed (B4)", () => {
  noticedIn(names, (run) => dropSpan(run, answers(run)[0]!));
});

test("a receipt listed twice is noticed without a ledger too (B4)", () => {
  noticedIn(strict, ({ receipts }) => void receipts.push(receipts[0]!));
});

const lose = ({ manifest }: Run, machines: number): void =>
  manifest.machines.forEach(({ done }, index) => (index < machines ? void (done.lost = "Error: Request timed out") : void delete done.lost));

test("a flushing stock agent's missing spans need a lost export (B4)", () => {
  noticedIn(stockFlush, (run) => lose(run, 0));
});

test("one lost export excuses one missing receipt and not two (B4)", () => {
  noticedIn(stockFlush, (run) => lose(run, 1));
});

test("two lost exports do not excuse three missing receipts (B4)", () => {
  noticedIn(stockFlush, ({ receipts }) => void receipts.push({ ...receipts[0]!, id: unknown }));
});

test("one lost export excuses one missing receipt (B4)", () => {
  excusedIn(stockFlush, (run) => {
    addSpan(run, run.receipts.find(({ id }) => !answers(run).includes(id))!.id);
    lose(run, 1);
  });
});

test("a lost export excuses nothing without a flush, or in a Forkallie run (B4)", () => {
  noticedIn(strict, (run) => {
    lose(run, run.manifest.machines.length);
    dropSpan(run, answers(run)[0]!);
  });
});

// The repaired traces

const tracesBreaks: Record<string, (run: Run) => string | null> = {
  "missing": () => null,
  "empty": () => "",
  "cut off": (run) => JSON.stringify(repaired(run)).slice(0, -20),
  "without spans": () => JSON.stringify({ resourceSpans: [] }),
  "short of one span": (run) => JSON.stringify({ resourceSpans: repaired(run).resourceSpans.slice(1) }),
  "with one span twice": (run) => {
    const { resourceSpans } = repaired(run);
    return JSON.stringify({ resourceSpans: [...resourceSpans, resourceSpans[0]] });
  },
  "with one span's name changed": (run) => {
    const traces = repaired(run);
    traces.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.name = "changed";
    return JSON.stringify(traces);
  },
  "with one span given to another machine": (run) => {
    const traces = repaired(run);
    traces.resourceSpans[0]!.resource = { attributes: [text("service.instance.id", "mch_other")] };
    return JSON.stringify(traces);
  },
};
for (const [how, broken] of Object.entries(tracesBreaks)) {
  test(`traces.json ${how} is noticed (B5)`, () => {
    noticedIn(names, (run) => void (run.tracesText = broken(run)));
  });
}

test("a Forkallie run's traces.json repaired without the manifest's lineage is noticed where that differs (B5)", () => {
  const without = (run: Run): OtlpTraces => toOtlp(repair(run.deliveries));
  // The order of the spans alone is no difference.
  const content = ({ resourceSpans }: OtlpTraces): string => resourceSpans.map((entry) => JSON.stringify(entry)).sort().join("\n");
  noticedIn(withLedger.filter((name) => content(without(load(name))) !== content(repaired(load(name)))), (run) => void (run.tracesText = JSON.stringify(without(run))));
});

test("traces.json with its keys in another order is right (B5)", () => {
  const reversed = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(reversed)
    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)]))
    : value;
  excusedIn(names, (run) => void (run.tracesText = JSON.stringify(reversed(repaired(run)))));
});

// The negative control

const node = (script: string, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });
/** The negative control beside a verifier of our own: `source` is src/verify.ts, and the real one is src/real.ts. */
function tamperWith(source: string, directory: string) {
  const project = fresh();
  for (const part of ["src", "scripts", "package.json"]) cpSync(join(root, part), join(project, part), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
  renameSync(join(project, "src/verify.ts"), join(project, "src/real.ts"));
  writeFileSync(join(project, "src/verify.ts"), source);
  return { ...node(join(project, "scripts/tamper.ts"), directory), project };
}
const recorded = (...runs: string[]): string => {
  const directory = fresh();
  for (const name of runs) cpSync(join(evidence, name), join(directory, name), { recursive: true });
  return directory;
};
interface Seen { manifest: Manifest & { run: string }; ledger: Report | null; receipts: string | null; traces: string | null }
/** Every directory the negative control showed the verifier. */
function shown(): Seen[] {
  const { project, status, stderr } = tamperWith(
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as real from "./real.ts";
export * from "./real.ts";
export function verify(directory: string): real.Checked {
  const read = (file: string): string | null => (existsSync(join(directory, file)) ? readFileSync(join(directory, file), "utf8") : null);
  const parsed = (file: string): unknown => JSON.parse(read(file) || "null");
  appendFileSync(join(import.meta.dirname, "../seen.jsonl"), JSON.stringify({ manifest: parsed("manifest.json"), ledger: parsed("ledger.json"), receipts: read("receipts.jsonl"), traces: read("traces.json") }) + "\\n");
  return real.verify(directory);
}
`, recorded(...names));
  assert.ok(existsSync(join(project, "seen.jsonl")), `the control never called verify: exit ${status}, ${stderr.slice(0, 200)}`);
  return readFileSync(join(project, "seen.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Seen);
}
let everything: Seen[] | undefined;
const tried = (accept: (seen: Seen, original: Run) => boolean): boolean =>
  (everything ??= shown()).some((seen) => accept(seen, load(names.find((name) => name === seen.manifest.run)!)));
const count = (receipts: string | null): number => (receipts ?? "").split("\n").filter((line) => line.trim() !== "").length;

test("the control passes on the recorded runs (B7)", () => {
  const { status, stderr } = node(join(root, "scripts/tamper.ts"), recorded(...names));
  assert.equal(status, 0, stderr.slice(0, 200));
});

test("the control tries an operation listed twice with the count unchanged (B7)", () => {
  assert.ok(tried(({ ledger }, original) => ledger !== null && ledger.count === original.ledger!.count && ledger.operations.length === original.ledger!.operations.length + 1));
});

test("the control tries an outcome of error under VERIFIED (B7)", () => {
  assert.ok(tried(({ ledger }) => ledger?.verdict === "VERIFIED" && ledger.operations.some(({ outcome }) => outcome === "error")));
});

for (const [kind, runs] of [["a Forkallie run", withLedger], ["the stock run with a call in flight", inflight.filter((name) => !withLedger.includes(name))], ["the stock run with a flush", stockFlush]] as const) {
  test(`the control tries emptied receipts on ${kind} (B7)`, () => {
    assert.ok(tried(({ receipts }, original) => runs.includes(original.name) && receipts !== null && count(receipts) === 0));
  });
}

test("the control tries an emptied traces.json (B7)", () => {
  assert.ok(tried(({ traces }) => {
    if (traces === null) return false;
    if (traces.trim() === "") return true;
    const parsed = JSON.parse(traces) as Partial<OtlpTraces> | unknown[] | null;
    return parsed === null || (Array.isArray(parsed) ? parsed.length === 0 : !parsed.resourceSpans?.length);
  }));
});

test("the control tries one receipt removed (B7)", () => {
  assert.ok(tried(({ receipts }, original) => count(receipts) === original.receipts.length - 1));
});

test("the control fails when a break goes unnoticed (B7)", () => {
  const { status, stdout } = tamperWith(`export * from "./real.ts";\nexport const wrong = (): undefined => undefined;\n`, recorded(...names));
  assert.equal(status, 1);
  assert.notEqual(stdout, "", "it says what went unnoticed");
});

test("the control fails when there is nothing to try (B7)", () => {
  assert.equal(node(join(root, "scripts/tamper.ts"), fresh()).status, 1);
});

// The command line and its tables

const main = join(root, "src/verify.ts");
const rows = (): verifier.Checked[] => names.map((name) => verifier.verify(join(evidence, name)));
const columns = "| Agent | Capture | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict | Undone |";

test("the command passes on the recorded runs, with its table unchanged (B10)", () => {
  const { status, stdout } = node(main, evidence);
  assert.equal(status, 0);
  assert.equal(stdout.split("\n")[0], columns);
  assert.ok(stdout.includes(verifier.table(rows())));
});

test("the command fails when one run of several is wrong, unreadable, or none is found (R6)", () => {
  const emptied = recorded(...names);
  writeFileSync(join(emptied, one("stock-inflight-"), "receipts.jsonl"), "");
  const unreadable = recorded(...names);
  writeFileSync(join(unreadable, one("stock-open-2-"), "manifest.json"), "{");
  assert.deepEqual([emptied, unreadable, fresh()].map((directory) => node(main, directory).status), [1, 1, 1]);
});

test("the brief table fits in 100 columns, whatever the run (B10)", () => {
  const widest: verifier.Checked = { ...rows()[0]!, agent: "forkallie", checkpoint: "inflight", flush: true, nested: true, machines: 100, delivered: 10_000, ids: 10_000, repaired: 10_000, receipts: 10_000, ledger: 10_000, ledgerVerdict: "UNVERIFIED" };
  assert.deepEqual(verifier.brief([...rows(), widest]).split("\n").filter((line: string) => line.length > 100), []);
});

test("the brief table names its columns (B10)", () => {
  const header = verifier.brief(rows()).split("\n")[0]!;
  for (const column of [/agent/i, /capture/i, /machines/i, /spans/i, /ids/i, /receipts/i, /ledger/i, /verdict/i]) assert.match(header, column);
});

test("the brief table shows each run's own values (B10)", () => {
  const run: verifier.Checked = { ...rows()[0]!, agent: "forkallie", checkpoint: "between", flush: false, nested: false, machines: 11, delivered: 23, repaired: 23, ids: 37, receipts: 41, ledger: 53, ledgerVerdict: "UNVERIFIED" };
  const row = verifier.brief([run]).split("\n").find((line: string) => line.includes("forkallie"));
  assert.ok(row, "no row for the run");
  for (const value of ["between", "11", "23", "37", "41", "53", "UNVERIFIED"]) assert.match(row, new RegExp(`\\b${value}\\b`));
});

test("the brief table has a row for every run, and leaves a missing ledger blank (B10)", () => {
  const brief = verifier.brief(rows());
  assert.equal(brief.split("\n").filter((line: string) => /\b(stock|forkallie)\b/.test(line)).length, names.length);
  assert.doesNotMatch(brief, /null|undefined/);
});

test("the command prints the brief table in place of the full one when asked (B10)", () => {
  const { status, stdout } = node(main, evidence, "--brief");
  assert.equal(status, 0);
  assert.ok(stdout.includes(verifier.brief(rows())));
  assert.ok(!stdout.includes(columns), "the full table is still there");
});

test("the table's answer count is the one worked out by hand, and not the count of span ids", () => {
  // Capture, then span ids and answers. In the flushed run two machines' exports were lost.
  const expected = { "stock-before-2-": [2, 6], "stock-between-2-": [2, 4], "stock-after-2-": [2, 2], "stock-between-flush-": [2, 2], "stock-between-nested-": [2, 5], "stock-inflight-": [2, 2], "forkallie-between-flush-": [4, 4] };
  for (const [prefix, [ids, answers]] of Object.entries(expected)) {
    const checked = verifier.verify(join(evidence, one(prefix)));
    assert.deepEqual([checked.ids, checked.answers], [ids, answers], prefix);
    assert.deepEqual(verifier.table([checked]).split("\n")[2]!.split("|").slice(5, 7).map(Number), [ids, answers], prefix);
  }
});
test("a kill excuses only the call of the fork that died", () => {
  const name = one("forkallie-between-2-");
  const killed = (change: Change, kill: unknown = { what: "service", after: 100 }, source = name) => changed(source, (run) => {
    (run.manifest as { kill?: unknown }).kill = kill;
    // What the machines remember is checked first, and would hide what is asked here.
    for (const { done } of run.manifest.machines) delete (done as { answers?: unknown }).answers;
    change(run);
  }) ?? "";
  const die = (run: Run): void => void delete (run.manifest.machines.at(-1) as { done?: unknown }).done;
  const shorten = (run: Run): void => { run.ledger!.operations.pop(); run.ledger!.count--; };
  const unverified = (run: Run): void => { run.ledger!.verdict = "UNVERIFIED"; run.ledger!.problems = [uncertain]; };
  /** The answer that machine `index` got last, by the ledger. */
  const of = (run: Run, index: number): string => run.ledger!.operations.filter(({ machine }) => machine === run.manifest.machines[index]!.id).at(-1)!.response!;
  const last = (run: Run): string => of(run, 2);
  const loseIn = (run: Run, index: number): void => run.manifest.machines.forEach(({ done }, at) => (at === index ? void (done.lost = "Error: Request timed out") : void delete done.lost));
  const fork = { what: "fork", after: 100 };

  assert.equal(killed(() => {}), "");
  assert.equal(killed((run) => { shorten(run); unverified(run); }), "");
  assert.equal(killed((run) => { die(run); unverified(run); dropSpan(run, last(run)); }, fork), "");
  assert.equal(killed((run) => { die(run); unverified(run); dropSpan(run, last(run)); run.ledger!.operations = run.ledger!.operations.filter(({ machine }) => machine !== run.manifest.machines[2]!.id); }, fork), "");

  // The loss has to be the machine's own, and the dead machine the one that was struck.
  assert.match(killed((run) => { die(run); dropSpan(run, of(run, 0)); }, fork), /does not explain 2/);
  // Nothing at all came from a machine whose one export met a service that was down.
  const mute = (run: Run, index: number): void => {
    loseIn(run, index);
    run.deliveries = run.deliveries.filter(({ machine }) => machine !== run.manifest.machines[index]!.id);
  };
  for (const index of [0, 1, 2]) {
    assert.equal(killed((run) => mute(run, index)), "");
    assert.match(killed((run) => { mute(run, index); delete (run.manifest.machines[index]!.done as { lost?: string }).lost; }), /does not explain 1/);
    assert.match(killed((run) => { mute(run, index); (run.manifest.machines[index]!.done as { lost?: unknown }).lost = []; }), /does not explain 1/);
    assert.match(killed((run) => { mute(run, index); dropSpan(run, of(run, (index + 1) % 3)); }), /does not explain 1/);
    assert.match(killed((run) => { mute(run, index); delete (run.ledger!.operations.find(({ response }) => response === of(run, index)) as { machine?: string }).machine; }), /does not explain 1/);
  }
  for (const index of [0, 1, 2]) assert.match(killed((run) => { loseIn(run, 2); dropSpan(run, of(run, index)); }), /does not explain 1/);
  const unsettle = (run: Run, index: number): void => {
    const operation = run.ledger!.operations.find(({ response }) => response === of(run, index))!;
    Object.assign(operation, { response: null, outcome: null });
    unverified(run);
  };
  assert.match(killed((run) => { die(run); dropSpan(run, of(run, 0)); unsettle(run, 0); }, fork), /does not explain/);
  assert.match(killed((run) => { die(run); dropSpan(run, last(run)); delete (run.ledger!.operations.find(({ response }) => response === of(run, 1)) as { machine?: string }).machine; }, fork), /does not explain/);
  assert.match(killed((run) => { die(run); (run.manifest.machines[2] as { done?: unknown }).done = false; dropSpan(run, of(run, 1)); }, fork), /does not explain/);
  assert.match(killed((run) => void delete (run.manifest.machines[0] as { done?: unknown }).done, fork), /never said/);
  assert.match(killed(die, fork, one("forkallie-between-0-")), /never said/);

  assert.match(killed(shorten), /VERIFIED/);
  assert.match(killed((run) => { run.ledger!.epochs[0]!.closed = 0 as never; }), /VERIFIED/);
  assert.match(killed((run) => { unverified(run); run.ledger!.problems = []; }), /no problem/);
  assert.match(killed((run) => { run.ledger = null; }), /no verdict/);
  assert.match(killed((run) => { unverified(run); addSpan(run, unknown); }), /beyond the receipts/);
  assert.match(killed((run) => dropSpan(run, last(run))), /does not explain/);
  assert.match(killed((run) => { shorten(run); unverified(run); for (const { id } of run.receipts) if (!run.ledger!.operations.some(({ response }) => response === id)) dropSpan(run, id); }), /does not explain/);
  assert.match(killed((run) => { unverified(run); loseIn(run, 2); const id = last(run); dropSpan(run, id); run.receipts = run.receipts.filter((receipt) => receipt.id !== id); }), /have no receipt/);
  assert.match(killed(die), /never said/);
  assert.match(killed(() => {}, fork), /never said/);
  for (const kill of [{}, { what: "service", after: "x" }, { what: "disk", after: 1 }, { what: ["service"], after: [100] }, { what: "service", after: -1 }, { what: "service", after: "100" }, null]) assert.match(killed(() => {}, kill), /not one/);
  assert.match(killed((run) => { run.ledger!.verdict = "VERIFIED"; run.ledger!.problems = []; }, undefined, one("forkallie-inflight-")), /between the calls/);
});
test("matching duplicates in the receipts, the ledger and the spans are still wrong (B1)", () => {
  noticedIn([one("forkallie-between-0-"), one("stock-between-0-")], (run) => {
    const [first, second] = run.receipts.map(({ id }) => id);
    run.receipts[1]!.id = first!;
    reanswer(run, second!, first!);
    for (const operation of run.ledger?.operations ?? []) operation.response = first!;
  });
});
test("a receipt without an id is never excused as a lost export (B3)", () => {
  for (const name of stockFlush) for (const index of load(name).receipts.keys()) noticedIn([name], (run) => { delete (run.receipts[index] as { id?: string }).id; });
});
test("traces without any call are wrong, however many exports were lost (B5)", () => {
  noticedIn(stockFlush, (run) => {
    run.deliveries = [];
    run.receipts = run.receipts.slice(0, 2);
    lose(run, 3);
  });
});
test("a lost export excuses nothing about a call in flight (B4)", () => {
  noticedIn(inflight.filter((name) => name.startsWith("stock-")), (run) => {
    run.manifest.flush = true;
    lose(run, 1);
    reanswer(run, run.receipts[1]!.id, null);
  });
});
test("a second answer on one span is an answer too (B3)", () => {
  noticedIn(names, (run) => {
    for (const span of spans(run).filter(answer).slice(0, 1)) span.attributes!.push(text(answerKey, unknown));
  });
});
test("one span cannot answer for two receipts (B4)", () => {
  noticedIn([one("stock-between-0-"), one("forkallie-between-0-")], (run) => {
    const second = run.receipts[1]!.id;
    dropSpan(run, second);
    spans(run).find(answer)!.attributes!.push(text(answerKey, second));
  });
});
test("the table does not call matching duplicates a match (B1)", () => {
  const run = load(one("stock-between-0-"));
  const [first, second] = run.receipts.map(({ id }) => id);
  run.receipts[1]!.id = first!;
  reanswer(run, second!, first!);
  assert.equal(verifier.verify(save(run)).repairMatches, false);
});
test("an epoch is closed only when the ledger says 1 (B2)", () => {
  noticedIn(verified, (run) => { (run.ledger!.epochs[0] as { closed: unknown }).closed = "0"; });
});

// The call made before the capture, in a run with a kill

const kills = join(root, "evidence/2026-12-30-kills");
const killed = readdirSync(kills).sort();
const plan = (run: Run): string => (run.receipts as (Receipt & { asked: { task: string } })[]).find(({ asked }) => asked.task === "plan")!.id;
/** So that only the change itself can be what is wrong: with a kill, a run may be UNVERIFIED when it names a problem. */
const unsure = ({ ledger }: Run): void => void Object.assign(ledger!, { verdict: "UNVERIFIED", problems: [uncertain] });
const dropOperation = ({ ledger }: Run, id: string): void => {
  ledger!.operations = ledger!.operations.filter(({ response }) => response !== id);
  ledger!.count = ledger!.operations.length;
};
/** What the fork that died was charged for and told the ledger, both gone. */
const forgetTheDead = (run: Run): void => {
  const dead = run.manifest.machines.filter((machine) => (machine as { done?: unknown }).done === undefined).map(({ id }) => id);
  const living = new Set(run.ledger!.operations.filter(({ machine }) => !dead.includes(machine)).map(({ response }) => response));
  run.ledger!.operations = run.ledger!.operations.filter(({ machine }) => !dead.includes(machine));
  run.ledger!.count = run.ledger!.operations.length;
  const gone = run.receipts.filter(({ id }) => !living.has(id)).map(({ id }) => id);
  run.receipts = run.receipts.filter(({ id }) => living.has(id));
  for (const id of gone) dropSpan(run, id);
};

test("every recorded run with a kill is right, also when it is copied by these tests (E3)", () => {
  assert.equal(killed.length, 10);
  assert.deepEqual(killed.map((name) => [name, judge(join(kills, name))]).filter(([, why]) => why !== undefined), []);
  assert.deepEqual(killed.map((name) => [name, judge(save(load(name, kills)))]).filter(([, why]) => why !== undefined), []);
});

for (const what of ["fork", "service"]) {
  const runs = killed.filter((name) => name.includes(`-kill-${what}-`));
  const unnoticed = (change: Change): string[] => runs.filter((name) => changed(name, (run) => { unsure(run); change(run); }, kills) === undefined);

  test(`a killed ${what} may leave a run UNVERIFIED with a problem, so the next tests change one thing only (E3)`, () => {
    assert.equal(runs.length, 5);
    assert.deepEqual(unnoticed(() => {}), runs);
  });

  for (const [gone, change] of [
    ["span", (run: Run) => dropSpan(run, plan(run))],
    ["span's answer", (run: Run) => reanswer(run, plan(run), null)],
    ["operation", (run: Run) => dropOperation(run, plan(run))],
    ["operation's answer", (run: Run) => { const id = plan(run); Object.assign(run.ledger!.operations.find(({ response }) => response === id)!, { response: null, outcome: null }); }],
    ["span and operation", (run: Run) => { const id = plan(run); dropSpan(run, id); dropOperation(run, id); }],
  ] as const) {
    test(`a killed ${what} does not excuse the ${gone} of the call made before the capture (E3)`, () => {
      assert.deepEqual(unnoticed(change), [], "judged right in spite of the change");
    });
  }

  test(`a killed ${what} does not excuse it when the source says that it lost an export either (E3)`, () => {
    assert.deepEqual(unnoticed((run) => {
      run.manifest.machines[0]!.done.lost = "Error: Request timed out";
      dropSpan(run, plan(run));
    }), [], "judged right in spite of the change");
  });
}

test("a fork that died with nothing to show does not excuse the call made before the capture (E3)", () => {
  const runs = killed.filter((name) => name.includes("-kill-fork-"));
  const judged = (change: Change) => runs.filter((name) => changed(name, (run) => { unsure(run); forgetTheDead(run); change(run); }, kills) === undefined);
  assert.deepEqual(judged(() => {}), runs, "control: the rest of the change is excused");
  assert.deepEqual(judged((run) => { const id = plan(run); dropSpan(run, id); dropOperation(run, id); }), [], "judged right in spite of the change");
});

test("a run of an agent that is neither stock nor forkallie is wrong (E7)", () => {
  for (const agent of ["nobody", "Stock", "", undefined]) {
    assert.deepEqual(names.filter((name) => verifier.wrong({ ...verifier.verify(join(evidence, name)), agent: agent as string }) === undefined), [], `${agent}, in the row`);
    noticedIn(names, (run) => {
      run.tracesText = JSON.stringify(repaired(run));
      (run.manifest as { agent?: unknown }).agent = agent;
    });
  }
});

/** As a run was recorded before a report had the list of machines, and before a machine told its answers. */
const unlisted: Change = ({ ledger, manifest }) => {
  for (const key of ["machines", "carried"]) delete (ledger as unknown as Record<string, unknown>)[key];
  for (const epoch of ledger!.epochs) delete (epoch as { lacks?: unknown }).lacks;
  for (const { done } of manifest.machines) delete (done as { answers?: unknown } | undefined)?.answers;
};
test("a ledger's report is right with the list of machines, as it was recorded, and without it (F15)", () => {
  for (const [directory, runs] of [[evidence, withLedger], [kills, killed]] as const) {
    assert.deepEqual(runs.filter((name) => !("machines" in load(name, directory).ledger!)), [], "control: every recorded report has it");
    assert.deepEqual(runs.filter((name) => judge(join(directory, name)) !== undefined), []);
    assert.deepEqual(runs.filter((name) => changed(name, unlisted, directory) !== undefined), []);
  }
});

test("a ledger's report is right with what each machine carried and lacks, as it was recorded, and without it (G5)", () => {
  for (const [directory, runs] of [[evidence, withLedger], [kills, killed]] as const) {
    const recorded = runs.map((name) => load(name, directory).ledger!);
    assert.ok(recorded.every((ledger) => "carried" in ledger && ledger.epochs.every((epoch) => "lacks" in epoch)), "control: every recorded report has it");
    assert.deepEqual(runs.filter((name) => judge(join(directory, name)) !== undefined), []);
    const untold: Change = ({ ledger, manifest }) => {
      for (const { done } of manifest.machines) delete (done as { answers?: unknown } | undefined)?.answers;
      delete (ledger as { carried?: unknown }).carried;
      for (const epoch of ledger!.epochs) delete (epoch as { lacks?: unknown }).lacks;
    };
    assert.deepEqual(runs.filter((name) => changed(name, untold, directory) !== undefined), []);
  }
});

// K5: the marks of undone calls

const callIn = ({ resourceSpans }: OtlpTraces, id: string): OtlpSpan =>
  resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans: all }) => all)).find((span) => answer(span) === id)!;
const mark = (span: OtlpSpan, value: Record<string, unknown> = { boolValue: true }): void => void (span.attributes ??= []).push({ key: "forkallie.undone", value });
/** Records the repaired traces with these changes. */
const marking = (run: Run, change: (traces: OtlpTraces) => void): void => {
  const traces = repaired(run);
  change(traces);
  run.tracesText = JSON.stringify(traces, null, 1);
};
/** No run with a rollback is recorded in evidence/, so this makes one up: a recorded run of three machines, as if its first fork had replaced the first machine. */
const rollBack = ({ ledger, manifest }: Run): void => void Object.assign(ledger!, {
  carried: [], epochs: ledger!.epochs.map((epoch) => ({ ...epoch, lacks: [] })),
  machines: manifest.machines.map(({ id, from }, index) => ({ machine: id, from, replaces: index === 1 ? from : null })),
});
/** Its undone call is the one that the first machine made after the capture. */
const undoneCall = ({ ledger, manifest }: Run): string => ledger!.operations.find(({ machine, seq }) => machine === manifest.machines[0]!.id && seq === 2)!.response!;
const keptCall = ({ ledger, manifest }: Run, index = 0): string => ledger!.operations.find(({ machine, seq }) => machine === manifest.machines[index]!.id && seq === 1)!.response!;
const rolledBack = (change: (traces: OtlpTraces, run: Run) => void): string | undefined => changed(one("forkallie-between-2-"), (run) => {
  rollBack(run);
  marking(run, (traces) => change(traces, run));
});
const rightly = (traces: OtlpTraces, run: Run): void => mark(callIn(traces, undoneCall(run)));

test("K5: traces.json with the marks that belong is right", () => assert.equal(rolledBack(rightly), undefined));

test("K5: traces.json without a mark that belongs is noticed", () => assert.notEqual(rolledBack(() => {}), undefined));

for (const [what, change] of [
  ["on the replacement's call", (traces, run) => mark(callIn(traces, keptCall(run, 1)))],
  ["on the call before the point", (traces, run) => mark(callIn(traces, keptCall(run)))],
  ["on a span that is no call", (traces) => mark(traces.resourceSpans[0]!.scopeSpans[0]!.spans.find((span) => answer(span) === undefined)!)],
  ["that is false, on a call that was kept", (traces, run) => mark(callIn(traces, keptCall(run)), { boolValue: false })],
  ["twice on the undone call (derived)", rightly],
] as [string, typeof rightly][]) {
  test(`K5: a mark too many is noticed, ${what}`, () => assert.notEqual(rolledBack((traces, run) => {
    rightly(traces, run);
    change(traces, run);
  }), undefined));
}

test("K5: a mark on the wrong call in place of the right one is noticed", () =>
  assert.notEqual(rolledBack((traces, run) => mark(callIn(traces, keptCall(run, 1)))), undefined));

for (const value of [{ boolValue: false }, { stringValue: "true" }, { intValue: "1" }, {}]) {
  test(`K5: a mark whose value is ${JSON.stringify(value)} is noticed`, () => assert.notEqual(rolledBack((traces, run) => mark(callIn(traces, undoneCall(run)), value)), undefined));
}

test("K5: another change to a span is noticed beside the right marks", () => {
  for (const change of [(span: OtlpSpan) => void (span.name = "changed"), (span: OtlpSpan) => void (span.endTimeUnixNano += "0"), (span: OtlpSpan) => void span.attributes!.shift()]) {
    for (const which of [undoneCall, keptCall]) {
      assert.notEqual(rolledBack((traces, run) => {
        rightly(traces, run);
        change(callIn(traces, which(run)));
      }), undefined);
    }
  }
});

test("K5: a report of a run that was not rolled back expects no marks", () => {
  const straight = (marks: boolean): string | undefined => changed(one("forkallie-between-2-"), (run) => {
    rollBack(run);
    for (const machine of run.ledger!.machines) machine.replaces = null;
    marking(run, (traces) => { if (marks) mark(callIn(traces, keptCall(run))); });
  });
  assert.equal(straight(false), undefined);
  assert.notEqual(straight(true), undefined);
});

test("K5: an UNVERIFIED report of a run that was rolled back expects no marks", () => {
  const unverified = (marks: boolean): string | undefined => changed(one("forkallie-inflight-2-"), (run) => {
    assert.equal(run.ledger!.verdict, "UNVERIFIED", "control");
    rollBack(run);
    marking(run, (traces) => { if (marks) mark(callIn(traces, answers(run)[0]!)); });
  });
  assert.equal(unverified(false), undefined);
  assert.notEqual(unverified(true), undefined);
});

test("K5: a report from before rollback is right, and one mark in its traces is noticed", () => {
  for (const [directory, runs] of [[evidence, withLedger], [kills, killed]] as const) {
    assert.ok(runs.length > 0 && runs.every((name) => "machines" in load(name, directory).ledger!), "control: every recorded report has the list");
    assert.deepEqual(runs.filter((name) => changed(name, unlisted, directory) !== undefined), []);
    assert.deepEqual(runs.filter((name) => changed(name, (run) => { unlisted(run); marking(run, (traces) => mark(callIn(traces, answers(run)[0]!))); }, directory) === undefined), []);
  }
});

test("K5 (derived): a mark in the traces of a run without a ledger is noticed", () => {
  noticedIn(names.filter((name) => !withLedger.includes(name)), (run) => marking(run, (traces) => mark(callIn(traces, answers(run)[0]!))));
});

// L9

for (const which of [undoneCall, keptCall]) {
  const what = which === undoneCall ? "the undone call" : "a kept call";
  /** The right traces, and a delivery whose copies of this call carry a mark that the agent made up. */
  const forging = (change: (traces: OtlpTraces, run: Run) => void): string | undefined => changed(one("forkallie-between-2-"), (run) => {
    rollBack(run);
    marking(run, (traces) => change(traces, run));
    for (const span of spans(run).filter((candidate) => answer(candidate) === which(run))) mark(span);
  });

  test(`L9: a mark delivered with ${what} changes nothing about which traces are right`, () => assert.equal(forging(rightly), undefined));

  test(`L9: a mark that only came with the delivery of ${what} is noticed in traces.json`, () => assert.notEqual(forging((traces, run) => {
    rightly(traces, run);
    mark(callIn(traces, which(run)));
  }), undefined));
}

test("L9: a delivered mark in a run whose report expects none is noticed in traces.json, and right without it", () => {
  const forging = (kept: boolean): string | undefined => changed(one("forkallie-between-2-"), (run) => {
    const id = keptCall(run);
    marking(run, (traces) => { if (kept) mark(callIn(traces, id)); });
    for (const span of spans(run).filter((candidate) => answer(candidate) === id)) mark(span);
  });
  assert.equal(forging(false), undefined);
  assert.notEqual(forging(true), undefined);
});
