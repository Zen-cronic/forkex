// Builds public/index.html from src/page.html, site.json and the recorded runs in ../evidence, and stops when a recording disagrees with the page.
// `node site/build.mjs --check` fails when the committed page is out of date.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chart, readout } from "./public/chart.js";
import { asking, askingNarrow, readings, reason, times, word } from "./figures.mjs";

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
  return { name, folder, manifest, ledger, receipts, spans, file };
}

/**
 * A run as the chart draws it, in milliseconds since the first call. All times are recorded ones:
 * a call is the time on the provider's receipt, a machine started from a point counts from its own first answer to us, and the run ends when everything was read.
 */
function timed(run) {
  const { manifest: { machines, startedAt, elapsedMs }, ledger, receipts, spans } = run, zero = receipts[0].at, end = Date.parse(startedAt) + elapsedMs;
  // The provider and the machines have clocks of their own. A receipt must fall within its call on the machine that made it.
  // A copy sends the same span again, so only the span from that machine counts.
  const maker = new Map(ledger.operations.map(({ response, machine }) => [response, machine]));
  for (const { id, at } of receipts) must(spans.some(({ machine, answer, start, end: stop }) => machine === maker.get(id) && answer === id && at >= start - 1 && at <= stop + 1), `${run.name}: the clocks do not agree on ${id}`);
  const when = new Map(receipts.map(({ id, at }) => [id, at]));
  const lives = machines.map(({ waiting, done, from }) => {
    const known = waiting.answers.length, began = from ? waiting.wall : null, calls = done.answers.slice(from ? known : 0);
    must(done.answers.every((id) => when.has(id)) && waiting.answers.every((id, i) => id === done.answers[i]) && done.wall <= end, `${run.name}: a machine remembers a call without a receipt`);
    return { began, known, steps: calls.map((id, i) => [when.get(id) - zero, (from ? known : 0) + i + 1]), remembers: done.answers.length };
  });
  return { zero, end: end - zero, made: [[-1000, 0], ...receipts.map(({ at }, i) => [at - zero, i + 1])], lives };
}

const back = find("2026-12-30-rollbacks", "forkex-between-rollback-twice-0"), copy = find("2026-12-30-local", "forkex-between-2");

