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
const ledger = recorded("ledger.json"), { undone } = recorded("undone.json"), machines = recorded("manifest.json").machines;
const made = ledger.count, forgotten = undone.undone.length, remembered = machines.at(-1).done.answers.length;
if (ledger.verdict !== "VERIFIED" || !undone.sure || made !== forgotten + remembered) throw new Error("the drawing needs a verified run whose calls are each remembered or undone");

const text = (x, y, words, size, name = "strong", anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;
const box = (x, y, width, height, name = "block") => `<path class="${name}" d="M${x} ${y}h${width}v${height}h${-width}z"/>`;
const WAYS = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] };
/** A line through the given corners, from the edge of one box to the edge of another, with a head at its end that points `way`. */
const arrow = (way, corners, name = "", size = 20) => {
  const [x, y] = corners.at(-1), [right, down] = WAYS[way], half = size / 2, path = [...corners.slice(0, -1), [x - right * size * .8, y - down * size * .8]].map((corner) => corner.join(" ")).join("L");
  return `<path class="wire ${name}" d="M${path}"/><path class="head ${name}" d="M${x} ${y}l${-right * size - down * half} ${-down * size - right * half}l${down * size} ${right * size}z"/>`;
};
const number = (x, y, n, size) => `<path class="number" d="M${x} ${y - size / 2}h${size}v${size}h${-size}z"/>${text(x + size / 2, y + size * .31, n, size * .86, "on-number", "middle")}`;
/** What one step does, beside its number: `lines` of words, centred on `y`. */
const label = (x, y, n, lines, size, square, name = "strong") => `${number(x, y, n, square)}${lines.map((words, i) => text(x + square * 1.34, y + size * .36 + (i - (lines.length - 1) / 2) * size * 1.16, words, size, name)).join("")}`;
const bars = (x, y, count, width, height) => Array.from({ length: count }, (_, i) => `<path class="bar" d="M${x + i * width * 1.45} ${y - height / 2}h${width}v${height}h${-width}z"/>`).join("");
const mark = read(here, "public/logo.svg"), logo = (x, y, size) => mark.replace("<svg ", `<svg x="${x}" y="${y}" width="${size}" height="${size}" `);
const figures = [[made, "made", "count"], [forgotten, "undone", "strong"], [remembered, "remembered", "kept"]];

// Where things stand, from top to bottom: in the README's column, and on film, which is wider and lower.
const COLUMN = { width: 1400, frame: 1090, machine: [32, 240], forkex: [652, 406], outside: 1160, head: 66, top: 98, title: 146, ask: 172, who: 232, ledger: 328, get: 346, foot: 390, call: 484, report: [552, 190], answer: 652, repair: [794, 80], end: 906, two: true };
const FILM = { width: 1560, frame: 1206, machine: [32, 260], forkex: [682, 492], outside: 1290, head: 58, top: 84, title: 124, ask: 150, who: 194, ledger: 262, get: 274, foot: 304, call: 392, report: [442, 176], answer: 540, repair: [650, 72], end: 750, two: false };

/**
 * The whole system, side by side: the machine, Forkex next to it on the same worker, and at the right what is outside.
 * The steps of one call go down in order. `upTo` stops after that many of the five steps of the film.
 */
export function wide(at = COLUMN, upTo = 5) {
  const from = (step, drawing) => (upTo >= step ? drawing : "");
  const [left, across] = at.machine, edge = left + across, [forkex, broad] = at.forkex, far = forkex + broad, outer = at.width - at.outside, middle = at.outside + outer / 2;
  const [report, tall] = at.report, repair = at.repair[0] + at.repair[1] / 2;
  const step = (y, n, words, name) => label(edge + 24, y - 38, n, [words], 28, 36, name);
  return `
${box(0, 0, at.frame, at.end, "sheet edge")}${box(1, 1, at.frame - 2, at.head, "base")}<path class="sheet edge" d="M0 ${at.head}H${at.frame}"/>${text(left, at.head / 2 + 12, "Virtax worker, the computer that runs the machines", 30)}
${box(left, at.top, across, at.repair[0] + at.repair[1] - at.top, "block machine")}${text(left + 22, at.title + 6, "New machine,", 30)}${text(left + 22, at.title + 42, "after a rollback", 30)}
${text(left + 22, at.get + 10, "Forkex client", 28, "plain")}${text(left + 22, at.call + 10, "Agent", 28, "plain")}
${box(forkex, at.top, broad, at.foot - at.top)}${logo(forkex + 22, at.title - 25, 50)}${text(forkex + 88, at.title + 13, "Forkex", 38)}
${step(at.ask, 1, "Ask for a call number")}${arrow("right", [[edge, at.ask], [forkex, at.ask]])}
${from(2, `${label(forkex + 22, at.who, 2, at.two ? ["Ask Virtax which", "machine called"] : ["Ask Virtax which machine called"], 28, 36)}${step(at.get, 3, "Get the call number")}${arrow("left", [[forkex, at.get], [edge, at.get]])}`)}
${from(2, (at.two ? ["Write the call", "in the ledger"] : ["Write the call in the ledger"]).map((words, i, all) => text(forkex + 70, at.ledger + 10 + (i - (all.length - 1) / 2) * 32, words, 28)).join("") + bars(far - (at.two ? 130 : 96), at.ledger, made, 18, 44))}
${box(at.outside, at.call - 46, outer, 92)}${text(middle, at.call + 11, "Model provider", 30, "strong", "middle")}
${from(3, `${step(at.call, 4, "Call the model", "count")}${arrow("right", [[edge, at.call], [at.outside, at.call]], "made", 26)}`)}
${from(4, `${step(at.answer, 5, "Send the answer’s ID")}${arrow("right", [[edge, at.answer], [forkex, at.answer]])}`)}
${from(4, `${box(forkex, report, broad, tall)}${label(forkex + 22, report + 38, 6, ["Forkex reports the calls"], 28, 36)}`)}
${from(5, figures.map(([value, words, name], i) => { const x = forkex + 22 + [0, broad * .25, broad * .52][i]; return `${text(x, report + tall - 52, value, 58, name)}${text(x, report + tall - 18, words, 28)}`; }).join(""))}
${from(4, `${box(forkex, at.repair[0], broad, at.repair[1])}${text(forkex + 22, repair + 10, "Forkex repairs copied spans", 28)}
${box(at.outside, repair - 50, outer, 100)}${text(middle, repair - 8, "OpenTelemetry", 28, "strong", "middle")}${text(middle, repair + 26, "collector", 28, "strong", "middle")}
${text(edge + 24, repair - 20, "Spans", 28)}${arrow("right", [[edge, repair], [forkex, repair]])}${arrow("right", [[far, repair], [at.outside, repair]])}`)}`;
}

