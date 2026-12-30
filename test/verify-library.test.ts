// P3: the pair whose call spans the OpenAI instrumentation writes is judged as the hand-written pair is. The recordings are
// those of one `--library` round. They are found by agent and case, so a newer round can take their place.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "../src/core/ledger.ts";
import { undoneAnswers } from "../src/core/memory.ts";
import type { Delivery, OtlpSpan, OtlpTraces } from "../src/core/otlp.ts";
import { markUndone, repair, toOtlp } from "../src/core/repair.ts";
import { brief, table, verify, wrong } from "../src/verify.ts";

const root = join(import.meta.dirname, ".."), evidence = join(root, "evidence/2026-12-30-library");
const scratch = mkdtempSync(join(tmpdir(), "forkallie-verify-library-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface Manifest { run: string; agent: string; rollback?: string; machines: { id: string; from: string | null }[] }
interface Run { manifest: Manifest; deliveries: Delivery[]; ledger: Report | null; receipts: { id: string }[]; traces: OtlpTraces }
const names = readdirSync(evidence).sort();
const json = <T>(name: string, file: string): T => JSON.parse(readFileSync(join(evidence, name, file), "utf8")) as T;
const load = (name: string): Run => ({
  manifest: json(name, "manifest.json"), deliveries: json(name, "deliveries.json"), traces: json(name, "traces.json"),
  ledger: existsSync(join(evidence, name, "ledger.json")) ? json(name, "ledger.json") : null,
  receipts: readFileSync(join(evidence, name, "receipts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { id: string }),
});
const only = (accept: (manifest: Manifest) => boolean): string => {
  const found = names.filter((name) => accept(json(name, "manifest.json")));
  assert.equal(found.length, 1, String(found));
  return found[0]!;
};
const plain = only(({ agent }) => agent === "openai");
const forked = only(({ agent, rollback }) => agent === "openai-forkallie" && rollback === undefined);
const rolledBack = only(({ agent, rollback }) => agent === "openai-forkallie" && rollback === "once");

let made = 0;
/** What is wrong with a copy of a run that `change` was made to. */
function judge(name: string, change: (run: Run) => void): string | undefined {
  const run = load(name), before = JSON.stringify(run), directory = join(scratch, String(++made));
  change(run);
  assert.notEqual(JSON.stringify(run), before, `nothing was changed in ${name}`);
  cpSync(join(evidence, name), directory, { recursive: true });
  for (const file of ["manifest", "deliveries", "traces"] as const) writeFileSync(join(directory, `${file}.json`), JSON.stringify(run[file]));
  if (run.ledger) writeFileSync(join(directory, "ledger.json"), JSON.stringify(run.ledger));
  else rmSync(join(directory, "ledger.json"), { force: true });
  writeFileSync(join(directory, "receipts.jsonl"), run.receipts.map((receipt) => `${JSON.stringify(receipt)}\n`).join(""));
  return wrong(verify(directory));
}
/** That the change is noticed for what it is, and not because the agent is unknown. */
const notices = (name: string, change: (run: Run) => void): void => assert.doesNotMatch(judge(name, change) ?? "there is no agent called wrong", /^there is no agent called/, name);
/** The traces made again, as the service would, so that they alone do not give a change away. */
const remake = (run: Run, declared = run.manifest.agent !== "openai"): void => {
  const lineage = new Map(declared ? run.manifest.machines.flatMap(({ id, from }) => (from === null ? [] : [[id, from] as const])) : []);
  const repaired = repair(run.deliveries, lineage);
  run.traces = JSON.parse(JSON.stringify(toOtlp(run.ledger ? markUndone(repaired, undoneAnswers(run.ledger)) : repaired))) as OtlpTraces;
};
const scopes = (traces: OtlpTraces) => traces.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans);
const value = (span: OtlpSpan, name: string): unknown => span.attributes?.find(({ key }) => key === name)?.value["stringValue"];
const isMark = ({ key }: { key: string }): boolean => key === "forkallie.undone";

test("P3: each run of the round is right, and its row is the one that is due", () => {
  assert.equal(names.length, 3);
  const row = (name: string): unknown[] => {
    const r = verify(join(evidence, name));
    assert.equal(wrong(r), undefined, name);
    return [r.machines, r.delivered, r.ids, r.repaired, r.receipts, r.ledger, r.ledgerVerdict, r.undone, r.repairMatches, r.ledgerMatches];
  };
  assert.deepEqual(row(plain), [3, 6, 2, 4, 4, null, null, null, true, null]);
  assert.deepEqual(row(forked), [3, 6, 4, 4, 4, 4, "VERIFIED", 0, true, true]);
  assert.deepEqual(row(rolledBack), [2, 4, 3, 3, 3, 3, "VERIFIED", 1, true, true]);
});

test("P3: the tables name the agent, and the short one fits a terminal", () => {
  const rows = [plain, forked, rolledBack].map((name) => verify(join(evidence, name)));
  for (const text of [table(rows).split("\n").slice(2), brief(rows).split("\n").slice(1)]) {
    assert.deepEqual(text.map((line) => /openai(-forkallie)?/.exec(line)?.[0]), ["openai", "openai-forkallie", "openai-forkallie"]);
  }
  assert.deepEqual(brief(rows).split("\n").filter((line) => line.length > 100), []);
});

test("P3: the calls are spans that the library wrote, with nothing of the hand-written agent, and one of them has the mark", () => {
  for (const name of names) for (const { scope, spans } of scopes(load(name).traces) as { scope?: { name?: string }; spans: OtlpSpan[] }[]) for (const span of spans) {
    assert.equal(value(span, "gen_ai.operation.name") === "chat", scope?.name === "@opentelemetry/instrumentation-openai", span.name);
    assert.notEqual(span.name, "chat");
    assert.equal(value(span, "forkallie.operation"), undefined);
  }
  const run = load(rolledBack), marked = scopes(run.traces).flatMap(({ spans }) => spans).filter(({ attributes }) => attributes?.some(isMark));
  assert.deepEqual(marked.map((span) => value(span, "gen_ai.response.id")), [...undoneAnswers(run.ledger!)]);
  assert.equal(marked.length, 1);
});

test("P3: an agent of another name is refused as before", () => {
  for (const agent of ["", "openai-", "OpenAI", "openai-stock", "constructor", "chat"]) for (const name of names) {
    assert.equal(judge(name, ({ manifest }) => void (manifest.agent = agent)), `there is no agent called ${agent}`);
  }
});

test("P3: the plain one does not pass for the other, and a rollback does not pass as the plain one's", () => {
  notices(plain, ({ manifest }) => void (manifest.agent = "openai-forkallie"));
  notices(rolledBack, ({ manifest }) => void (manifest.agent = "openai"));
});

/** The source gets an id that sorts last. Only then is it sure that a repair with a lineage and one without differ. */
const sourceLast = (run: Run): void => void Object.assign(run, JSON.parse(JSON.stringify(run).replaceAll(run.manifest.machines[0]!.id, "mch_ffffffffffffffffffff")));
test("P3: the traces of the plain one are those of a repair that was told of no machines, and of the other one that was", () => {
  const remade = (declared: boolean) => (run: Run): void => (sourceLast(run), remake(run, declared));
  assert.equal(judge(plain, remade(false)), undefined);
  assert.equal(judge(forked, remade(true)), undefined);
  notices(plain, remade(true));
  notices(forked, remade(false));
});

test("P3: after a flush the plain one may lose a fork's export and say so, as the hand-written one may", () => {
  const lose = (flush: boolean) => (run: Run): void => {
    const fork = run.manifest.machines.at(-1)! as { id: string; done?: { lost?: string } };
    run.deliveries = run.deliveries.filter(({ machine }) => machine !== fork.id);
    Object.assign(run.manifest, { flush });
    fork.done!.lost = "Error: socket hang up";
    remake(run);
  };
  assert.equal(judge(plain, lose(true)), undefined);
  assert.equal(judge(plain, lose(false)), "1 receipt(s) have no repaired span, and 0 could be excused");
});

/** One more span of the library, for a call that was never answered. */
const unanswered = (run: Run): void => {
  const scope = scopes(run.deliveries[0]!.otlp).find(({ spans }) => spans.some((span) => value(span, "gen_ai.operation.name") === "chat"))!;
  const span = structuredClone(scope.spans.find((each) => value(each, "gen_ai.operation.name") === "chat")!);
  scope.spans.push({ ...span, spanId: "00000000000000aa", attributes: span.attributes!.filter(({ key }) => key !== "gen_ai.response.id") });
  remake(run);
};
test("P3: a call of the library without an answer is still a call", () => {
  for (const name of names) assert.equal(judge(name, unanswered), "1 repaired span(s) have no answer");
});

const breaks: Record<string, { change: (run: Run) => void; which: readonly string[] }> = {
  "a receipt too few": { change: ({ receipts }) => void receipts.pop(), which: names },
  "a receipt too many": { change: ({ receipts }) => void receipts.push({ ...receipts[0]!, id: "msg_more" }), which: names },
  "no ledger": { change: (run) => void (run.ledger = null), which: [forked, rolledBack] },
  "UNVERIFIED": { change: ({ ledger }) => void (ledger!.verdict = "UNVERIFIED"), which: [forked, rolledBack] },
  "a problem under VERIFIED": { change: ({ ledger }) => void ledger!.problems.push({ kind: "unclosed", detail: "one" }), which: [forked, rolledBack] },
  "an operation too few": { change: ({ ledger }) => { ledger!.operations.pop(); ledger!.count--; }, which: [forked, rolledBack] },
  "no mark": { change: ({ traces }) => { for (const { spans } of scopes(traces)) for (const span of spans) span.attributes = (span.attributes ?? []).filter((each) => !isMark(each)); }, which: [rolledBack] },
  "a mark on each call": { change: ({ traces }) => {
    for (const { spans } of scopes(traces)) for (const span of spans) if (value(span, "gen_ai.response.id") && !span.attributes!.some(isMark)) span.attributes!.push({ key: "forkallie.undone", value: { boolValue: true } });
  }, which: [rolledBack, forked] },
  "a rollback without its case": { change: ({ manifest }) => void delete manifest.rollback, which: [rolledBack] },
  "a rollback of the plain one": { change: ({ manifest }) => void (manifest.rollback = "once"), which: [plain] },
};
for (const [what, { change, which }] of Object.entries(breaks)) test(`P3: ${what} is noticed`, () => {
  for (const name of which) notices(name, change);
});

test("P3: the control finds runs to break in the folder, and each break that fits one is noticed", () => {
  const { status, stdout } = spawnSync(process.execPath, [join(root, "scripts/tamper.ts"), evidence], { encoding: "utf8" });
  assert.equal(status, 0, stdout);
  const lines = stdout.trim().split("\n"), noticed = (what: string): number => Number(lines.find((line) => line.startsWith(`- noticed: ${what} (`))?.match(/\((\d+) run/)?.[1] ?? 0);
  assert.deepEqual(["no receipts", "one answered receipt removed", "no repaired traces"].map(noticed), [3, 3, 3]);
  assert.deepEqual(["a fork's work counted as its source's", "one operation too many", "a failed operation under VERIFIED"].map(noticed), [2, 2, 2]);
  assert.deepEqual(["an undone mark removed", "a call taken out of the list of undone ones", "an answer added to a machine's own memory", "the last delivery of the replacement given to the machine it replaced", "the case removed from the manifest"].map(noticed), [1, 1, 1, 1, 1]);
  // Nothing was killed in this round.
  assert.deepEqual(lines.filter((line) => !line.startsWith("- noticed: ")), ["- not tried, for want of a run it could break: the killed machine's last state removed"]);
});
