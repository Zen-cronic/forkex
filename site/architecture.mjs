// Draws the architecture diagram, with the page's own lines, colours, typefaces and logo:
//   node site/architecture.mjs                     the two pictures in the main README, for a wide column and for a phone
//   node site/architecture.mjs --film DIRECTORY    1920 by 1080, whole and in five steps that follow one call. The lowest 160 px stay empty.
// It needs Google Chrome. CHROME can name another copy of it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, ".."), read = (...path) => readFileSync(join(...path), "utf8");

// The figures are those of the recorded run that was rolled back once: two calls, back to the point between them, one more call.
const runs = join(root, "evidence/2026-12-30-rollbacks"), once = readdirSync(runs).filter((name) => name.includes("-between-rollback-once-0-"));
if (once.length !== 1) throw new Error(`expected one run that was rolled back once, found ${once.length}`);
const recorded = (file) => JSON.parse(read(runs, once[0], file));
const ledger = recorded("ledger.json"), { undone } = recorded("undone.json"), answers = recorded("manifest.json").machines.at(-1).done.answers;
const times = new Map(read(runs, once[0], "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line)).map(({ id, at }) => [id, Date.parse(at)]));
// Each call in the ledger, in the order in which the provider answered them: whether the rollback undid it, and whether the machine that runs now remembers it.
const calls = ledger.operations.toSorted((a, b) => times.get(a.response) - times.get(b.response)).map(({ response }) => ({ undone: undone.undone.some((call) => call.response === response), remembered: answers.includes(response) }));
if (ledger.verdict !== "VERIFIED" || !undone.sure || ledger.count !== calls.length || calls.some((call) => call.undone === call.remembered)) throw new Error("the drawing needs a verified run whose calls are each remembered or undone");

const text = (x, y, words, size, name = "strong", anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;
const box = (x, y, width, height, name = "block") => `<path class="${name}" d="M${x} ${y}h${width}v${height}h${-width}z"/>`;
const WAYS = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] };
/** A line through the given corners, from the edge of one box to the edge of another, with a head at its end that points `way`. */
const arrow = (way, corners, name = "", size = 20) => {
  const [x, y] = corners.at(-1), [right, down] = WAYS[way], half = size / 2, path = [...corners.slice(0, -1), [x - right * size * .8, y - down * size * .8]].map((corner) => corner.join(" ")).join("L");
  return `<path class="wire ${name}" d="M${path}"/><path class="head ${name}" d="M${x} ${y}l${-right * size - down * half} ${-down * size - right * half}l${down * size} ${right * size}z"/>`;
};
/** A step: its number, and its `lines` of words from `y` down. Squares are for calls only, so the number has none. */
const steps = (x, y, n, lines, size, name = "strong") => `${text(x, y + size * .36, n, size, "print")}${lines.map((words, i) => text(x + size * .95, y + size * .36 + i * size * 1.16, words, size, name)).join("")}`;
const mark = read(here, "public/logo.svg"), logo = (x, y, size) => mark.replace("<svg ", `<svg x="${x}" y="${y}" width="${size}" height="${size}" `);
/** A square for each call that a row counts, in the page's own marks. A call keeps its place, so a call that isn't counted leaves a gap. */
const squares = (x, y, size, pitch, name, counted = () => true) => calls.map((call, i) => (counted(call) ? `<path class="call ${name}" d="M${x + i * pitch} ${y - size / 2}h${size}v${size}h${-size}z"/>${text(x + i * pitch + size / 2, y + size * .27, i + 1, size * .74, `on-${name}`, "middle")}` : "")).join("");
const rows = (made) => [["made", () => true, made], ["undone", (call) => call.undone, "undone"], ["kept", (call) => call.remembered, "remembered"]];
/** The answer belongs to the call's own step, but only the call is red. */
const GET = '<tspan class="rest"> and get the answer</tspan>';
/** The report: the ledger's calls again, then the undone one, then those the machine remembers, each row with its number. */
const result = (x, y, down, [side, pitch], size, numeral, made = "made") => rows(made).map(([name, counted, words], i) => {
  const at = y + i * down, after = x + pitch * calls.length + side * .5;
  return `${squares(x, at, side, pitch, name, counted)}${text(after, at + numeral * .35, calls.filter(counted).length, numeral, `sum-${name}`)}${text(after + numeral * .82, at + size * .36, words, size)}`;
}).join("");

// Where things stand, from top to bottom: in the README's column, and on film, which has fewer words, no spans, no line back from Forkex and larger letters.
const COLUMN = {
  width: 1252, frame: 986, machine: [28, 236], forkex: [582, 376], outside: 1030, head: 66, top: 94, title: 140, ask: 238, who: 212, ledger: 334, get: 336, foot: 386, call: 496, answer: 526, report: [596, 262], send: 700, first: 702, repair: [942, 80], end: 1050,
  worker: "Virtax worker, the computer that runs the machines", rolled: ["New machine,", "after a rollback"], check: ["Ask Virtax which machine", "called, then write the", "call in the ledger"], id: "Send the answer’s ID", reports: "Forkex reports the calls", made: "made", provider: ["Model provider"],
};
const FILM = {
  width: 1296, frame: 1050, machine: [24, 220], forkex: [540, 486], outside: 1122, head: 52, top: 72, title: 110, ask: 196, who: 166, ledger: 240, foot: 274, call: 342, answer: 370, report: [404, 222], send: 484, first: 494, end: 650,
  worker: "Virtax worker", rolled: ["New machine,", "after a rollback"], check: ["Ask Virtax who called,", "then add to the ledger"], id: "Send answer ID", reports: "Report", made: "calls made", provider: ["Model", "provider"],
};

/**
 * The whole system, side by side: the machine, Forkex next to it on the same worker, and at the right what is outside.
 * The steps of one call go down in order. `upTo` stops after that many of the five steps of the film.
 */
export function wide(at = COLUMN, upTo = 5) {
  const from = (step, drawing) => (upTo >= step ? drawing : ""), next = at.get ? 4 : 3;
  const [left, across] = at.machine, edge = left + across, [forkex, broad] = at.forkex, far = forkex + broad, outer = at.width - at.outside, middle = at.outside + outer / 2;
  const [report, tall] = at.report, spans = at.repair && at.repair[0] + at.repair[1] / 2, end = at.repair ? at.repair[0] + at.repair[1] : report + tall;
  const step = (y, n, words, name) => steps(edge + 24, y - 34, n, [words], 28, name), who = (y, words) => text(left + 22, y + 10, words, 28, "plain");
  const lines = (x, y, words, size, name, anchor) => words.map((line, i) => text(x, y + size * .36 + (i - (words.length - 1) / 2) * size * 1.16, line, size, name, anchor)).join("");
  return `
${box(0, 0, at.frame, at.end, "sheet frame")}${box(1, 1, at.frame - 2, at.head, "base")}<path class="sheet frame" d="M0 ${at.head}H${at.frame}"/>${text(left, at.head / 2 + 12, at.worker, 30)}
${box(left, at.top, across, end - at.top, "block machine")}${lines(left + 22, at.title + 17, at.rolled, 30)}
${who(at.ask, "Forkex client")}${who((at.call + at.answer) / 2, "Agent")}${from(4, who(at.send, "Forkex client"))}
${box(forkex, at.top, broad, at.foot - at.top)}${logo(forkex + 22, at.title - 25, 50)}${text(forkex + 88, at.title + 13, "Forkex", 38)}
${step(at.ask, 1, "Register the call")}${arrow("right", [[edge, at.ask], [forkex, at.ask]])}
${from(2, `${steps(forkex + 22, at.who, 2, at.check, 28)}${squares(forkex + 48.6, at.ledger, 36, 43, "made")}${at.get ? `${step(at.get, 3, "Get its number")}${arrow("left", [[forkex, at.get], [edge, at.get]])}` : ""}`)}
${box(at.outside, (at.call + at.answer) / 2 - 48, outer, 96)}${lines(middle, (at.call + at.answer) / 2, at.provider, 30, "strong", "middle")}
${from(3, `${step(at.call, next, `Call the model${GET}`, "count")}${arrow("right", [[edge, at.call], [at.outside, at.call]], "made", 26)}${arrow("left", [[at.outside, at.answer], [edge, at.answer]])}`)}
${from(4, `${step(at.send, next + 1, at.id)}${arrow("right", [[edge, at.send], [forkex, at.send]])}`)}
${from(4, `${box(forkex, report, broad, tall, "block result")}${steps(forkex + 22, report + 38, next + 2, [at.reports], 28)}`)}
${from(5, result(forkex + 22, at.first, at.repair ? 56 : 48, at.repair ? [36, 43] : [34, 41], 28, at.repair ? 50 : 44, at.made))}
${spans ? from(4, `<path class="apart" d="M${edge} ${at.repair[0] - 60}H${at.width}"/>${text(edge + 24, at.repair[0] - 24, "The trace goes separately", 28, "print")}${who(spans, "Agent")}${box(forkex, at.repair[0], broad, at.repair[1])}${text(forkex + 22, spans + 10, "Forkex repairs copied spans", 28)}${box(at.outside, spans - 50, outer, 100)}${lines(middle, spans, ["OpenTelemetry", "collector"], 28, "strong", "middle")}
${text(edge + 24, spans - 20, "Spans", 28)}${arrow("right", [[edge, spans], [forkex, spans]])}${arrow("right", [[far, spans], [at.outside, spans]])}`) : ""}`;
}

/** The same for a phone, 424 by 954 units. The machine keeps to the left, and the worker's frame leaves room for the model provider beside step 4. */
export function narrow() {
  const edge = 46, forkex = 196, step = (y, n, lines, name) => steps(edge + 12, y - 45, n, lines, 19, name);
  return `
<path class="sheet frame" d="M0 0H424V396H292V514H424V878H0z"/>${box(1, 1, 422, 61, "base")}<path class="sheet frame" d="M0 62H424"/>${text(14, 27, "Virtax worker,", 20)}${text(14, 51, "the computer that runs the machines", 20)}
<path class="block machine" d="M14 78H410V148H${edge}V862H14z"/>${text(26, 107, "New machine, after a rollback", 21)}${text(26, 134, "Agent and Forkex client", 20, "plain")}
${box(forkex, 166, 214, 206)}${logo(forkex + 12, 178, 34)}${text(forkex + 58, 204, "Forkex", 25)}
${step(238, 1, ["Register", "the call"])}${arrow("right", [[edge, 238], [forkex, 238]], "", 14)}
${steps(forkex + 12, 236, 2, ["Ask Virtax which", "machine called,", "then write the call", "in the ledger"], 19)}${squares(forkex + 30, 344, 23, 29, "made")}
${step(348, 3, ["Get its", "number"])}${arrow("left", [[forkex, 348], [edge, 348]], "", 14)}
${step(446, 4, ["Call the model", GET.replace("> and", ">and")], "count")}${arrow("right", [[edge, 446], [310, 446]], "made", 18)}${arrow("left", [[310, 471], [edge, 471]], "", 14)}
${box(310, 414, 114, 82)}${text(367, 450, "Model", 21, "strong", "middle")}${text(367, 475, "provider", 21, "strong", "middle")}
${box(forkex, 534, 214, 200, "block result")}${steps(forkex + 12, 558, 6, ["Forkex reports", "the calls"], 19)}${result(forkex + 12, 620, 42, [20, 23], 18, 29)}
${step(620, 5, ["Send the", "answer’s ID"])}${arrow("right", [[edge, 620], [forkex, 620]], "", 14)}
<path class="apart" d="M${edge} 750H424"/>${text(edge + 12, 777, "The trace goes separately", 19, "print")}
${box(forkex, 792, 214, 70)}${text(forkex + 12, 822, "Forkex repairs", 19)}${text(forkex + 12, 846, "copied spans", 19)}
${text(edge + 12, 814, "Spans", 19)}${arrow("right", [[edge, 827], [forkex, 827]], "", 14)}
${arrow("down", [[303, 862], [303, 906]], "", 14)}${box(170, 906, 254, 48)}${text(297, 938, "OpenTelemetry collector", 22, "strong", "middle")}`;
}

/** A fine line around a README picture, which would have no edge on GitHub's dark page. */
const EDGE = '<style>body::after { content: ""; position: fixed; inset: 0; border: 1px solid var(--ring); }</style>';

const own = `
.base { fill: var(--panel); }
.figure .frame, .figure .block { stroke: var(--edge-line); stroke-width: 1.8; }
.figure .block.machine { fill: var(--panel); }
.figure .block.result { stroke: var(--words); stroke-width: 2.6; }
.figure .wire.made { stroke: var(--made); stroke-width: 7; }
.figure .head.made, .figure text.sum-made { fill: var(--made); }
.figure text.sum-kept { fill: var(--kept); }
.figure text.on-made, .figure text.on-kept { fill: var(--ground); }
.apart { stroke: var(--ring); stroke-width: 1.8; }
.figure .rest { fill: var(--words); }`;
const fonts = read(here, "public/tokens.css").replace(/url\("(fonts\/[^"]+)"\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(join(here, "public", file)).toString("base64")})`);
const styles = `${fonts}${read(here, "public/page.css").replace(/max-width: \d+px/g, "max-width: 1px")}${own} html, body { overflow: hidden; }`;

function picture(path, width, height, scale, body) {
  mkdirSync(dirname(path), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "architecture-"));
  try {
    writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>${styles}</style>${body}`);
    execFileSync(process.env.CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--force-device-scale-factor=${scale}`, `--user-data-dir=${join(work, "profile")}`, `--window-size=${width},${height}`, "--virtual-time-budget=2000", `--screenshot=${path}`, `file://${join(work, "page.html")}`], { stdio: "ignore" });
    console.log(path);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kind, directory] = process.argv.slice(2);
  if (kind && (kind !== "--film" || !directory)) throw new Error("use it alone, or with --film DIRECTORY");
  if (kind) {
    const frame = (name, upTo) => picture(join(resolve(directory), name), 1920, 1080, 1, `<svg class="figure" viewBox="${(FILM.width - 1920 / 1.32) / 2} -23.5 ${1920 / 1.32} ${1080 / 1.32}">${wide(FILM, upTo)}</svg>`);
    frame("whole.png", 5);
    for (let upTo = 1; upTo <= 5; upTo++) frame(`step-${upTo}.png`, upTo);
  } else {
    picture(join(root, "docs/images/architecture.png"), 830, 701, 2, `${EDGE}<svg class="figure" viewBox="-24 -24 1300 1098">${wide()}</svg>`);
    picture(join(root, "docs/images/architecture-phone.png"), 360, 778, 3, `${EDGE}<svg class="figure" viewBox="-16 -16 456 986">${narrow()}</svg>`);
  }
}
