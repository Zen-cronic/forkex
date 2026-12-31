// Builds public/index.html from src/page.html, site.json and the recorded runs in ../evidence, and stops when a recording disagrees with the page.
// `node site/build.mjs --check` fails when the committed page is out of date.
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chart, readout } from "./public/chart.js";
import { GROUPS, asking, askingNarrow, reason, word } from "./figures.mjs";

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
  const listed = (count, machine) => { const which = machine.done.answers.slice(0, count).map(numberOf); return which; };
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
const Word = (count) => word(count).replace(/^./, (letter) => letter.toUpperCase());
must(b.remembered.length > 1 && b.forgotten.length > 1, "the first screen says calls in the plural, for the remembered and the undone ones");
must(copy.manifest.machines.length > 2 && c.remembers > copyBefore, "the first screen says that copies started and that each machine called again");

b.label = `Round recorder chart. The red pen stands at ${b.made.length - 1} calls made and the blue pen at ${b.remembers} remembered, calls ${b.remembered.join(" and ")}, so calls ${b.forgotten.join(" and ")} are undone. The blue line falls back at each of the ${word(b.marks.length)} rollbacks. The red line never falls.`;
c.label = `Round recorder chart. The red pen stands at ${c.made.length - 1} calls made. ${Word(c.machines.length)} blue lines, one for each machine, all stand at ${c.remembers} remembered.`;