/** The same for a phone, 436 by 932 units. The machine keeps to the left, and what is outside stands above and below. */
export function narrow() {
  const edge = 44, forkex = 200, step = (y, n, lines) => label(edge + 10, y - 37, n, lines, 19, 26);
  return `
${box(196, 0, 240, 48)}${text(316, 32, "Model provider", 23, "strong", "middle")}
${box(0, 80, 394, 768, "sheet edge")}${box(1, 81, 392, 62, "base")}<path class="sheet edge" d="M0 143H394"/>${text(14, 107, "Virtax worker,", 20)}${text(14, 131, "the computer that runs the machines", 20)}
<path class="block machine" d="M14 160H380V230H${edge}V832H14z"/>${text(26, 189, "New machine, after a rollback", 21)}${text(26, 216, "Agent and Forkex client", 20, "plain")}
${box(forkex, 252, 180, 208)}${logo(forkex + 12, 264, 34)}${text(forkex + 56, 290, "Forkex", 25)}
${step(320, 1, ["Ask for a", "call number"])}${arrow("right", [[edge, 320], [forkex, 320]], "", 14)}
${label(forkex + 12, 345, 2, ["Ask Virtax", "which machine", "called"], 19, 26)}
${text(forkex + 12, 419, "Write the call", 19)}${text(forkex + 12, 441, "in the ledger", 19)}${bars(forkex + 128, 424, made, 10, 32)}
${step(436, 3, ["Get the", "call number"])}${arrow("left", [[forkex, 436], [edge, 436]], "", 14)}
${label(edge + 10, 498, 4, ["Call the model"], 20, 26, "count")}${arrow("up", [[edge, 526], [418, 526], [418, 48]], "made", 18)}
${box(forkex, 558, 180, 170)}${label(forkex + 12, 589, 6, ["Forkex reports", "the calls"], 19, 26)}${figures.map(([value, words, name], i) => `${text(forkex + 12, 645 + i * 34, value, 32, name)}${text(forkex + 46, 643 + i * 34, words, 20)}`).join("")}
${step(654, 5, ["Send the", "answer’s ID"])}${arrow("right", [[edge, 654], [forkex, 654]], "", 14)}
${box(forkex, 758, 180, 74)}${text(forkex + 12, 789, "Forkex repairs", 19)}${text(forkex + 12, 813, "copied spans", 19)}
${text(edge + 10, 782, "Spans", 19)}${arrow("right", [[edge, 795], [forkex, 795]], "", 14)}
${arrow("down", [[380, 795], [418, 795], [418, 884]], "", 14)}${box(152, 884, 284, 48)}${text(294, 916, "OpenTelemetry collector", 22, "strong", "middle")}`;
}

const own = `
.base { fill: var(--panel); }
.figure .block.machine { fill: var(--panel); }
.figure .wire.made { stroke: var(--made); stroke-width: 7; }
.figure .head.made, .bar { fill: var(--made); }
.figure text.kept { fill: var(--kept); }
.number { fill: var(--words); }
.figure text.on-number { fill: var(--ground); }`;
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
    const frame = (name, upTo) => picture(join(resolve(directory), name), 1920, 1080, 1, `<svg class="figure" viewBox="-54.8 -28 1669.6 939.1">${wide(FILM, upTo)}</svg>`);
    frame("whole.png", 5);
    for (let upTo = 1; upTo <= 5; upTo++) frame(`step-${upTo}.png`, upTo);
  } else {
    picture(join(root, "docs/images/architecture.png"), 830, 547, 2, `<svg class="figure" viewBox="-24 -24 1448 954">${wide()}</svg>`);
    picture(join(root, "docs/images/architecture-phone.png"), 360, 762, 3, `<svg class="figure" viewBox="-7 -10 450 952">${narrow()}</svg>`);
  }
}
