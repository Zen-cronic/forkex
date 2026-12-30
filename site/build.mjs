// Builds public/index.html from src/page.html, site.json and the recorded runs in ../evidence, and stops when a recording disagrees with the page.
// `node site/build.mjs --check` fails when the committed page is out of date.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chart } from "./public/chart.js";

const here = dirname(fileURLToPath(import.meta.url));
const evidence = join(here, "../evidence");
const read = (...path) => readFileSync(join(...path), "utf8");
const json = (...path) => JSON.parse(read(...path));
const site = json(here, "site.json");
const must = (holds, what) => { if (!holds) throw new Error(what); };
const attribute = (span, key) => span.attributes?.find((a) => a.key === key)?.value.stringValue;

function find(folder, start) {
  const found = readdirSync(join(evidence, folder)).filter((name) => name.replace(/-[0-9a-f]{6}$/, "") === start);
  must(found.length === 1, `expected one run named ${start} in ${folder}, found ${found.length}`);
  return load(folder, found[0]);
}
function load(folder, name) {
  const file = (what) => json(evidence, folder, name, what);
  const manifest = file("manifest.json"), ledger = file("ledger.json");
  const receipts = read(evidence, folder, name, "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line)).map(({ id, at }) => ({ id, at: Date.parse(at) })).sort((a, b) => a.at - b.at);
  const spans = file("deliveries.json").flatMap(({ machine, otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)).filter((s) => s.name === "chat")
    .map((s) => ({ machine, answer: attribute(s, "gen_ai.response.id"), start: Number(s.startTimeUnixNano) / 1e6, end: Number(s.endTimeUnixNano) / 1e6 })));
  must(manifest.outcome === "completed", `${name} did not complete`);
  must(ledger.verdict === "VERIFIED" && ledger.count === receipts.length, `${name}: the ledger and the receipts disagree`);
  must([...ledger.operations.map(({ response }) => response)].sort().join() === receipts.map(({ id }) => id).sort().join(), `${name}: the ledger names other calls than the receipts`);
  return { name, folder, manifest, receipts, spans, file };
}

/**
 * A run as the chart draws it, in milliseconds since the first call. All times are recorded ones:
 * a call is the time on the provider's receipt, a machine started from a point counts from its own first answer to us, and the run ends when everything was read.
 */
function timed(run) {
  const { manifest: { machines, startedAt, elapsedMs }, receipts, spans } = run, zero = receipts[0].at, end = Date.parse(startedAt) + elapsedMs;
  // The provider and the machines have clocks of their own. A receipt must fall within its call on the machine that made it.
  for (const { id, at } of receipts) must(spans.some(({ answer, start, end: stop }) => answer === id && at >= start - 1 && at <= stop + 1), `${run.name}: the clocks do not agree on ${id}`);
  const when = new Map(receipts.map(({ id, at }) => [id, at]));
  const lives = machines.map(({ waiting, done, from }) => {
    const known = waiting.answers.length, began = from ? waiting.wall : null, calls = done.answers.slice(from ? known : 0);
    must(calls.every((id) => when.has(id)) && done.wall <= end, `${run.name}: a machine remembers a call without a receipt`);
    return { began, known, steps: calls.map((id, i) => [when.get(id) - zero, (from ? known : 0) + i + 1]), remembers: done.answers.length };
  });
  return { zero, end: end - zero, made: [[-1000, 0], ...receipts.map(({ at }, i) => [at - zero, i + 1])], lives };
}

const back = find("2026-12-30-rollbacks", "forkallie-between-rollback-twice-0"), copy = find("2026-12-30-local", "forkallie-between-2");

function rolledBack() {
  const { zero, end, made, lives } = timed(back), { undone } = back.file("undone.json"), last = back.manifest.machines.at(-1);
  const forgotten = back.receipts.filter(({ id }) => !last.done.answers.includes(id)).map(({ id }) => id);
  must(undone.sure && undone.undone.map(({ response }) => response).sort().join() === forgotten.sort().join(), "the undone calls are not the ones the last machine has forgotten");
  const numberOf = (id) => back.receipts.findIndex((receipt) => receipt.id === id) + 1;
  // One pen: the machine in place. At a rollback it falls to what the new machine remembers.
  const kept = [[-1000, 0], ...lives.flatMap(({ began, known, steps }) => [...(began ? [[began - zero, known]] : []), ...steps])];
  must(kept.every(([t], i) => !i || t > kept[i - 1][0]), "the rollback run is out of order");
  return { name: back.name, end, made, machines: [kept], undone: forgotten.length, remembers: last.done.answers.length,
    remembered: last.done.answers.map(numberOf), forgotten: forgotten.map(numberOf),
    marks: lives.flatMap(({ began, steps }, i) => {
      if (!began) return [];
      const before = back.manifest.machines[i - 1].done.answers, now = back.manifest.machines[i].waiting.answers, lost = before.filter((id) => !now.includes(id)).map(numberOf);
      must(lost.length === 1, "a rollback undid more or less than one call");
      return [{ when: began - zero, until: steps[0][0], words: ["Rolled back", `call ${lost[0]} undone`] }];
    }) };
}
function copied() {
  const { zero, end, made, lives } = timed(copy), order = lives.map((life) => ({ ...life, first: life.steps.at(-1)[0] })).sort((a, b) => a.first - b.first);
  const first = Math.min(...lives.filter(({ began }) => began).map(({ began }) => began - zero));
  // One line until the copy, then three side by side. The machine that calls first gets the outer lane, so that no line crosses another.
  const machines = order.map(({ began, known, steps }, lane) => (began ? [[began - zero, known, lane], ...steps] : [[-1000, 0], ...steps.filter(([t]) => t < first), [first, steps.filter(([t]) => t < first).length, lane], ...steps.filter(([t]) => t >= first)]));
  must(lives.every(({ remembers }) => remembers === lives[0].remembers), "the copies remember different numbers of calls");
  return { name: copy.name, end, made, machines, undone: 0, remembers: lives[0].remembers, marks: [{ when: first, until: machines[0][1][0], words: ["Forked", `${lives.length - 1} copies start`] }] };
}

const runs = { back: rolledBack(), copy: copied() };
const { back: b, copy: c } = runs;
const calls = (count) => `${count} model ${count === 1 ? "call" : "calls"}`;
must(b.machines[0].length && back.manifest.machines.length === 3 && b.made.length - 1 === 4 && b.remembers === 2 && b.undone === 2, "the first screen says 4 made, 2 remembered, 2 undone, after two rollbacks");
must(b.remembered.join() === "1,4" && b.forgotten.join() === "2,3", "the first screen says calls 1 and 4 are remembered, and 2 and 3 undone");
must(copy.manifest.machines.length === 3 && c.made.length - 1 === 4 && c.remembers === 2, "the first screen says 3 machines made 4 calls and each remembers 2");

b.label = `Round recorder chart. The red pen stands at ${b.made.length - 1} calls made and the blue pen at ${b.remembers} remembered, so ${b.undone} are undone. The blue line falls back at each of the two rollbacks. The red line never falls.`;
c.label = `Round recorder chart. The red pen stands at ${c.made.length - 1} calls made. Three blue lines, one for each machine, all stand at ${c.remembers} remembered.`;

const values = {
  ...site,
  runs: JSON.stringify(runs),
  chartBack: chart(b),
  callsMade: calls(b.made.length - 1), backRemembered: b.remembered.join(" and "), backUndone: b.forgotten.join(" and "), backLabel: b.label,
  copyMachines: String(copy.manifest.machines.length), copyRemembers: String(c.remembers), copyMade: String(c.made.length - 1),
};
const page = read(here, "src/page.html").replace(/\{\{(\w+)\}\}/g, (whole, key) => {
  must(key in values, `nothing fills ${whole}`);
  return values[key];
});
const path = join(here, "public/index.html");
if (!process.argv.includes("--check")) writeFileSync(path, page);
else if (readFileSync(path, "utf8") !== page) { console.error("index.html is out of date: run node site/build.mjs"); process.exitCode = 1; }