// Any recorded run, as counts. The check in ../src/verify.ts goes much further, this one covers what the page says.
const folders = ["2026-12-30-local", "2026-12-30-rollbacks", "2026-12-30-kills", "2026-12-30-library"];
// Those above were on one worker. The page and the README speak of the others in one sentence.
const recorded = folders.flatMap((folder) => readdirSync(join(evidence, folder)).map((name) => {
  const lines = read(evidence, folder, name, "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line).id), ledger = readdirSync(join(evidence, folder, name)).includes("ledger.json") ? json(evidence, folder, name, "ledger.json") : null;
  const spans = json(evidence, folder, name, "deliveries.json").flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter((s) => attribute(s, "gen_ai.response.id"));
  const ours = name.includes("forkex"), verified = ledger?.verdict === "VERIFIED";
  must(ours === Boolean(ledger?.verdict), `${name}: a ledger where there should be none, or none where there should be one`);
  must(!verified || (ledger.count === lines.length && ledger.operations.map(({ response }) => response).sort().join() === [...lines].sort().join()), `${name}: VERIFIED, but the receipts name other calls`);
  must(!ours || verified || ledger.problems.length > 0, `${name}: UNVERIFIED without a reason`);
  return { folder, start: name.replace(/-[0-9a-f]{6}$/, ""), ours, verified, calls: lines.length, spans: spans.length, ids: new Set(spans.map((s) => s.spanId)).size, letters: spans.map((s) => (s.spanId === spans[0].spanId ? "A" : "B")).sort(), answers: new Set(spans.map((s) => attribute(s, "gen_ai.response.id"))).size, why: ours && !verified ? reason(json(evidence, folder, name, "manifest.json"), ledger) : null };
}));
const run = (start) => recorded.find((one) => one.folder === folders[0] && one.start === start);
const traces = [["stock-before-2", "Forked before both calls"], ["stock-between-2", "Forked between the calls"], ["stock-after-2", "Forked after both calls"]].map(([start, words]) => ({ ...run(start), words }));
must(traces.every(({ spans, ids }) => spans === traces[0].spans && ids === traces[0].ids), "the trace no longer reads the same in the three runs");
must(traces.every(({ ids }) => ids === 2) && new Set(traces.map(({ calls }) => calls)).size === 3, "the page says that the trace reads the same while the calls differ, and has two letters for the IDs");
must(traces.at(-1).calls === c.remembers, "a fork after the last call no longer shows how many calls the agent makes");
const lost = run("stock-between-flush-2");
must(lost.answers < lost.calls, "the run with lost reports lost none");

must(traces.every(({ answers, calls }) => answers === calls), "counting answer IDs no longer works in the three runs");

const ours = recorded.filter((one) => one.ours), stock = recorded.filter((one) => !one.ours), of = (index) => ours.filter((one) => one.folder === folders[index]), verified = ours.filter((one) => one.verified);
const count = (index, start) => { const found = of(index).filter((one) => start.test(one.start)).length; must(found > 0, `no run like ${start} in ${folders[index]}`); return found; };
must(of(2).every(({ start }) => /-kill-(fork|service)-[1-9]$/.test(start)) && of(3).every(({ start }) => /-rollback-|-[1-9]$/.test(start)), "a group has runs that its title does not name");
must(count(0, /-0$/) + count(0, /-[1-9]$/) === of(0).length && count(1, /rollback-(?!sleep)/) + count(1, /sleep/) === of(1).length, "a group has runs that its title does not name");
// A mark for each run, all of one size.
const groups = GROUPS.map(({ title, note }, index) => {
  const yes = of(index).filter((one) => one.verified).length, why = Map.groupBy(of(index).filter((one) => !one.verified), (one) => one.why);
  return `    <li><div><h3>${title}</h3><p>${of(index).length} runs.${note ? ` ${note}` : ""}</p></div><p class="yes"><span aria-hidden="true">${'<i class="mark yes"></i>'.repeat(yes)}</span><span class="unseen">${yes} VERIFIED</span></p><ul>${[...why].map(([words, { length }]) => `<li><span aria-hidden="true">${'<i class="mark no"></i>'.repeat(length)}</span><span><span class="unseen">${length} UNVERIFIED: </span>${words}</span></li>`).join("")}</ul></li>`;
}).join("\n");
must(count(0, /-0$/) === 1 && count(1, /sleep/) === 1, "the notes on the groups speak of one run that was not forked and one that was hibernated");
const tally = `Of ${recorded.length} recorded runs on one worker, ${ours.length} used ${site.name} and ${stock.length} ran without it, to compare.`;

const several = readdirSync(join(evidence, "2026-12-30-workers")).map((name) => ({ name, ledger: json(evidence, "2026-12-30-workers", name, "ledger.json"), calls: read(evidence, "2026-12-30-workers", name, "receipts.jsonl").trim().split("\n").length }));
const cut = several.find(({ name }) => name.includes("-cut-"));
must(["spread", "move", "cut"].every((kind) => several.filter(({ name }) => {
  const { run, workers } = json(evidence, "2026-12-30-workers", name, "manifest.json");
  return run === name && workers.what === kind && name.startsWith(`forkex-between-workers-${kind}-`);
}).length === 1), "the three runs on several workers are no longer one with copies elsewhere, one that moved and one with a power cut");
must(several.length === 3 && several.every(({ ledger, calls }) => ledger.count === calls) && several.every((one) => (one.ledger.verdict === "VERIFIED") === (one !== cut)), "of the three runs on several workers, not all but the one with a power cut are VERIFIED with the right count");
const moreRuns = `Three more runs used three workers: copies on other workers, a move during a call, and a worker that lost its power. Two were \`VERIFIED\`. The third was \`UNVERIFIED\`, although it had all ${cut.calls} calls, because one program never closed.`;

// The rollback runs, call by call: what was made, and what the machine at the end remembers.
const square = (number, name) => `<i class="sq ${name}">${number}</i>`;
const rolledRows = [["once", "Rolled back once"], ["twice", "Rolled back twice"], ["sleep", "Hibernated and woken"], ["killed", "Killed during a call, then rolled back"]].map(([kind, title]) => {
  const name = readdirSync(join(evidence, folders[1])).find((one) => one.startsWith(`forkex-between-rollback-${kind}-0-`)), file = (what) => json(evidence, folders[1], name, what);
  const ids = read(evidence, folders[1], name, "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map(({ id }) => id);
  const { undone: { sure, undone }, memory } = file("undone.json"), last = memory[file("manifest.json").machines.at(-1).id], numbers = (list) => list.map(({ response }) => ids.indexOf(response) + 1).sort();
  must(sure === (file("ledger.json").verdict === "VERIFIED") && sure === (kind !== "killed"), `${name}: another run than the killed one has no list of undone calls`);
  if (sure) must([...numbers(last.remembered), ...numbers(undone)].sort().join() === ids.map((_, i) => i + 1).join(), `${name}: a call is neither remembered nor undone, or both`);
  const kept = sure && ids.map((_, i) => (numbers(last.remembered).includes(i + 1) ? square(i + 1, "kept") : `${square(i + 1, "undone")}<span class="unseen"> undone</span>`)).join(" ");
  return `    <tr><th scope="row">${title}</th><td data-label="Calls made">${ids.map((_, i) => square(i + 1, "made")).join(" ")}</td><td data-label="At the end">${sure ? kept : "Not sure, because the run is UNVERIFIED"}</td></tr>`;
}).join("\n");

// What the two commands answered.
must(stock.filter((one) => one.folder === folders[0]).map(({ start }) => start.replace("stock-", "")).sort().join() === of(0).map(({ start }) => start.replace("forkex-", "")).sort().join() && stock.filter((one) => one.folder === folders[3]).length === 1, "the runs without a verdict are not the first group again and one on the OpenAI SDK");
const unsureRun = recorded.find((one) => one.folder === folders[0] && one.start === "forkex-inflight-2");
const unsure = json(evidence, folders[0], readdirSync(join(evidence, folders[0])).find((name) => name.startsWith("forkex-inflight-2-")), "ledger.json");
must(unsure.verdict === "UNVERIFIED" && unsure.count === unsureRun.calls && unsure.problems.length > 1 && unsure.problems.every(({ detail }) => /#\d+( was in flight at a capture)?, and mch_\w+ cannot tell whether (its copy|that call) reached the provider$/.test(detail)), "the report on the call in flight has changed");
const unsureCall = /#(\d+)/.exec(unsure.problems[0].detail)[1];
const { undone: notSure } = json(evidence, folders[1], readdirSync(join(evidence, folders[1])).find((name) => name.startsWith("forkex-between-rollback-killed-0-")), "undone.json");
const short = (id) => `${id.slice(0, 8)}…`;

/** What the command prints about a recorded run: the real program, asking a service that has only the recorded ledger. */
async function printed(ledger, ...commands) {
  const service = createServer((_, response) => response.end(JSON.stringify(ledger)));
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  try {
    return await Promise.all(commands.map(async (command) => (await promisify(execFile)(process.execPath, [join(here, "../src/cli.ts"), command, ledger.run, "--service", `http://127.0.0.1:${service.address().port}`])).stdout.trimEnd()));
  } finally { service.close(); }
}
// The README's example is 2 calls, a rollback to the point between them, and the second call again. One recorded run did the same, and goes by the example's name here.
const called = "nightly-review", once = find("2026-12-30-rollbacks", "forkex-between-rollback-once-0");
must(once.receipts.length === 3 && once.manifest.machines.length === 2 && once.manifest.machines[0].done.answers.length === 2, "the run that was rolled back once is no longer the README's example");
const shortened = (output) => output.replace(/nightly-review\/mch_[0-9a-f]+(?=\/)/g, "…").replace(/(?<=\/)[0-9a-f]{24}(?=#)|(?<=\b(?:mch|msg)_)[\w-]+/g, (id) => `${id.slice(0, 4)}…`);
const [reported, whole] = await printed(JSON.parse(JSON.stringify(once.ledger).replaceAll(once.ledger.run, called)), "report", "undone");
/** With the shorter IDs, the columns are as wide as they need to be again. */
const rows = shortened(whole).split("\n").slice(1).map((line) => line.trim().split(/ {2,}/)), widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
const listed = [whole.split("\n")[0], ...rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()}`)].join("\n");
must(reported.split("\n").length === 1 && /^1 undone call\n  Call +Name  Machine +Its call no\.  ID of the answer\n  …\/\w+…#2  chat  mch_\w+…  2 +msg_\w+…$/.test(listed), `the command prints something else now: ${listed}`);
// The undone calls of the run in the chart, in the order in which they were made: the README's table.
const undoneRows = back.file("undone.json").undone.undone.map(({ epoch, seq, name, machine, response }) => ({ call: back.receipts.findIndex(({ id }) => id === response) + 1, cells: [`…/${epoch.split("/").at(-1)}#${seq}`, name, machine, response] }))
  .sort((a, b) => a.call - b.call).map(({ call, cells }) => `| ${call} | ${cells.map((cell) => `\`${shortened(cell)}\``).join(" | ")} |`);
const traceRows = traces.map(({ words, spans, ids: distinct, letters, calls }) => `      <tr><th scope="row">${words}</th><td data-label="The trace shows"><span aria-hidden="true">${letters.map((letter) => `<i class="sq span">${letter}</i>`).join("")}</span>${spans} spans, ${distinct} IDs</td><td data-label="Calls really made"><span aria-hidden="true">${'<i class="sq made"></i>'.repeat(calls)}</span>${calls} calls</td></tr>`).join("\n");
const ids = copy.manifest.machines.map(({ id }) => id);
must(new Set(ids.map(short)).size === 3 && copy.manifest.machines.every(({ from }, i) => (i ? from === ids[0] : !from)), "the diagram needs a source and two copies of it");

// The code on the page is the README's. Only the line breaks are ours, to fit a phone.
const bare = (code) => code.replace(/\s/g, ""), readme = bare(read(here, "../README.md"));
const quoted = (...parts) => parts.map((code) => { must(readme.includes(bare(code)), `the README no longer has: ${code}`); return `<span>${code.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`; }).join("");
/** A command and what it printed. */
const shown = (command, output) => `${quoted(command).replace("<span>", '<span class="typed">')}<span>${output}</span>`;
/** Running text from site.json, with its code marked and its apostrophes curled. */
const marked = (words) => words.replace(/'/g, "’").replace(/`([^`]+)`/g, "<code>$1</code>");

// The README's own numbers and first lines. The words of its pictures come from images.mjs.
for (const line of [reported, ...listed.split("\n").slice(0, 2), ...undoneRows, ...site.rules, site.parts, site.missable, site.outage, `${site.counted} [${site.uncounted}](#limits)`, site.unsure, site.sentence, site.why, site.rollbackWords, site.needs.replace("sudo", "`sudo`").replace("on /.", "on `/`."), `not sure: ${notSure.why}`, moreRuns, `## ${ours.length} recorded runs with ${site.name}`, tally, `In ${ours.length} runs with ${site.name}, ${verified.length} counts were \`VERIFIED\`, and each was right. The other ${ours.length - verified.length} were \`UNVERIFIED\``,
  `All ${recorded.length} runs were repeated`, `To check all ${recorded.length + several.length} runs with Node 24`]) must(readme.includes(bare(line)), `the README no longer says: ${line}`);

const values = {
  ...site, folder: site.repository.split("/").at(-1),
  runs: JSON.stringify(runs),
  chartBack: chart(b),
  figures: readout(b, b.end).map(({ name, y, value, words, calls = [] }) => `    <p id="figure-${name}" style="--y:${y}"><b>${value}</b><span>${words[0]}</span><span>${words[1] ?? ""}</span><span class="which" aria-hidden="true">${calls.map((call) => square(call, name)).join("")}</span></p>`).join("\n"),
  ground: /--ground: (#\w+);/.exec(read(here, "public/tokens.css"))[1],
  preview: `${site.repository.replace("github.com", "raw.githubusercontent.com")}/main/site/public/preview.png`,
  backLabel: b.label,
  agentCalls: String(c.remembers), traceRows, rolledRows,
  lostSeen: String(lost.answers), lostCalls: String(lost.calls), askingFigure: asking(site.name, ids.map(short)), askingNarrow: askingNarrow(site.name, ids.map(short)),
  askingLabel: `The source and two copies each tell ${site.name} that they are the source. ${site.name} asks Virtax whose address each report came from. Three different machine IDs come back, so two of the three are copies.`,
  runsAll: String(recorded.length), runsReplayed: String(recorded.length + several.length), runsOurs: String(ours.length), runsYes: String(verified.length), runsNo: String(ours.length - verified.length), runsStock: String(stock.length), groups, notSure: notSure.why ? `not sure: ${notSure.why}` : must(false, "the killed run has a sure list"), unsureCall,
  matrixStock: String(stock.filter((one) => one.folder === folders[0]).length),
  callsUnsure: String(unsure.count), libraryStock: String(stock.filter((one) => one.folder === folders[3]).length),
  tally, moreRuns: moreRuns.replaceAll("`", ""), counted: site.counted.replace(/^./, (letter) => letter.toUpperCase()), unsure: marked(site.unsure),
  codeDeploy: quoted("scripts/deploy ~/virtax-one"),
  codeWrap: quoted(`import { Forkex } from "forkex";`, `const forkex = new Forkex({
  url: "http://10.64.255.201:4318",
  run: "nightly-review"
});`, `const ask = (prompt) =>
  forkex.operation(
    "chat",
    () => callModel(prompt),
    { responseId: (a) => a.id }
  );`, `await ask("Plan the review");`, `await ask("Write the review");`, `await forkex.close();
// this machine is done`),
  codeFork: quoted("const { machines } = await run.fork(source, 2);"),
  codeRollback: quoted(`import { Run } from "forkex/virtax";`, `const run = new Run(client, {
  run: "nightly-review"
});`, `const saved = await run.point(
  current,
  { name: "before-review" }
);`, `const newMachine =
  await run.rollback(
    current,
    saved,
    { name: "reviewer-2" }
  );`),
  reported: shown(`npx forkex report ${called}`, reported), listed: shown(`npx forkex undone ${called}`, listed),
  needsList: site.rules.map((rule) => `      <li>${marked(rule)}</li>`).join("\n"), missable: marked(site.missable), outage: marked(site.outage.replace(/^A /, "a ").replace(/`((?:UN)?VERIFIED)`/g, "$1")), rollbackWords: marked(site.rollbackWords),
  copyMachines: String(copy.manifest.machines.length),
};
const page = read(here, "src/page.html").replace(/\{\{(\w+)\}\}/g, (whole, key) => {
  must(key in values, `nothing fills ${whole}`);
  return values[key];
});
const path = join(here, "public/index.html");
if (!process.argv.includes("--check")) writeFileSync(path, page);
else if (readFileSync(path, "utf8") !== page) { console.error("index.html is out of date: run node site/build.mjs"); process.exitCode = 1; }
