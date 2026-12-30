// A recording is judged by its agent's name, so a run under another agent's name has to be noticed. Each recorded run is
// tried under the names of the three others. The control does the same.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Delivery, OtlpSpan } from "../src/core/otlp.ts";
import { repair, toOtlp } from "../src/core/repair.ts";
import { verify, wrong } from "../src/verify.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkallie-labels-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const agents = ["stock", "openai", "forkallie", "openai-forkallie"] as const;
interface Manifest { run: string; agent: string; rollback?: string; machines: { id: string }[] }
const json = <T>(directory: string, file: string): T => JSON.parse(readFileSync(join(directory, file), "utf8")) as T;
const runs = ["local", "kills", "rollbacks", "library"].flatMap((folder) => {
  const base = join(root, `evidence/2026-12-30-${folder}`);
  return readdirSync(base).map((name) => ({ name, directory: join(base, name), agent: json<Manifest>(join(base, name), "manifest.json").agent }));
});
const of = (agent: string) => runs.filter((run) => run.agent === agent);
let made = 0;
/** What is wrong with a copy, after `change` was made to its files. */
function judge(directory: string, change: (copy: string) => void): string | undefined {
  const copy = join(scratch, String(++made));
  cpSync(directory, copy, { recursive: true });
  change(copy);
  return wrong(verify(copy));
}
const put = (copy: string, file: string, value: unknown): void => writeFileSync(join(copy, file), JSON.stringify(value));

test("every recorded run is right under its own name", () => {
  assert.equal(runs.length, 35);
  for (const agent of agents) assert.ok(of(agent).length > 0, `control: a run of ${agent}`);
  for (const { name, directory } of runs) assert.equal(judge(directory, () => {}), undefined, name);
});

for (const own of agents) for (const other of agents) if (own !== other) test(`no recorded run of ${own} passes as one of ${other}`, () => {
  const passed = of(own).filter(({ directory }) => judge(directory, (copy) => {
    // The run is given a name that fits, too, or that alone would give it away.
    const manifest = json<Manifest>(copy, "manifest.json");
    put(copy, "manifest.json", { ...manifest, agent: other, run: manifest.run.replace(own, other) });
  }) === undefined);
  assert.deepEqual(passed.map(({ name }) => name), []);
});

const only = /only Forkallie writes/;
test("a run without Forkallie may hold nothing that only Forkallie writes", () => {
  const ledger = json(of("openai-forkallie")[0]!.directory, "ledger.json");
  for (const { name, directory } of [...of("stock"), ...of("openai")]) {
    assert.match(judge(directory, (copy) => put(copy, "ledger.json", ledger)) ?? "right", only, name);
    assert.match(judge(directory, (copy) => put(copy, "ledger.json", null)) ?? "right", only, `${name}: a ledger file that says nothing`);
    assert.match(judge(directory, (copy) => put(copy, "undone.json", {})) ?? "right", only, name);
    // The key that the ledger gave, on a span as it was delivered. The traces are made again, so that they agree.
    assert.match(judge(directory, (copy) => {
      const deliveries = json<Delivery[]>(copy, "deliveries.json");
      (spansOf(deliveries)[0]!.span.attributes ??= []).push({ key: "forkallie.operation", value: { stringValue: "epoch#1" } });
      put(copy, "deliveries.json", deliveries);
      put(copy, "traces.json", toOtlp(repair(deliveries)));
    }) ?? "right", only, name);
  }
});

interface Scope { scope?: { name?: string }; spans: OtlpSpan[] }
const spansOf = (deliveries: Delivery[]): { span: OtlpSpan; within: Scope }[] =>
  deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap(({ scopeSpans }) => (scopeSpans as Scope[]).flatMap((within) => within.spans.map((span) => ({ span, within })))));
test("one call that somebody else wrote is enough, and it may be the undone one", () => {
  for (const { name, directory } of runs) {
    const ids = new Set(spansOf(json<Delivery[]>(directory, "deliveries.json")).flatMap(({ span }) => (span.attributes ?? []).filter(({ key }) => key === "gen_ai.response.id").map(({ value }) => value["stringValue"])));
    assert.ok(ids.size > 0, name);
    for (const id of ids) assert.match(judge(directory, (copy) => {
      // As the file has it: only the name of who wrote that call is another. That is noticed before the traces are compared.
      const deliveries = json<Delivery[]>(copy, "deliveries.json"), isLibrary = name.startsWith("openai");
      for (const { span, within } of spansOf(deliveries)) if (span.attributes?.some(({ value }) => value["stringValue"] === id)) {
        within.spans = within.spans.filter((each) => each !== span);
        deliveries.find(({ otlp }) => otlp.resourceSpans.some(({ scopeSpans }) => (scopeSpans as Scope[]).includes(within)))!.otlp.resourceSpans[0]!.scopeSpans.push({ scope: { name: isLibrary ? "coding-agent" : "@opentelemetry/instrumentation-openai" }, spans: [span] });
      }
      put(copy, "deliveries.json", deliveries);
    }) ?? "right", /model call.* written by/, name);
  }
});

test("the control tries each run under the name of another agent, and it is noticed", () => {
  for (const [folder, count] of [["local", 18], ["rollbacks", 4], ["library", 3]] as const) {
    const { status, stdout } = spawnSync(process.execPath, [join(root, "scripts/tamper.ts"), join(root, `evidence/2026-12-30-${folder}`)], { encoding: "utf8" });
    assert.equal(status, 0, stdout);
    for (const what of ["the agent called by the name of the one with or without Forkallie", "the agent called by the name of the one whose spans somebody else writes"]) assert.ok(stdout.includes(`- noticed: ${what} (${count} run(s))`), `${folder}: ${what}\n${stdout}`);
  }
});

test("the run's own name says which agent it was, also once all that Forkallie wrote is gone", () => {
  for (const { name, directory, agent } of runs) for (const other of agents) if (other !== agent) {
    const why = judge(directory, (copy) => {
      put(copy, "manifest.json", { ...json<Manifest>(copy, "manifest.json"), agent: other });
      for (const file of ["ledger.json", "undone.json"]) rmSync(join(copy, file), { force: true });
    });
    assert.match(why ?? "right", /the name of the run/, `${name} as ${other}`);
  }
  for (const run of ["", "openai", "a-run"]) {
    assert.match(judge(of("openai")[0]!.directory, (copy) => put(copy, "manifest.json", { ...json<Manifest>(copy, "manifest.json"), run })) ?? "right", /the name of the run/, String(run));
  }
});

test("a model call whose writer is unknown or not named is refused, for every agent", () => {
  for (const { name, directory } of runs) for (const scope of [undefined, null, {}, { name: "" }, { name: "somebody" }]) {
    assert.match(judge(directory, (copy) => {
      const deliveries = json<Delivery[]>(copy, "deliveries.json");
      for (const { span, within } of spansOf(deliveries)) if (span.attributes?.some(({ key }) => key === "gen_ai.response.id")) Object.assign(within, { scope });
      put(copy, "deliveries.json", deliveries);
    }) ?? "right", /model call.* written by/, `${name}: ${JSON.stringify(scope)}`);
  }
});