function rolledBack() {
  const { zero, end, made, lives } = timed(back), { undone } = back.file("undone.json"), last = back.manifest.machines.at(-1);
  const forgotten = back.receipts.filter(({ id }) => !last.done.answers.includes(id)).map(({ id }) => id);
  must(undone.sure && undone.undone.map(({ response }) => response).sort().join() === [...forgotten].sort().join(), "the undone calls are not the ones the last machine has forgotten");
  const numberOf = (id) => back.receipts.findIndex((receipt) => receipt.id === id) + 1;
  // One pen: the machine in place. At a rollback it falls to what the new machine remembers.
  const kept = [[-1000, 0], ...lives.flatMap(({ began, known, steps }) => [...(began ? [[began - zero, known]] : []), ...steps])];
  must(kept.every(([t], i) => !i || t > kept[i - 1][0]), "the rollback run is out of order");
  // Which calls the machine in place remembers, for the blue pen: a count alone could be read as calls 1 and 2.
  const listed = (count, machine) => { const which = machine.done.answers.slice(0, count).map(numberOf); return which.length ? `${which.length === 1 ? "call" : "calls"} ${which.join(" and ")}` : ""; };
  const names = lives.flatMap(({ began, known, steps }, i) => [...(began ? [[began - zero, known]] : []), ...steps].map(([when, count]) => [when, listed(count, back.manifest.machines[i])]));
  return { name: back.name, end, made, machines: [kept], names, undone: forgotten.length, remembers: last.done.answers.length,
    remembered: last.done.answers.map(numberOf), forgotten: forgotten.map(numberOf),
    marks: lives.flatMap(({ began, steps }, i) => {
      if (!began) return [];
      const before = back.manifest.machines[i - 1].done.answers, now = back.manifest.machines[i].waiting.answers, lost = before.filter((id) => !now.includes(id)).map(numberOf);
      must(lost.length === 1, "a rollback undid more or less than one call");
      return [{ when: began - zero, until: steps[0][0], lost: lost[0], words: ["Rolled back", `call ${lost[0]} undone`] }];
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
const copyBefore = copy.manifest.machines.find(({ from }) => from).waiting.answers.length;
const calls = (count) => `${count} model ${count === 1 ? "call" : "calls"}`;
const Word = (count) => word(count).replace(/^./, (letter) => letter.toUpperCase());
must(b.remembered.length > 1 && b.forgotten.length > 1, "the first screen says calls in the plural, for the remembered and the undone ones");
must(copy.manifest.machines.length > 2 && c.remembers > copyBefore, "the first screen says that copies started and that each machine called again");

b.label = `Round recorder chart. The red pen stands at ${b.made.length - 1} calls made and the blue pen at ${b.remembers} remembered, ${b.names.at(-1)[1]}, so ${b.undone} are undone. The blue line falls back at each of the ${word(b.marks.length)} rollbacks. The red line never falls.`;
c.label = `Round recorder chart. The red pen stands at ${c.made.length - 1} calls made. ${Word(c.machines.length)} blue lines, one for each machine, all stand at ${c.remembers} remembered.`;

// Any recorded run, as counts. The check in ../src/verify.ts goes much further, this one covers what the page says.
const folders = ["2026-12-30-local", "2026-12-30-rollbacks", "2026-12-30-kills", "2026-12-30-library"];
const recorded = folders.flatMap((folder) => readdirSync(join(evidence, folder)).map((name) => {
  const lines = read(evidence, folder, name, "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line).id), ledger = readdirSync(join(evidence, folder, name)).includes("ledger.json") ? json(evidence, folder, name, "ledger.json") : null;
  const spans = json(evidence, folder, name, "deliveries.json").flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter((s) => attribute(s, "gen_ai.response.id"));
  const ours = name.includes("forkex"), verified = ledger?.verdict === "VERIFIED";
  must(ours === Boolean(ledger?.verdict), `${name}: a ledger where there should be none, or none where there should be one`);
  must(!verified || (ledger.count === lines.length && ledger.operations.map(({ response }) => response).sort().join() === [...lines].sort().join()), `${name}: VERIFIED, but the receipts name other calls`);
  must(!ours || verified || ledger.problems.length > 0, `${name}: UNVERIFIED without a reason`);
  return { folder, start: name.replace(/-[0-9a-f]{6}$/, ""), ours, verified, calls: lines.length, spans: spans.length, ids: new Set(spans.map((s) => s.spanId)).size, answers: new Set(spans.map((s) => attribute(s, "gen_ai.response.id"))).size, why: ours && !verified ? reason(json(evidence, folder, name, "manifest.json"), ledger) : null };
}));
const run = (start) => recorded.find((one) => one.folder === folders[0] && one.start === start);
const traces = [["stock-before-2", ["Forked before", "the first call"]], ["stock-between-2", ["Between", "the two calls"]], ["stock-after-2", ["After", "both calls"]]].map(([start, words]) => ({ ...run(start), words }));
must(traces.every(({ spans, ids }) => spans === traces[0].spans && ids === traces[0].ids), "the trace no longer reads the same in the three runs");
must(traces.map(({ calls }) => calls).join() === "6,4,2", "the drawing of the trace is made for 6, 4 and 2 calls");
must(traces.at(-1).calls === c.remembers, "a fork after the last call no longer shows how many calls the agent makes");
const lost = run("stock-between-flush-2");
must(lost.answers < lost.calls, "the run with lost reports lost none");

must(traces.every(({ answers, calls }) => answers === calls), "counting answer IDs no longer works in the three runs");

const ours = recorded.filter((one) => one.ours), stock = recorded.filter((one) => !one.ours), of = (index) => ours.filter((one) => one.folder === folders[index]), verified = ours.filter((one) => one.verified);
const count = (index, start) => { const found = of(index).filter((one) => start.test(one.start)).length; must(found > 0, `no run like ${start} in ${folders[index]}`); return found; };
must(of(2).every(({ start }) => /-kill-(fork|service)-[1-9]$/.test(start)) && of(3).every(({ start }) => /-rollback-|-[1-9]$/.test(start)), "a group has runs that its title does not name");
const groups = [
  `${count(0, /-[1-9]$/)} forked, ${count(0, /-0$/)} left alone`,
  `${count(1, /rollback-(?!sleep)/)} rolled back, ${count(1, /sleep/)} put to sleep and woken`,
  `${of(2).length} forked, then a copy or ${site.name} was killed`,
  `${of(3).length} on the OpenAI SDK, forked or rolled back`,
].map((title, index) => {
  const yes = of(index).filter((one) => one.verified).length, unsure = of(index).filter((one) => !one.verified);
  return `    <li><h3>${title}</h3>${yes ? `<div><h4>${yes} VERIFIED</h4><div aria-hidden="true">${'<i class="mark yes"></i>'.repeat(yes)}</div></div>` : ""}${unsure.length ? `<div><h4>${unsure.length} UNVERIFIED</h4><ul>${unsure.map(({ why }) => `<li><i class="mark" aria-hidden="true"></i>${why}</li>`).join("")}</ul></div>` : ""}</li>`;
}).join("\n");

// What the two commands answered.
must(stock.filter((one) => one.folder === folders[0]).map(({ start }) => start.replace("stock-", "")).sort().join() === of(0).map(({ start }) => start.replace("forkex-", "")).sort().join() && stock.filter((one) => one.folder === folders[3]).length === 1, "the runs without a verdict are not the first group again and one on the OpenAI SDK");
const unsureRun = recorded.find((one) => one.folder === folders[0] && one.start === "forkex-inflight-2");
const unsure = json(evidence, folders[0], readdirSync(join(evidence, folders[0])).find((name) => name.startsWith("forkex-inflight-2-")), "ledger.json");
must(unsure.verdict === "UNVERIFIED" && unsure.count === unsureRun.calls && unsure.problems.length > 1 && unsure.problems.every(({ detail }) => /#\d+ was in flight at a capture, and mch_\w+ cannot tell whether its copy reached the provider$/.test(detail)), "the report on the call in flight has changed");
const unsureCall = /#(\d+)/.exec(unsure.problems[0].detail)[1];
const short = (id) => `${id.slice(0, 8)}…`;
const undoneRows = back.file("undone.json").undone.undone.map(({ machine, response }) => [back.receipts.findIndex(({ id }) => id === response) + 1, machine, response]).sort((a, b) => a[0] - b[0])
  .map(([call, machine, response]) => `      <tr><td>${call}</td><td><code>${short(machine)}</code></td><td><code>${short(response)}</code></td></tr>`).join("\n");
const ids = copy.manifest.machines.map(({ id }) => id);
must(new Set(ids.map(short)).size === 3 && copy.manifest.machines.every(({ from }, i) => (i ? from === ids[0] : !from)), "the diagram needs a source and two copies of it");

// The code on the page is the README's. Only the line breaks are ours, to fit a phone.
const bare = (code) => code.replace(/\s/g, ""), readme = bare(read(here, "../README.md"));
const quoted = (...parts) => parts.map((code) => { must(readme.includes(bare(code)), `the README no longer has: ${code}`); return `<span>${code.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`; }).join("");

// The README's own numbers and first lines. The words of its pictures come from images.mjs.
const row = (title, all) => `| ${title} | ${all.length} | ${all[0].ours ? `${all.filter((one) => one.verified).length} | ${all.filter((one) => !one.verified).length}` : "no ledger | no ledger"} |`, first = stock.filter((one) => one.folder === folders[0]);
for (const line of [site.sentence, site.why, `## ${ours.length} recorded runs with ${site.name}`, `${recorded.length} recorded runs in all. The other ${stock.length} used`, `all ${recorded.length} recorded runs, the ${ours.length} with ${site.name} and the ${stock.length} without`,
  `the ${of(0).length + first.length} forks, ${of(0).length} with ${site.name} and ${first.length} without`, `${recorded.length} live runs on Virtax 0.1.26, ${ours.length} with ${site.name} and ${stock.length} without`, `The same ${recorded.length} runs repeat`, `In all ${verified.length} \`VERIFIED\` runs`, `right in ${first.filter(({ answers, calls }) => answers === calls).length} of ${first.length} stock runs`,
  row(`Forked at each capture position, with ${site.name}`, of(0)), row("The same with stock OpenTelemetry", first), row("Rolled back, or put to sleep", of(1)), row("A fork or the service killed under way", of(2)), row(`An OpenAI SDK agent, with ${site.name}`, of(3)), row(`The same without ${site.name}`, stock.filter((one) => one.folder === folders[3])),
  ...["before either call", "between the calls", "after both calls"].map((when, i) => `| ${when} | ${traces[i].spans} | ${traces[i].ids} | **${traces[i].calls}** | ${run(traces[i].start.replace("stock", "forkex")).calls} |`)]) must(readme.includes(bare(line)), `the README no longer says: ${line}`);

const values = {
  ...site, folder: site.repository.split("/").at(-1),
  runs: JSON.stringify(runs),
  chartBack: chart(b),
  figures: readout(b, b.end).map(({ name, y, value, words }) => `    <p id="figure-${name}" style="--y:${y}"><b>${value}</b><span>${words[0]}</span><span>${words[1] ?? ""}</span></p>`).join("\n"),
  ground: /--ground: (#\w+);/.exec(read(here, "public/tokens.css"))[1],
  preview: `${site.repository.replace("github.com", "raw.githubusercontent.com")}/main/site/public/preview.png`,
  callsMade: calls(b.made.length - 1), backRemembered: b.remembered.join(" and "), backUndone: b.forgotten.join(" and "), backLabel: b.label,
  traceSpans: String(traces[0].spans), traceIds: String(traces[0].ids), traceCalls: traces.map(({ calls }) => calls).join(", ").replace(/, (\d+)$/, " and $1"), agentCalls: String(c.remembers), traceFigure: readings(traces),
  traceLabel: `${Word(traces.length)} runs side by side. The trace shows ${traces[0].spans} spans and ${traces[0].ids} IDs in each. The number of real calls falls from ${traces.map(({ calls }) => calls).join(" to ")}.`,
  lostSeen: String(lost.answers), lostCalls: String(lost.calls), askingFigure: asking(site.name, ids.map(short)), askingNarrow: askingNarrow(site.name, ids.map(short)),
  askingLabel: `The source and two copies each tell the ${site.name} host service that they are the source. The service asks the Virtax worker whoIs(address) for each. Three different machine IDs come back, so two of the three are copies.`,
  runsAll: String(recorded.length), runsOurs: String(ours.length), runsYes: String(verified.length), runsNo: String(ours.length - verified.length), runsStock: String(stock.length), groups, undoneRows, unsureCall, backTimes: times(b.marks.length),
  runsMatrix: String(recorded.filter((one) => one.folder === folders[0]).length), matrixOurs: String(of(0).length), matrixStock: String(stock.filter((one) => one.folder === folders[0]).length),
  callsBack: String(back.receipts.length), callsUnsure: String(unsure.count), libraryStock: String(stock.filter((one) => one.folder === folders[3]).length), copyCopies: String(copy.manifest.machines.length - 1),
  codeDeploy: quoted("scripts/deploy ~/virtax-one"),
  codeWrap: quoted(`const forkex = new Forkex({
  url: "http://10.64.255.201:4318",
  run: "nightly-review"
});`, `const answer =
  await forkex.operation(
    "chat",
    () => callModel(prompt),
    { responseId: (a) => a.id }
  );`, `await forkex.close();
// this machine is done`),
  codeFork: quoted(`const run = new Run(client, {
  run: "nightly-review"
});`, `const { machines } =
  await run.fork(source, 2);`, `const saved = await run.point(
  current,
  { name: "before-upgrade" }
);`, `const replacement =
  await run.rollback(
    current,
    saved,
    { name: "reviewer" }
  );`),
  codeReport: quoted("forkex report nightly-review"), codeUndone: quoted("forkex undone nightly-review"),
  copyBefore: calls(copyBefore), copyEach: `${c.remembers - copyBefore} more ${c.remembers - copyBefore === 1 ? "call" : "calls"}`, copyMachines: String(copy.manifest.machines.length), copyRemembers: String(c.remembers), copyMade: String(c.made.length - 1),
};
const page = read(here, "src/page.html").replace(/\{\{(\w+)\}\}/g, (whole, key) => {
  must(key in values, `nothing fills ${whole}`);
  return values[key];
});
const path = join(here, "public/index.html");
if (!process.argv.includes("--check")) writeFileSync(path, page);
else if (readFileSync(path, "utf8") !== page) { console.error("index.html is out of date: run node site/build.mjs"); process.exitCode = 1; }
