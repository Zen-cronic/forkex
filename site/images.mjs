// Draws the pictures in the main README, and the preview of a shared link, from the built page and the recorded runs: node site/images.mjs
// It also writes each picture's caption and its words for screen readers into the README, so their numbers come from the recordings too.
// It needs Google Chrome. CHROME can name another copy of it.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chart, readout, turned } from "./public/chart.js";
import { GROUPS, reason, word } from "./figures.mjs";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, ".."), read = (file) => readFileSync(join(here, "public", file), "utf8");
const must = (holds, what) => { if (!holds) throw new Error(what); return holds; };
const page = read("index.html"), runs = JSON.parse(/id="runs">(.*?)<\/script>/s.exec(page)[1]), site = JSON.parse(readFileSync(join(here, "site.json"), "utf8"));
const fonts = read("tokens.css").replace(/url\("(fonts\/[^"]+)"\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(join(here, "public", file)).toString("base64")})`);
const logo = `<img src="data:image/svg+xml;base64,${readFileSync(join(here, "public/logo.svg")).toString("base64")}" alt="">`;

// The recorded runs. Every number and ID in a picture comes from here or from the page's own data.
const evidence = join(root, "evidence"), folders = ["local", "rollbacks", "kills", "library"].map((end) => must(readdirSync(evidence).filter((name) => name.endsWith(`-${end}`)).sort().at(-1), `no recorded runs in evidence/*-${end}`));
const all = folders.flatMap((folder, group) => readdirSync(join(evidence, folder)).map((name) => {
  const json = (file) => JSON.parse(readFileSync(join(evidence, folder, name, file), "utf8")), has = readdirSync(join(evidence, folder, name));
  const receipts = readFileSync(join(evidence, folder, name, "receipts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const spans = json("deliveries.json").flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter((s) => s.name === "chat");
  const stock = /^(stock|openai)-(?!fork)/.test(name);
  return { name, group, stock, kind: name.replace(/^(stock|openai-fork\w+|openai|fork\w+)-/, "").replace(/-[0-9a-f]{6}$/, ""), receipts, spans, manifest: json("manifest.json"), ledger: !stock && has.includes("ledger.json") ? json("ledger.json") : null };
}));
const one = (group, stock, kind) => { const found = all.filter((run) => run.group === group && run.stock === stock && run.kind === kind); must(found.length === 1, `expected one run ${kind} in ${folders[group]}, found ${found.length}`); return found[0]; };
const short = (id) => `${id.slice(0, 8)}…`, list = (count) => Array.from({ length: count }, (_, i) => i + 1);

/** What the command line answers about a recorded run: the real program, asking a service that has only the recorded ledger. */
async function answers(ledger, ...commands) {
  const service = createServer((_, response) => response.end(JSON.stringify(ledger)));
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  try {
    return await Promise.all(commands.map(async (command) => (await promisify(execFile)(process.execPath, [join(root, "src/cli.ts"), command, ledger.run, "--service", `http://127.0.0.1:${service.address().port}`]).catch((error) => (error.code === 1 ? error : Promise.reject(error)))).stdout.trim().split("\n")));
  } finally { service.close(); }
}

/** The name that the README and the page give the recorded run they ask about. */
const called = "nightly-review";
const calls = (count) => `${count} ${count === 1 ? "call" : "calls"}`, and = (words) => words.join(", ").replace(/, ([^,]*)$/, " and $1");
/** A picture, what it says to someone who can't see it, and the caption under it. */
const picture = (body, alt, caption) => { must(caption.length <= 140, `a caption has ${caption.length} characters`); return { body, alt, caption }; };

// Calls are squares: red when made, blue when a machine remembers them, dashed when undone.
const call = (number, name) => `<i class="call ${name}">${number}</i>`;

function result() {
  const { marks, end } = runs.back, figures = readout(runs.back, end), tops = [28, 208, 412];
  // The chart without its own labels, which are for a large page. Here each stands closer to its rollback, and larger.
  // The labels stand one above the other over the post in the middle, the last rollback highest.
  const labels = marks.map(({ when, until, words }, i) => {
    const angle = (Number(/-?[\d.]+/.exec(turned(end - (when + until) / 2))[0]) * Math.PI) / 180, x = 204 * Math.sin(angle), y = -204 * Math.cos(angle);
    return `<path class="lead" d="M${x * 1.06} ${y * 1.06}L${x * 0.82} ${y * 0.76}"/><text class="near" x="${x * 0.04}" y="${Math.min(y * 0.58 + 15, -34 - 66 * i)}" font-size="47" text-anchor="middle">${words.at(-1).replace(/^c/, "C")}</text>`;
  }).join("");
  // The lines begin a second before the first call.
  const begin = (Number(/-?[\d.]+/.exec(turned(end + 1000))[0]) * Math.PI) / 180, start = `<text class="near" x="${190 * Math.sin(begin) + 34}" y="${-190 * Math.cos(begin) + 16}" font-size="47">Start</text>`;
  const { made, remembers, remembered } = runs.back;
  return picture(`<div class="chart" style="position:absolute;left:14px;top:14px;margin:0;width:597px"><svg viewBox="-515 -515 1030 1030">${chart({ ...runs.back, marks: [] }, end, { k: 1.45, print: false })}${labels}${start}</svg></div>
${figures.map(({ name, value, words, calls = [] }, i) => `<p class="reading ${name}" style="top:${tops[i]}px"><b>${value}</b>${words.map((line) => `<span>${line}</span>`).join("")}${calls.length ? `<span class="which">${calls.map((number) => call(number, `${name} small`)).join("")}</span>` : ""}</p>`).join("")}`,
    `Round chart of one recorded run. A red line rises with each of ${calls(made.length - 1)} made and never falls. A blue line counts the calls the machine remembers and falls back at ${word(marks.length)} rollbacks, which undo ${marks.map(({ lost }) => `call ${lost}`).join(" and then ")}. It ends at ${remembers} remembered, calls ${and(remembered)}.`,
    `Calls ${and(runs.back.forgotten)} are undone: the machine forgot them at a rollback, but the provider had already answered them.`);
}

function rollback() {
  const { receipts, manifest: { machines: [first, second] } } = one(1, false, "between-rollback-twice-0"), numberOf = (id) => receipts.findIndex((receipt) => receipt.id === id) + 1;
  const saved = second.waiting.answers.map(numberOf), before = first.done.answers.map(numberOf), next = second.done.answers.map(numberOf).find((number) => !saved.includes(number));
  const undone = before.filter((number) => !saved.includes(number));
  must(saved.join() === "1" && undone.join() === "2" && next === 3, "the three steps are drawn for one call before the point and one after it");
  const row = (step, title, words, remembered, lost, served) => `<li><b class="turn">${step}</b><div><h2>${title}</h2><p>${words}</p></div><span>${remembered.map((n) => call(n, "kept")).join("")}${lost.map((n) => call(n, "undone")).join("")}</span><span>${served.map((n) => call(n, "made")).join("")}</span></li>`;
  return picture(`<ol class="turns"><li class="top"><i></i><i></i><h3>The machine remembers</h3><h3>The provider answered</h3></li>
${row(1, "Save a point", "A copy of the running machine, memory included.", saved, [], saved)}
${row(2, "Keep working", `The agent makes call ${undone[0]}.`, before, [], before)}
${row(3, "Roll back", "A new machine starts from the point. You stop the old one.", saved, undone, before)}</ol>`,
    `Three steps. Save a point: the machine remembers call ${saved} and the provider has answered call ${saved}. Keep working: both have calls ${and(before)}. Roll back: the new machine remembers only call ${saved}, and the provider has still answered calls ${and(before)}.`,
    `A rollback does not reach the provider, so call ${undone} stays answered. The new machine doesn’t know about call ${undone} and may make it again.`);
}

function trace() {
  const rows = [["before-2", "Forked before both calls"], ["between-2", "Forked between the calls"], ["after-2", "Forked after both calls"]].map(([kind, words]) => {
    const { receipts, spans, manifest } = one(0, true, kind);
    return { words, manifest, calls: receipts.length, spans: spans.length, ids: [...new Set(spans.map(({ spanId }) => spanId))], letters: spans.map(({ spanId }, _, { [0]: first }) => (spanId === first.spanId ? "A" : "B")).sort() };
  });
  must(rows.every(({ spans, ids }) => spans === rows[0].spans && ids.length === 2) && new Set(rows.map(({ calls }) => calls)).size === rows.length, "the picture of the trace says that it reads the same while the calls differ");
  const each = rows[0].manifest.machines[0].done.answers.length, machines = rows[0].manifest.machines.length;
  must(rows.every(({ manifest }) => manifest.machines.length === machines && manifest.machines.every(({ done }) => done.answers.length === each)), "the runs behind the picture of the trace differ in more than the moment of the fork");
  return picture(`<ol class="spans"><li class="top"><i></i><h3>The trace shows</h3><h3>Calls really made</h3></li>
${rows.map(({ words, calls, spans, ids, letters }) => `<li><h2>${words}</h2><div>${letters.map((letter) => `<i class="span">${letter}</i>`).join("")}<p>${spans} spans, ${ids.length} IDs</p></div><div class="real">${'<i class="span made"></i>'.repeat(calls)}<p>${calls} calls</p></div></li>`).join("")}</ol>`,
    `Three recorded runs. The trace shows ${rows[0].spans} spans and ${rows[0].ids.length} IDs in each. The calls really made were ${rows[0].calls} when the machine was forked before both calls, ${rows[1].calls} between the calls and ${rows[2].calls} after both calls.`,
    `One agent that makes ${calls(each)}, forked into ${machines} machines. Each letter is a span ID. The trace reads the same each time, but the calls differ.`);
}

function machines() {
  const { manifest: { machines: found } } = one(0, false, "between-2");
  must(found.length === 3 && !found[0].from && found.slice(1).every(({ from }) => from === found[0].id), "the picture of the machines needs a source and two copies");
  const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;
  const rows = found.map(({ id, from }, i) => {
    const y = 180 + i * 112;
    return `<rect class="box" x="24" y="${y - 44}" width="250" height="88"/>${text(42, y - 6, from ? `Copy ${i}` : "Source", "strong", 34)}${text(42, y + 28, `“I am ${short(found[0].id)}”`, "plain", 28)}<path class="wire" d="M276 ${y}H330"/><path class="head" d="M350 ${y}l-22 -11v22z"/><path class="hair" d="M356 ${y - 56}H804"/>${text(376, y + 11, short(id), "mono", 30)}${text(786, y + 14, from ? "a copy" : "the source", "strong", 42, "end")}`;
  }).join("");
  return picture(`<svg class="asks" viewBox="0 0 830 680" width="830" height="680"><rect class="box" x="354" y="24" width="452" height="436"/>${text(448, 92, site.name, "strong", 46)}${rows}
<path class="wire" d="M392 462V548"/><path class="head" d="M392 568l-11 -22h22z"/>${text(414, 524, "“Whose address is this?”", "strong", 28)}<path class="wire" d="M726 568V482"/><path class="head" d="M726 462l-11 22h22z"/>${text(744, 524, "Its ID", "strong", 28)}
<rect class="box" x="24" y="570" width="782" height="86"/>${text(415, 625, "Virtax, which runs the machines", "strong", 36, "middle")}</svg><div class="disc">${logo}</div>`,
    `A source machine and ${word(found.length - 1)} copies each give Forkex the source’s ID as their own. Forkex asks Virtax whose address each request comes from and gets ${word(new Set(found.map(({ id }) => id)).size)} different IDs. Only the source’s matches, so the other ${word(found.length - 1)} are copies.`,
    "A copy has its source’s memory, so it claims to be the source. But it has its own network address, and Forkex checks every request.");
}

async function answer() {
  const { ledger, receipts } = one(1, false, "between-rollback-twice-0"), [report, undone] = await answers(ledger, "report", "undone");
  const [title, ...calls] = undone, rows = calls.map((line) => line.trim().split(/\s{2,}/));
  must(ledger.verdict === "VERIFIED" && report.length === 1 && rows.length > 0 && rows.every((row) => row.length === 4), "the command line's answer has another form");
  const tail = (id) => `…#${id.split("#").at(-1)}`, numberOf = (id) => receipts.findIndex((receipt) => receipt.id === id) + 1;
  must(ledger.operations.every(({ machine }, _, all) => all.some((other) => other.machine === machine && other.seq === 1)), "a machine's own numbers no longer start at 1");
  return picture(`<div class="pane"><p><b>$</b> forkex report ${called}</p><p>${report[0]}</p><p class="next"><b>$</b> forkex undone ${called}</p><p>${title}</p>
<table>${rows.map(([id, name, machine, response]) => `<tr><td>${tail(id)}</td><td>${name}</td><td>${short(machine)}</td><td>${short(response)}</td><td>${call(numberOf(response), "undone small")}</td></tr>`).join("")}
<tr class="says"><td>On its<br>machine</td><td>Kind</td><td>The machine<br>that made it</td><td>The provider’s<br>answer ID</td><td>Call in first<br>picture</td></tr></table></div>`,
    `Two commands and their output. forkex report answers ${ledger.verdict}, ${ledger.count} operations. forkex undone lists ${title.trim()}, each with its number, its kind, the machine that made it and the ID of the provider’s answer. They are calls ${and(rows.map(([, , , response]) => numberOf(response)))} in the first picture.`,
    "The run in the first picture, renamed, with the IDs shortened. After # is a call’s number on its own machine. Each new machine starts at 1.");
}

function unsure() {
  const { ledger, manifest } = one(0, false, "inflight-2"), copies = manifest.machines.filter(({ from }) => from);
  const asked = ledger.problems.map(({ detail }) => /#(\d+) was in flight at a capture, and (mch_\w+) cannot tell/.exec(detail));
  must(ledger.verdict === "UNVERIFIED" && asked.length === copies.length && asked.every((found) => found && copies.some(({ id }) => id === found[2])), "the report on the call in flight has changed");
  const number = Number(asked[0][1]), lane = (y, name) => `<h2 style="left:28px;top:${y + 8}px">${name}</h2>`;
  must(number === 2 && asked.every((found) => Number(found[1]) === number), "the picture of the call in flight is drawn for call 2");
  return picture(`<div class="lanes">${lane(96, "Source")}${list(number - 1).map((n) => `<i class="call made" style="left:170px;top:96px">${n}</i>`).join("")}<i class="call made long" style="left:256px;top:96px;width:546px">${number}<span>sent</span><span class="late">answered</span></i>
${copies.map((_, i) => `${lane(196 + i * 100, `Copy ${i + 1}`)}<i class="call unsure long" style="left:436px;top:${196 + i * 100}px;width:366px">${number}<span>did this one arrive?</span></i>`).join("")}
<u style="height:${204 + copies.length * 100 - 100}px"></u><h3>Forked while call ${number} is on its way</h3></div>
<div class="verdict"><b>${ledger.verdict}</b><p>${site.name} counts the source’s ${ledger.count} calls. It can’t be sure of the copies’ call&nbsp;${number}.</p></div>`,
    `A source machine sends call ${number} and gets an answer. It is forked in between, so ${word(copies.length)} copies start with call ${number} half sent, and for each the question is: did this one arrive? The verdict is UNVERIFIED: Forkex counts the source’s ${calls(ledger.count)} and can’t be sure of the copies’ call ${number}.`,
    `Each copy starts in the middle of sending call ${number}. Its request failed, so it can’t tell whether the provider got it.`);
}

function recorded() {
  const ours = all.filter(({ ledger }) => ledger), yes = ours.filter(({ ledger }) => ledger.verdict === "VERIFIED");
  must(yes.every(({ ledger, receipts }) => ledger.operations.map(({ response }) => response).sort().join() === receipts.map(({ id }) => id).sort().join()), "a VERIFIED run names other calls than the receipts");
  must(ours.every(({ ledger }) => ledger.verdict === "VERIFIED" || ledger.problems.length > 0), "an UNVERIFIED run gives no reason");
  const groups = GROUPS.map((title, group) => {
    const here = ours.filter((run) => run.group === group), unsure = here.filter((run) => !yes.includes(run)), why = {};
    for (const { manifest, ledger } of unsure) (why[reason(manifest, ledger)] ??= []).push(1);
    return { title, all: here.length, sure: here.length - unsure.length, unsure: unsure.length, why: Object.entries(why).map(([words, { length }]) => [words, length]) };
  });
  const rows = groups.map(({ title, all, sure, why }) => `<li><h2>${title}<small>${all} runs</small></h2><div><span>${'<i class="mark yes"></i>'.repeat(sure)}</span>${why.map(([words, count]) => `<p><span>${'<i class="mark no"></i>'.repeat(count)}</span>${words}</p>`).join("")}</div></li>`).join("");
  return picture(`<div class="sums"><p><b>${yes.length}</b><i class="mark yes"></i><span>VERIFIED<br>count matches</span></p><p><b>${ours.length - yes.length}</b><i class="mark no"></i><span>UNVERIFIED<br>reason is given</span></p></div><ol class="runs">${rows}</ol>`,
    `Recorded runs with Forkex: ${yes.length} VERIFIED and ${ours.length - yes.length} UNVERIFIED. ${groups.map(({ title, sure, unsure, why }) => `${title}: ${sure} and ${unsure}${why.length ? `. Reasons: ${why.map(([words, count]) => `${words[0].toLowerCase()}${words.slice(1)} (${count})`).join(", ")}` : ""}.`).join(" ")}`,
    `None of the ${yes.length} VERIFIED counts was wrong: each matches the provider’s receipts. In the other ${ours.length - yes.length} runs, Forkex couldn’t be sure and said why.`);
}

const style = `html, body { overflow: hidden; } body { position: relative; min-height: 100vh; letter-spacing: 0; font: 600 29px/1.15 var(--display); font-stretch: 80%; }
h2, h3, p, ol { margin: 0; padding: 0; max-width: none; } ol { list-style: none; } h2 { font-size: 34px; line-height: 1.1; } h3 { font-size: 29px; line-height: 1.1; font-stretch: 80%; } p { color: var(--words); } i, u { font-style: normal; text-decoration: none; }
.reading { position: absolute; left: 632px; } .reading b { display: block; font: 700 104px/.8 var(--display); font-stretch: 75%; margin-bottom: 12px; } .reading span { display: block; } .reading.made b { color: var(--made); } .reading.kept b { color: var(--kept); } .chart .arm, .chart .gap { display: none; } .chart .near { fill: var(--words); } .chart .lead { stroke-width: 3; }
.call { display: inline-flex; align-items: center; justify-content: center; width: 60px; height: 60px; margin-right: 12px; font: 700 38px/1 var(--display); font-stretch: 78%; color: var(--ground); } .call.made { background: var(--made); } .call.kept { background: var(--kept); } .call.undone { color: var(--words); border: 3px dashed var(--words); } .call.unsure { background: var(--edge-line); } .reading .which { display: flex; margin-top: 10px; } .reading .call.small { margin-right: 8px; }
.turns li { display: grid; grid-template-columns: 52px 354px 190px 180px; column-gap: 0; align-items: center; margin: 0 24px; padding: 24px 0; border-top: 2px solid var(--line); } .turns .top, .spans .top { border: 0; padding: 22px 0 16px; align-items: end; } .turns h2 { font-size: 38px; margin-bottom: 6px; } .turns p { padding-right: 34px; } .turn { font: 700 38px/1.1 var(--display); font-stretch: 78%; align-self: start; color: var(--muted); } .turns span { white-space: nowrap; align-self: start; margin-top: -6px; }
.spans li { display: grid; grid-template-columns: 210px 296px 276px; align-items: center; margin: 0 24px; padding: 22px 0; border-top: 2px solid var(--line); } .spans h2 { padding-right: 24px; } .spans p { margin-top: 8px; } .spans div { white-space: nowrap; font-size: 0; } .spans p { font-size: 31px; } .span { display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px; margin-right: 6px; font: 700 26px/1 var(--display); font-stretch: 78%; vertical-align: top; background: var(--ring); } .span.made { background: var(--made); }
.asks { display: block; } .asks text { fill: var(--words); font-family: var(--display); font-stretch: 78%; font-weight: 650; } .asks .plain { font-weight: 550; } .asks .mono { font-family: var(--code); font-weight: 400; } .box { fill: none; stroke: var(--edge-line); stroke-width: 2; } .wire { fill: none; stroke: var(--words); stroke-width: 3; } .head { fill: var(--words); } .hair { stroke: var(--line); stroke-width: 2; } .disc { position: absolute; left: 374px; top: 44px; } .disc img { display: block; width: 62px; }
.pane { margin: 24px; font: 400 29px/1.5 var(--code); } .pane p, .pane td { font: inherit; } .pane b { font-weight: 400; color: var(--muted); } .pane .next { margin-top: 30px; } .pane table { margin: 10px 0 0; width: 100%; } .pane td { border: 0; padding: 2px 0; } .pane td:last-child { border-left: 2px solid var(--line); padding-left: 20px; } .call.small { width: 38px; height: 38px; font-size: 27px; margin: 0; vertical-align: middle; } .pane .says td { padding-top: 14px; border-top: 2px solid var(--line); font: 600 29px/1.15 var(--display); font-stretch: 80%; }
.lanes h2, .lanes .call, .lanes u, .lanes h3 { position: absolute; margin: 0; } .long { justify-content: start; padding-left: 20px; } .long span { font: 650 29px/1 var(--display); font-stretch: 80%; margin-left: 20px; } .long .late { margin: 0 20px 0 auto; } .lanes u { left: 433px; top: 60px; width: 4px; background: var(--words); } .lanes h3 { left: 256px; top: 18px; font-size: 31px; }
.verdict { position: absolute; left: 28px; right: 28px; top: 390px; padding-top: 22px; border-top: 2px solid var(--line); display: grid; grid-template-columns: 300px 1fr; gap: 24px; align-items: center; } .verdict b { font: 700 58px/1 var(--display); font-stretch: 75%; }
.sums { display: grid; grid-template-columns: 1fr 1fr; padding: 28px 24px 26px; } .sums p { margin: 0; display: flex; align-items: center; gap: 16px; } .sums b { font: 700 104px/.8 var(--display); font-stretch: 75%; } .mark { display: inline-grid; width: 38px; height: 38px; margin-right: 6px; font-size: 29px; } .mark.yes { background-size: contain; } .sums .mark { width: 60px; height: 60px; margin-right: 0; font-size: 46px; }
.runs li { display: grid; grid-template-columns: 318px 1fr; align-items: center; margin: 0 24px; padding: 14px 0; border-top: 2px solid var(--line); } .runs h2 { font-size: 31px; padding-right: 30px; } .runs small { display: block; margin-top: 4px; font-size: 29px; font-weight: 600; font-stretch: 80%; color: var(--muted); } .runs span { font-size: 0; white-space: nowrap; } .runs p { white-space: nowrap; } .runs p { display: flex; align-items: center; margin-top: 10px; } .runs li > div > span:empty { display: none; }`;

const whole = '<svg viewBox="-515 -515 1420 1030">';
// The README's pictures are 830 px wide, as GitHub shows them. Their text is large enough to read on a phone, where they are 343 px wide.
const pictures = {
  "docs/images/rollback.png": [830, 625, result()],
  "docs/images/steps.png": [830, 666, rollback()],
  "docs/images/trace.png": [830, 540, trace()],
  "docs/images/machines.png": [830, 680, machines()],
  "docs/images/answer.png": [830, 474, await answer()],
  "docs/images/unsure.png": [830, 512, unsure()],
  "docs/images/runs.png": [830, 776, recorded()],
  "site/public/preview.png": [1200, 630, { body: `<div style="position:absolute;left:52px;top:52px">${logo.replace("<img", '<img style="width:84px"')}</div><h1 style="position:absolute;left:56px;top:178px;width:390px;font-size:53px;line-height:1.06;letter-spacing:-.01em">${site.sentence}</h1><div class="chart" style="left:448px;top:40px;margin:0;width:760px">${whole}${chart(runs.back, runs.back.end, { k: 1.25, print: false, figures: true })}</svg></div>` }],
};
// The picture keeps its place in the README. Only its words change.
let readme = readFileSync(join(root, "README.md"), "utf8");
for (const [name, [, , { alt, caption }]] of Object.entries(pictures)) if (caption) {
  const found = new RegExp(`!\\[[^\\]]*\\]\\(${name.replaceAll(".", "\\.")}\\)\\n\\n[^\\n]+`);
  must(found.test(readme), `the README has no ${name} with a caption under it`);
  readme = readme.replace(found, () => `![${alt}](${name})\n\n${caption}`);
}
writeFileSync(join(root, "README.md"), readme);

const work = mkdtempSync(join(tmpdir(), "pictures-"));
mkdirSync(join(root, "docs/images"), { recursive: true });
try {
  for (const [name, [width, height, { body }]] of Object.entries(pictures)) {
    const ours = name.startsWith("docs/images/") ? style : "html, body { overflow: hidden; }";
    writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>${fonts}${read("page.css").replace(/max-width: \d+px/g, "max-width: 1px")}${ours}</style>${body}`);
    execFileSync(process.env.CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--force-device-scale-factor=${name.startsWith("docs/") ? 2 : 1}`, `--user-data-dir=${join(work, "profile")}`, `--window-size=${width},${height}`, "--virtual-time-budget=2000", `--screenshot=${join(root, name)}`, `file://${join(work, "page.html")}`], { stdio: "ignore" });
    console.log(name);
  }
} finally { rmSync(work, { recursive: true, force: true }); }
